-- M5: update_brew (base check, whitelist, delete and restore, ownership, a replayed update), a
-- log_brew retry with a changed payload, the pull query, purge_brew_tombstones, the account
-- deletion cascade with deleted brews, and grants.
--
-- Every test here runs in one transaction, so now() doesn't move and updated_at would stay the same
-- after an update. To get a real "changed since" base, `tests.backdate` switches off the
-- updated_at trigger for one statement and moves the row's updated_at into the past.
begin;
\ir 00_helpers.sql
select plan(49);

create function tests.brew(p_id uuid, p_version uuid, p_extra jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object('id', p_id, 'recipe_version_id', p_version, 'brewed_at', now(), 'overall', 7.5) || p_extra;
$$;
grant execute on function tests.brew(uuid, uuid, jsonb) to authenticated;

-- Runs as the table owner, then hands the role back.
create function tests.backdate(p_id uuid, p_by interval default interval '1 minute')
returns timestamptz language plpgsql security definer set search_path = public as $$
declare t timestamptz;
begin
  alter table public.brews disable trigger brews_updated_at;
  update public.brews set updated_at = updated_at - p_by where id = p_id returning updated_at into t;
  alter table public.brews enable trigger brews_updated_at;
  return t;
end $$;

\set fx_v60 '{"dose_g":15,"brew_water_g":250,"temp_c":93,"grind_setting":"18","gear":{},"steps":[{"id":"s1","kind":"pour","at_s":0,"target_g":30,"temp_c":93},{"id":"s2","kind":"pour","at_s":45,"target_g":250,"temp_c":93}]}'
\set qc_a '{"grind_setting":"17","change_note":"Brewed with changes: grind 18 → 17"}'
\set qc_b '{"grind_setting":"16","change_note":"Brewed with changes: grind 18 → 16"}'

select tests.create_user('sy_alice') as alice \gset
select tests.create_user('sy_bob') as bob \gset
select gen_random_uuid() as b1 \gset
select gen_random_uuid() as b2 \gset
select gen_random_uuid() as bq \gset
select gen_random_uuid() as bb \gset

select tests.as_user(:'alice');
select id as r1 from public.create_recipe('Sync V60', 'pour_over', null, :'fx_v60') \gset
select latest_version_id as v1 from public.recipes where id = :'r1' \gset
select public.log_brew(tests.brew(:'b1', :'v1', '{"notes": "first", "tds_pct": 1.4, "beverage_g": 210}')) is not null as ok \gset
select public.log_brew(tests.brew(:'b2', :'v1')) is not null as ok \gset

select tests.as_user(:'bob');
select id as rb from public.create_recipe('Bob V60', 'pour_over', null, :'fx_v60') \gset
select latest_version_id as vb from public.recipes where id = :'rb' \gset
select public.log_brew(tests.brew(:'bb', :'vb')) is not null as ok \gset

-- =====================================================================
-- update_brew: base check
-- =====================================================================
select tests.as_owner();
select tests.backdate(:'b1') as base1 \gset

select tests.as_user(:'alice');
select is(
  (select notes from public.update_brew(:'b1', '{"notes": "edited"}', :'base1')),
  'edited', 'update_brew with the current base applies the patch');
select ok(
  (select updated_at > :'base1'::timestamptz from public.brews where id = :'b1'),
  'and the row gets a newer updated_at (server time)');
select is((select ey_pct from public.brews where id = :'b1'), 19.6::numeric,
  'EY stays computed by the trigger');
select is(
  (select ey_pct from public.update_brew(:'b1', '{"tds_pct": 1.5}',
     (select updated_at from public.brews where id = :'b1'))),
  21.0::numeric, 'a TDS change recomputes EY');

select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "stale"}', %L)$$, :'b1', :'base1'),
  'P0001', 'brew_conflict', 'an old base raises brew_conflict');
select is((select notes from public.brews where id = :'b1'), 'edited', 'and changes nothing');
select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "stale"}', null)$$, :'b1'),
  'P0001', 'brew_conflict', 'a missing base is a conflict too');
select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "x"}', %L)$$, :'b1',
    ((select updated_at from public.brews where id = :'b1') + interval '1 microsecond')::text),
  'P0001', 'brew_conflict', 'the base is compared at full (microsecond) precision');

-- A replay after a lost response: the first send applied, the retry still carries the old base.
-- The server says brew_conflict; the row already holds every patched value, which is what the
-- client checks before marking the op done instead of showing a conflict.
select tests.as_owner();
select tests.backdate(:'b1') as base2 \gset
select tests.as_user(:'alice');
select lives_ok(
  format($$select public.update_brew(%L, '{"notes": "replayed", "overall": 8}', %L)$$, :'b1', :'base2'),
  'first send of an update applies');
