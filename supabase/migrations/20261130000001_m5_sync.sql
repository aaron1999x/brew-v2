-- M5 Stage 1: offline sync.
--   1. update_brew(p_id, p_patch, p_base_updated_at): the outbox's update and delete. Refuses with
--      brew_conflict when the row changed since the base the device last saw.
--   2. purge_brew_tombstones(): hard-deletes brews soft-deleted more than 30 days ago.
--   3. The daily cron job (first scheduled in 20261113000006 with the delete inline) now calls it.
-- No new index: the pull (`updated_at > cursor order by updated_at, id`, row-level security adds
-- user_id = auth.uid()) is a range scan on brews_user_sync_idx (user_id, updated_at).

-- ---------------------------------------------------------------------
-- 1. update_brew
-- ---------------------------------------------------------------------
-- Security invoker, so row-level security and the brews triggers apply as for any member update:
-- snapshots, recipe, version, user and created_at stay frozen (brews_before_write), EY is
-- recomputed, updated_at is the server's time, and the table's checks run.
-- Only the whitelisted keys of p_patch are applied; anything else is ignored. deleted_at is never
-- taken from the client: any non-null value means "delete now" (server time; an already deleted
-- brew keeps its first time, so the purge clock isn't reset), null means "restore".
-- p_base_updated_at is compared at full precision: send back exactly the updated_at the server
-- returned.
create or replace function public.update_brew(p_id uuid, p_patch jsonb, p_base_updated_at timestamptz)
returns public.brews language plpgsql security invoker set search_path = public as $$
declare
  uid  uuid := (select auth.uid());
  cur  public.brews;
  nxt  public.brews;
  wl   jsonb;
begin
  if uid is null then
    raise exception 'not_authenticated' using errcode = '42501';
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'brew_patch_invalid' using errcode = 'P0001';
  end if;

  select * into cur from public.brews where id = p_id and user_id = uid for update;
  if not found then
    raise exception 'brew_not_found' using errcode = 'P0001';
  end if;
  if cur.updated_at is distinct from p_base_updated_at then
    raise exception 'brew_conflict' using errcode = 'P0001';
  end if;

  select jsonb_object_agg(key, value) into wl
  from jsonb_each(p_patch)
  where key = any (array[
    'brewed_at', 'drawdown_s', 'beverage_g', 'tds_pct',
    'sweetness', 'acidity', 'brightness', 'body', 'clarity', 'balance', 'aftertaste', 'overall',
    'flavours', 'tasted_temp', 'notes', 'next_change']);

  begin
    nxt := jsonb_populate_record(cur, coalesce(wl, '{}'::jsonb));
  exception when others then
    -- A value of the wrong type (text for a number, a bad date or tasted_temp).
    raise exception 'brew_patch_invalid' using errcode = 'P0001';
  end;

  if p_patch ? 'deleted_at' then
    nxt.deleted_at := case
      when jsonb_typeof(p_patch -> 'deleted_at') = 'null' then null
      else coalesce(cur.deleted_at, now())
    end;
  end if;

  if nxt.overall is null then
    raise exception 'overall_required' using errcode = 'P0001';
  end if;

  update public.brews set
    brewed_at   = nxt.brewed_at,
    drawdown_s  = nxt.drawdown_s,
    beverage_g  = nxt.beverage_g,
    tds_pct     = nxt.tds_pct,
    sweetness   = nxt.sweetness,
    acidity     = nxt.acidity,
    brightness  = nxt.brightness,
    body        = nxt.body,
    clarity     = nxt.clarity,
    balance     = nxt.balance,
    aftertaste  = nxt.aftertaste,
    overall     = nxt.overall,
    flavours    = coalesce(nxt.flavours, '{}'),
    tasted_temp = nxt.tasted_temp,
    notes       = nxt.notes,
    next_change = nxt.next_change,
    deleted_at  = nxt.deleted_at
  where id = cur.id
  returning * into nxt;

  return nxt;
end $$;

revoke all on function public.update_brew(uuid, jsonb, timestamptz) from public, anon;
grant execute on function public.update_brew(uuid, jsonb, timestamptz) to authenticated;

-- ---------------------------------------------------------------------
-- 2. purge_brew_tombstones
-- ---------------------------------------------------------------------
-- Run by the cron job only (as the database owner). Nothing reacts to a brew's delete: the
-- counters only move on insert and a version's locked_at is never cleared, so counters and locks
-- stay as they were. Nothing references brews, so the delete can't fail on a foreign key, and an
-- account deletion running at the same time only removes the same rows.
create or replace function public.purge_brew_tombstones()
returns integer language sql security definer set search_path = public as $$
  with gone as (
    delete from public.brews where deleted_at < now() - interval '30 days' returning 1
  )
  select count(*)::int from gone;
$$;

revoke all on function public.purge_brew_tombstones() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Daily schedule (03:17 UTC)
-- ---------------------------------------------------------------------
-- Guarded like 20261113000006: where pg_cron isn't available the migration still applies and
-- only logs a notice. Unschedule first, so re-running leaves exactly one job.
do $outer$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      create extension if not exists pg_cron with schema pg_catalog;
    exception when others then
      raise notice 'pg_cron unavailable (%); brew tombstone purge NOT scheduled', sqlerrm;
      return;
    end;
  end if;

  perform cron.unschedule(jobid) from cron.job where jobname = 'purge-brew-tombstones';
  perform cron.schedule('purge-brew-tombstones', '17 3 * * *', 'select public.purge_brew_tombstones()');
exception when others then
  raise notice 'could not schedule brew tombstone purge (%)', sqlerrm;
end
$outer$;
