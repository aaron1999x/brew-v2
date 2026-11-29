-- v0.7.1: the migration 20261129000002 that appends " m" to digits-only altitudes. The test runs the
-- same statement (with the lock guard switched off and on again, as the migration does).
begin;
\ir 00_helpers.sql
select plan(9);

select tests.create_user('alu_alice') as alice \gset
select tests.as_user(:'alice');
select id as r_digits from public.create_recipe('Digits', 'pour_over', null, '{"dose_g":15,"brew_water_g":250,"altitude":"1800"}') \gset
select id as r_range  from public.create_recipe('Range', 'pour_over', null, '{"dose_g":15,"brew_water_g":250,"altitude":"1700-2000masl"}') \gset
select id as r_unit   from public.create_recipe('Unit', 'pour_over', null, '{"dose_g":15,"brew_water_g":250,"altitude":"1800 m"}') \gset
select id as r_none   from public.create_recipe('None', 'pour_over', null, '{"dose_g":15,"brew_water_g":250}') \gset
select id as r_long   from public.create_recipe('Long', 'pour_over', null,
  format('{"dose_g":15,"brew_water_g":250,"altitude":"%s"}', repeat('1', 40))::jsonb) \gset
select id as r_locked from public.create_recipe('Locked', 'pour_over', null, '{"dose_g":15,"brew_water_g":250,"altitude":"2100"}') \gset
select latest_version_id as v_locked from public.recipes where id = :'r_locked' \gset
insert into public.brews (id, user_id, recipe_version_id, brewed_at, overall)
  values (gen_random_uuid(), :'alice', :'v_locked', now(), 8);
select throws_ok(format('update public.recipe_versions set altitude = %L where id = %L', '2100 m', :'v_locked'),
  'P0001', 'version_locked', 'precondition: the version really is locked');

select tests.as_owner();
alter table public.recipe_versions disable trigger recipe_versions_lock_guard;
update public.recipe_versions
set altitude = altitude || ' m'
where altitude ~ '^[0-9]+$' and char_length(altitude) <= 38;
alter table public.recipe_versions enable trigger recipe_versions_lock_guard;

create function tests.alt_of(p_recipe uuid) returns text language sql as
  $$ select altitude from public.recipe_versions where recipe_id = p_recipe $$;

select is(tests.alt_of(:'r_digits'), '1800 m', 'digits only get " m"');
select is(tests.alt_of(:'r_locked'), '2100 m', 'a locked version gets it too');
select is(tests.alt_of(:'r_range'), '1700-2000masl', 'a range is left alone');
select is(tests.alt_of(:'r_unit'), '1800 m', 'a value that already has the unit is not doubled');
select is(tests.alt_of(:'r_none'), null, 'null stays null');
select is(tests.alt_of(:'r_long'), repeat('1', 40), 'a 40-digit value is skipped, not broken');
select is((select tgenabled::text from pg_trigger where tgname = 'recipe_versions_lock_guard'
           and tgrelid = 'public.recipe_versions'::regclass), 'O', 'the lock guard is switched back on');
select throws_ok(format('update public.recipe_versions set dose_g = 16 where id = %L', :'v_locked'),
  'P0001', 'version_locked', 'and it still locks the version');

select * from finish();
rollback;