select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "replayed", "overall": 8}', %L)$$, :'b1', :'base2'),
  'P0001', 'brew_conflict', 'the replay of the same update raises brew_conflict');
select ok(
  (select notes = 'replayed' and overall = 8 from public.brews where id = :'b1'),
  'and the server row already matches the replayed patch');

-- =====================================================================
-- update_brew: whitelist and validation
-- =====================================================================
select ok(
  (select row(user_id, recipe_version_id, recipe_id, recipe_name_snapshot, version_no_snapshot,
              dose_g_snapshot, source, created_at, client_updated_at)::text as before
   from public.brews where id = :'b1') is not null, 'setup: read b1');
select row(user_id, recipe_version_id, recipe_id, recipe_name_snapshot, version_no_snapshot,
           dose_g_snapshot, source, created_at, client_updated_at)::text as frozen
from public.brews where id = :'b1' \gset
select is(
  (select row(user_id, recipe_version_id, recipe_id, recipe_name_snapshot, version_no_snapshot,
              dose_g_snapshot, source, created_at, client_updated_at)::text
   from public.update_brew(:'b1',
     jsonb_build_object(
       'user_id', :'bob', 'recipe_version_id', :'vb', 'recipe_id', :'rb',
       'recipe_name_snapshot', 'Hacked', 'version_no_snapshot', 9, 'dose_g_snapshot', 99,
       'source', 'imported', 'created_at', '2000-01-01T00:00:00Z', 'client_updated_at', '2000-01-01T00:00:00Z',
       'ey_pct', 50, 'notes', 'whitelist'),
     (select updated_at from public.brews where id = :'b1'))),
  :'frozen', 'non-whitelisted keys (user, version, recipe, snapshots, source, created_at) are ignored');
select is((select notes from public.brews where id = :'b1'), 'whitelist', 'while whitelisted keys in the same patch apply');
select isnt((select ey_pct from public.brews where id = :'b1'), 50::numeric, 'ey_pct can''t be set by the client');

select throws_ok(
  format($$select public.update_brew(%L, '{"overall": "great"}', %L)$$, :'b1',
    (select updated_at from public.brews where id = :'b1')),
  'P0001', 'brew_patch_invalid', 'a value of the wrong type raises brew_patch_invalid');
select throws_ok(
  format($$select public.update_brew(%L, '[1]', %L)$$, :'b1', (select updated_at from public.brews where id = :'b1')),
  'P0001', 'brew_patch_invalid', 'a patch that isn''t an object raises brew_patch_invalid');
select throws_ok(
  format($$select public.update_brew(%L, '{"overall": null}', %L)$$, :'b1', (select updated_at from public.brews where id = :'b1')),
  'P0001', 'overall_required', 'overall can''t be cleared');
select throws_ok(
  format($$select public.update_brew(%L, '{"overall": 7.3}', %L)$$, :'b1', (select updated_at from public.brews where id = :'b1')),
  '23514', null, 'the table checks still apply (0.5 steps)');
select throws_ok(
  format($$select public.update_brew(%L, %L, %L)$$, :'b1',
    jsonb_build_object('brewed_at', now() + interval '1 hour'), (select updated_at from public.brews where id = :'b1')),
  '23514', null, 'brewed_at can''t move into the future');

-- =====================================================================
-- update_brew: ownership
-- =====================================================================
select tests.as_user(:'bob');
select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "bob was here"}', %L)$$, :'b1', :'base1'),
  'P0001', 'brew_not_found', 'another member''s brew is brew_not_found');
select throws_ok(
  format($$select public.update_brew(%L, '{"notes": "x"}', now())$$, gen_random_uuid()),
  'P0001', 'brew_not_found', 'an unknown id is brew_not_found');
select tests.as_user(:'alice');
select is((select notes from public.brews where id = :'b1'), 'whitelist', 'Alice''s brew is unchanged by Bob');

-- =====================================================================
-- update_brew: delete and restore
-- =====================================================================
select tests.as_user(:'alice');
select ok(
  (select deleted_at = now() from public.update_brew(:'b2', '{"deleted_at": "1999-01-01T00:00:00Z"}',
     (select updated_at from public.brews where id = :'b2'))),
  'a delete sets deleted_at to the server''s time, never the client''s');
select tests.as_owner();
update public.brews set deleted_at = now() - interval '2 days' where id = :'b2';
select tests.as_user(:'alice');
select ok(
  (select deleted_at = now() - interval '2 days' from public.update_brew(:'b2', '{"deleted_at": "now"}',
     (select updated_at from public.brews where id = :'b2'))),
  'deleting an already deleted brew keeps its first deleted_at');
