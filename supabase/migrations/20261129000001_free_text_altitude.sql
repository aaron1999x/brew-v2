-- v0.7.1: altitude becomes free text. Roasters give ranges like "1700-2000masl", so the whole
-- metres integer (altitude_m, 0-4000) is replaced by text (max 40 characters, trimmed, empty = null).
-- Existing values convert to their text ("1800"); nothing is lost. The column is renamed to
-- "altitude" because it no longer holds metres. The four functions that name the column are
-- re-created below with only that name changed (bodies taken from staging's live definitions).
-- log_brew needs no change: its quick-change allowlist does not include altitude.

alter table public.recipe_versions drop constraint recipe_versions_altitude_m_check;
alter table public.recipe_versions alter column altitude_m type text using altitude_m::text;
alter table public.recipe_versions rename column altitude_m to altitude;
alter table public.recipe_versions
  add constraint recipe_versions_altitude_check check (char_length(altitude) <= 40);

-- Trim, and store empty as null. Fires before recipe_versions_lock_guard (triggers run in name
-- order), so whitespace-only differences never count as a change to a locked version.
create or replace function public.recipe_versions_altitude_tidy()
returns trigger language plpgsql set search_path = public as $$
begin
  new.altitude := nullif(btrim(new.altitude), '');
  return new;
end $$;

create trigger recipe_versions_altitude_tidy before insert or update on public.recipe_versions
  for each row execute function public.recipe_versions_altitude_tidy();

revoke all on function public.recipe_versions_altitude_tidy() from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.copy_recipe(p_version_id uuid)
 RETURNS recipes
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  src_v public.recipe_versions;
  src_r public.recipes;
  rec   public.recipes;
  ver   public.recipe_versions;
  me    uuid := auth.uid();
begin
  if me is null then raise exception 'not_authenticated' using errcode = '42501'; end if;
  select * into src_v from public.recipe_versions where id = p_version_id;
  select * into src_r from public.recipes where id = src_v.recipe_id;
  if src_r.id is null or (src_r.owner_id <> me and not public.recipe_is_public(src_r.id)) then
    raise exception 'recipe_not_available' using errcode = '42501';
  end if;

  insert into public.recipes (owner_id, slug, name, method, method_custom, is_copy,
                              forked_from_recipe_id, forked_from_version_id, forked_from_owner_id, forked_from_version_no)
  values (me, public.make_slug(me, src_r.name), src_r.name, src_r.method, src_r.method_custom, true,
          src_r.id, src_v.id, src_r.owner_id, src_v.version_no)
  returning * into rec;

  insert into public.recipe_versions (
    recipe_id, version_no, change_note, coffee_name, roaster, origin, process, varietal, altitude,
    roast_level, roast_date, colour_reading, colour_scale, gear, brewer_catalog_id, grinder_catalog_id,
    dose_g, brew_water_g, bypass_g, bypass_timing, retention_ratio, temp_c, grind_setting, grind_microns,
    water_ppm, drawdown_min_s, drawdown_max_s, tds_min, tds_max, ey_min, ey_max, steps_schema, steps, notes)
  select rec.id, 1, 'Copied from v' || src_v.version_no, coffee_name, roaster, origin, process, varietal, altitude,
    roast_level, roast_date, colour_reading, colour_scale, gear, brewer_catalog_id, grinder_catalog_id,
    dose_g, brew_water_g, bypass_g, bypass_timing, retention_ratio, temp_c, grind_setting, grind_microns,
    water_ppm, drawdown_min_s, drawdown_max_s, tds_min, tds_max, ey_min, ey_max, steps_schema, steps, notes
  from public.recipe_versions where id = src_v.id
  returning * into ver;

  insert into public.recipe_counters (recipe_id) values (rec.id) on conflict do nothing;
  update public.recipes set latest_version_id = ver.id, latest_version_no = 1 where id = rec.id returning * into rec;

  if src_r.owner_id <> me then
    insert into public.recipe_counters (recipe_id) values (src_r.id) on conflict do nothing;
    update public.recipe_counters set copies = copies + 1, updated_at = now() where recipe_id = src_r.id;
    insert into public.notifications (user_id, type, actor_id, recipe_id)
    values (src_r.owner_id, 'recipe_copied', me, src_r.id);
  end if;
  return rec;
end $function$
;

CREATE OR REPLACE FUNCTION public.create_recipe(p_name text, p_method brew_method, p_method_custom text, p_version jsonb)
 RETURNS recipes
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  rec public.recipes;
  ver public.recipe_versions;
begin
  insert into public.recipes (owner_id, slug, name, method, method_custom)
  values (auth.uid(), public.make_slug(auth.uid(), p_name), p_name, p_method, p_method_custom)
  returning * into rec;

  ver := jsonb_populate_record(null::public.recipe_versions, p_version);
  insert into public.recipe_versions (
    recipe_id, version_no, change_note, coffee_name, roaster, origin, process, varietal, altitude,
    roast_level, roast_date, colour_reading, colour_scale, gear, brewer_catalog_id, grinder_catalog_id,
    dose_g, brew_water_g, bypass_g, bypass_timing, retention_ratio, temp_c, grind_setting, grind_microns,
    water_ppm, drawdown_min_s, drawdown_max_s, tds_min, tds_max, ey_min, ey_max, steps_schema, steps, notes)
  values (
    rec.id, 1, ver.change_note, ver.coffee_name, ver.roaster, ver.origin, ver.process, ver.varietal, ver.altitude,
    ver.roast_level, ver.roast_date, ver.colour_reading, ver.colour_scale, coalesce(ver.gear, '{}'::jsonb),
    ver.brewer_catalog_id, ver.grinder_catalog_id, ver.dose_g, ver.brew_water_g, coalesce(ver.bypass_g, 0),
    coalesce(ver.bypass_timing, 'none'), ver.retention_ratio, ver.temp_c, ver.grind_setting, ver.grind_microns,
    ver.water_ppm, ver.drawdown_min_s, ver.drawdown_max_s, ver.tds_min, ver.tds_max, ver.ey_min, ver.ey_max,
    coalesce(ver.steps_schema, 1), coalesce(ver.steps, '[]'::jsonb), ver.notes)
  returning * into ver;

  update public.recipes set latest_version_id = ver.id, latest_version_no = 1 where id = rec.id
  returning * into rec;
  return rec;
end $function$
;

CREATE OR REPLACE FUNCTION public.create_version(p_recipe_id uuid, p_version jsonb)
 RETURNS recipe_versions
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  rec public.recipes;
  ver public.recipe_versions;
begin
  select * into rec from public.recipes where id = p_recipe_id and owner_id = auth.uid() for update;
  if not found then raise exception 'recipe_not_found' using errcode = 'P0001'; end if;

  ver := jsonb_populate_record(null::public.recipe_versions, p_version);
  insert into public.recipe_versions (
    recipe_id, version_no, change_note, coffee_name, roaster, origin, process, varietal, altitude,
    roast_level, roast_date, colour_reading, colour_scale, gear, brewer_catalog_id, grinder_catalog_id,
    dose_g, brew_water_g, bypass_g, bypass_timing, retention_ratio, temp_c, grind_setting, grind_microns,
    water_ppm, drawdown_min_s, drawdown_max_s, tds_min, tds_max, ey_min, ey_max, steps_schema, steps, notes)
  values (
    rec.id, rec.latest_version_no + 1, ver.change_note, ver.coffee_name, ver.roaster, ver.origin, ver.process,
    ver.varietal, ver.altitude, ver.roast_level, ver.roast_date, ver.colour_reading, ver.colour_scale,
    coalesce(ver.gear, '{}'::jsonb), ver.brewer_catalog_id, ver.grinder_catalog_id, ver.dose_g, ver.brew_water_g,
    coalesce(ver.bypass_g, 0), coalesce(ver.bypass_timing, 'none'), ver.retention_ratio, ver.temp_c,
    ver.grind_setting, ver.grind_microns, ver.water_ppm, ver.drawdown_min_s, ver.drawdown_max_s, ver.tds_min,
    ver.tds_max, ver.ey_min, ver.ey_max, coalesce(ver.steps_schema, 1), coalesce(ver.steps, '[]'::jsonb), ver.notes)
  returning * into ver;

  update public.recipes set latest_version_id = ver.id, latest_version_no = ver.version_no where id = rec.id;
  return ver;
end $function$
;

CREATE OR REPLACE FUNCTION public.save_recipe(p_recipe_id uuid, p_name text, p_method brew_method, p_method_custom text, p_base_version_id uuid, p_version jsonb, p_as_new_version boolean)
 RETURNS recipe_versions
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  rec  public.recipes;
  base public.recipe_versions;
  v    public.recipe_versions;
begin
  select * into rec from public.recipes
  where id = p_recipe_id and owner_id = (select auth.uid()) and deleted_at is null
  for update;
  if not found then
    raise exception 'recipe_not_found' using errcode = 'P0001';
  end if;

  select * into base from public.recipe_versions
  where id = p_base_version_id and recipe_id = rec.id;
  if not found then
    raise exception 'version_not_found' using errcode = 'P0001';
  end if;

  update public.recipes
  set name = p_name, method = p_method, method_custom = p_method_custom, edited_at = now()
  where id = rec.id;

  v := jsonb_populate_record(null::public.recipe_versions, coalesce(p_version, '{}'::jsonb));

  if coalesce(p_as_new_version, false) then
    insert into public.recipe_versions (
      recipe_id, version_no, change_note, coffee_name, roaster, origin, process, varietal, altitude,
      roast_level, roast_date, colour_reading, colour_scale, gear, brewer_catalog_id, grinder_catalog_id,
      dose_g, brew_water_g, bypass_g, bypass_timing, retention_ratio, temp_c, grind_setting, grind_microns,
      water_ppm, drawdown_min_s, drawdown_max_s, tds_min, tds_max, ey_min, ey_max, steps_schema, steps, notes)
    values (
      rec.id, rec.latest_version_no + 1, v.change_note, v.coffee_name, v.roaster, v.origin, v.process,
      v.varietal, v.altitude, v.roast_level, v.roast_date, v.colour_reading, v.colour_scale,
      coalesce(v.gear, '{}'::jsonb), v.brewer_catalog_id, v.grinder_catalog_id, v.dose_g, v.brew_water_g,
      coalesce(v.bypass_g, 0), coalesce(v.bypass_timing, 'none'), v.retention_ratio, v.temp_c,
      v.grind_setting, v.grind_microns, v.water_ppm, v.drawdown_min_s, v.drawdown_max_s, v.tds_min,
      v.tds_max, v.ey_min, v.ey_max, coalesce(v.steps_schema, 1), coalesce(v.steps, '[]'::jsonb), v.notes)
    returning * into v;

    update public.recipes set latest_version_id = v.id, latest_version_no = v.version_no
    where id = rec.id;
  else
    update public.recipe_versions set
      change_note        = v.change_note,
      coffee_name        = v.coffee_name,
      roaster            = v.roaster,
      origin             = v.origin,
      process            = v.process,
      varietal           = v.varietal,
      altitude         = v.altitude,
      roast_level        = v.roast_level,
      roast_date         = v.roast_date,
      colour_reading     = v.colour_reading,
      colour_scale       = v.colour_scale,
      gear               = coalesce(v.gear, '{}'::jsonb),
      brewer_catalog_id  = v.brewer_catalog_id,
      grinder_catalog_id = v.grinder_catalog_id,
      dose_g             = v.dose_g,
      brew_water_g       = v.brew_water_g,
      bypass_g           = coalesce(v.bypass_g, 0),
      bypass_timing      = coalesce(v.bypass_timing, 'none'),
      retention_ratio    = v.retention_ratio,
      temp_c             = v.temp_c,
      grind_setting      = v.grind_setting,
      grind_microns      = v.grind_microns,
      water_ppm          = v.water_ppm,
      drawdown_min_s     = v.drawdown_min_s,
      drawdown_max_s     = v.drawdown_max_s,
      tds_min            = v.tds_min,
      tds_max            = v.tds_max,
      ey_min             = v.ey_min,
      ey_max             = v.ey_max,
      steps_schema       = coalesce(v.steps_schema, 1),
      steps              = coalesce(v.steps, '[]'::jsonb),
      notes              = v.notes
    where id = base.id
    returning * into v;
  end if;

  return v;
end $function$
;
