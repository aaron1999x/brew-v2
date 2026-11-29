-- v0.7.1: altitude is free text (max 40 characters, trimmed, empty = null). Saving and reading back
-- through create_recipe / save_recipe / copy_recipe; the length limit; locked versions; log_brew's
-- quick change can't touch it.
begin;
\ir 00_helpers.sql
select plan(14);

select tests.create_user('alt_alice') as alice \gset

select col_type_is('public', 'recipe_versions', 'altitude', 'text', 'recipe_versions.altitude is text');
select hasnt_column('public', 'recipe_versions', 'altitude_m', 'the old altitude_m column is gone');

select tests.as_user(:'alice');
select id as r1 from public.create_recipe('Altitude test', 'pour_over', null,
  '{"dose_g": 15, "brew_water_g": 250, "altitude": "1700-2000masl"}') \gset
select latest_version_id as v1 from public.recipes where id = :'r1' \gset

select is((select altitude from public.recipe_versions where id = :'v1'), '1700-2000masl',
  'create_recipe saves text altitude and it reads back as typed');

select is((public.save_recipe(:'r1', 'Altitude test', 'pour_over', null, :'v1',
    '{"dose_g": 15, "brew_water_g": 250, "altitude": "  1 850 m  "}', false)).altitude, '1 850 m',
  'save_recipe (edit in place) saves text altitude, trimmed');

select is((public.save_recipe(:'r1', 'Altitude test', 'pour_over', null, :'v1',
    '{"dose_g": 15, "brew_water_g": 250, "altitude": "   "}', false)).altitude, null,
  'an empty or blank altitude is stored as null');

select is((public.save_recipe(:'r1', 'Altitude test', 'pour_over', null, :'v1',
    format('{"dose_g": 15, "brew_water_g": 250, "altitude": "%s"}', repeat('x', 40))::jsonb, false)).altitude,
  repeat('x', 40), '40 characters are allowed');

select throws_ok(format($$select public.save_recipe(%L, 'Altitude test', 'pour_over', null, %L,
    '{"dose_g": 15, "brew_water_g": 250, "altitude": "%s"}', false)$$, :'r1', :'v1', repeat('x', 41)),
  '23514', null, 'over 40 characters is rejected');

select tests.as_owner();
select throws_ok(format($$insert into public.recipe_versions (recipe_id, version_no, dose_g, brew_water_g, altitude)
    values (%L, 99, 15, 250, %L)$$, :'r1', repeat('x', 41)),
  '23514', null, 'over 40 characters is rejected by the table itself');
select tests.as_user(:'alice');

select lives_ok(format($$select public.save_recipe(%L, 'Altitude test', 'pour_over', null, %L,
    '{"dose_g": 15, "brew_water_g": 250, "altitude": "1700–2000 masl"}', false)$$, :'r1', :'v1'),
  'set the altitude back to a range');

select (public.save_recipe(:'r1', 'Altitude test', 'pour_over', null, :'v1',
  '{"dose_g": 15, "brew_water_g": 250, "altitude": "2100 m"}', true)).id as v2 \gset
select is((select altitude from public.recipe_versions where id = :'v2'),
  '2100 m', 'save_recipe as a new version saves text altitude');

-- ---------- Locked versions ----------
insert into public.brews (id, user_id, recipe_version_id, brewed_at, overall)
  values (gen_random_uuid(), :'alice', :'v1', now(), 8);
select throws_ok(format('update public.recipe_versions set altitude = %L where id = %L', '1900 m', :'v1'),
  'P0001', 'version_locked', 'changing the altitude of a locked version fails with version_locked');
select throws_ok(format($$select public.save_recipe(%L, 'Altitude test', 'pour_over', null, %L,
    '{"dose_g": 15, "brew_water_g": 250, "altitude": "1900 m"}', false)$$, :'r1', :'v1'),
  'P0001', 'version_locked', 'save_recipe in place on a locked version rejects an altitude change');

-- ---------- log_brew quick change can't change altitude ----------
select throws_ok(format($$select public.log_brew(%L::jsonb, %L::jsonb)$$,
    jsonb_build_object('id', gen_random_uuid(), 'recipe_version_id', :'v1', 'brewed_at', now(), 'overall', 7),
    '{"change_note": "Higher", "altitude": "1900 m", "dose_g": 16}'),
  'P0001', 'quick_change_invalid', 'a quick change that includes altitude is refused');

-- ---------- copy_recipe keeps the text ----------
select (public.copy_recipe(:'v1')).latest_version_id as copy_v \gset
select is((select altitude from public.recipe_versions where id = :'copy_v'),
  '1700–2000 masl', 'copy_recipe copies the text altitude');

select * from finish();
rollback;
