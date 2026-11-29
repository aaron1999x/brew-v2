-- v0.7.1: records catalogue rows that were added by hand in the app's database, so a fresh database
-- built from the migrations matches. "on conflict do nothing" makes it a no-op wherever the row
-- already exists (including where it was added by hand).
insert into public.gear_catalog (category, brand, model) values
  ('scale', 'Timemore', 'Black Mirror Basic 3')
on conflict (category, brand, model) do nothing;