select tests.as_owner();
select ok((select locked_at is not null from public.recipe_versions where id = :'v1'),
  'a deleted brew keeps its version locked');
select tests.as_user(:'alice');
select is(
  (select deleted_at from public.update_brew(:'b2', '{"deleted_at": null}',
     (select updated_at from public.brews where id = :'b2'))),
  null, 'deleted_at: null restores the brew');
select ok(
  (select deleted_at is not null from public.update_brew(:'b2', '{"deleted_at": true}',
     (select updated_at from public.brews where id = :'b2'))),
  'and it can be deleted again');

-- =====================================================================
-- log_brew retried with the same id and a different payload
-- =====================================================================
select count(*)::int as versions_before from public.recipe_versions where recipe_id = :'r1' \gset
select is(
  (select overall from public.log_brew(tests.brew(:'bq', :'v1', '{"overall": 6}'), :'qc_a'::jsonb)),
  6.0::numeric, 'a quick-change log_brew saves the brew');
select is(
  (select overall::text || '/' || version_no_snapshot::text
   from public.log_brew(tests.brew(:'bq', :'v1', '{"overall": 9, "notes": "changed"}'), :'qc_b'::jsonb)),
  '6.0/2', 'retrying the same id with a different payload returns the first brew');
select is((select count(*)::int from public.brews where id = :'bq'), 1, 'one brew');
select is((select count(*)::int from public.recipe_versions where recipe_id = :'r1'),
  :versions_before + 1, 'and exactly one new version');
select is((select grind_setting from public.recipe_versions where recipe_id = :'r1' and version_no = 2), '17',
  'the version is the first payload''s');

-- =====================================================================
-- The pull query: only my rows, deleted ones included
-- =====================================================================
select is(
  (select array_agg(id order by id) from public.brews where updated_at > '-infinity'),
  (select array_agg(x order by x) from unnest(array[:'b1', :'b2', :'bq']::uuid[]) x),
  'the pull returns all of my brews and nobody else''s');
select ok(
  (select deleted_at is not null from public.brews where updated_at > '-infinity' and id = :'b2'),
  'including deleted ones (tombstones)');

-- =====================================================================
-- purge_brew_tombstones
-- =====================================================================
select tests.as_owner();
select owner_brews as counter_before from public.recipe_counters where recipe_id = :'r1' \gset
update public.brews set deleted_at = now() - interval '31 days' where id = :'b2';
update public.brews set deleted_at = now() - interval '29 days' where id = :'bq';
select is(public.purge_brew_tombstones() >= 1, true, 'the purge runs as the database owner');
select is((select count(*)::int from public.brews where id = :'b2'), 0, 'a brew deleted 31 days ago is purged');
select is((select count(*)::int from public.brews where id = :'bq'), 1, 'one deleted 29 days ago is kept');
select is((select count(*)::int from public.brews where id = :'b1'), 1, 'a live brew is kept');
select is((select owner_brews from public.recipe_counters where recipe_id = :'r1'), :counter_before,
  'the recipe''s counter is unchanged');
select ok((select locked_at is not null from public.recipe_versions where id = :'v1'),
  'and its version stays locked');

-- =====================================================================
-- Grants
-- =====================================================================
select ok(not has_function_privilege('authenticated', 'public.purge_brew_tombstones()', 'execute'),
  'members can''t execute purge_brew_tombstones');
select ok(has_function_privilege('authenticated', 'public.update_brew(uuid, jsonb, timestamptz)', 'execute'),
  'members can execute update_brew');
select tests.as_user(:'alice');
select throws_ok($$select public.purge_brew_tombstones()$$, '42501', null, 'a member calling the purge is refused');
select tests.as_anon();
select throws_ok(format($$select public.update_brew(%L, '{}', now())$$, :'b1'), '42501', null, 'anon cannot call update_brew');
select throws_ok($$select public.purge_brew_tombstones()$$, '42501', null, 'anon cannot call the purge');

-- =====================================================================
-- Account deletion with deleted brews
-- =====================================================================
select tests.as_owner();
set constraints all immediate;
alter table public.recipes
  alter constraint recipes_forked_from_recipe_id_fkey deferrable,
  alter constraint recipes_forked_from_owner_id_fkey deferrable;
alter table public.brews
  alter constraint brews_recipe_version_id_fkey deferrable,
  alter constraint brews_recipe_id_fkey deferrable;
set constraints all deferred;

select lives_ok(format($$delete from auth.users where id = %L$$, :'alice'),
  'deleting a member with live, deleted and quick-change brews succeeds');
select lives_ok($$set constraints all immediate$$, 'every deferred foreign key check passes after the delete');
select is((select count(*)::int from public.brews where user_id = :'alice'), 0, 'cascade: all of her brews are removed');

select * from finish();
rollback;
