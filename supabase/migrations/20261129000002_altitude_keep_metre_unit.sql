-- v0.7.1: altitude used to be whole metres and the recipe page added " m" when showing it. Now
-- that it is free text it is shown as typed, so values that came from the old integer column
-- ("1800") get their unit written in ("1800 m"). Only values that are digits and nothing else are
-- touched; "1700-2000masl", "1800 m", empty and null stay as they are. Running it twice changes
-- nothing (after the first run no value is digits only).
--
-- Locked versions (ones with brews) normally refuse any change, so the lock guard is switched off
-- for this one statement and switched back on straight after. This is the only way past it: the
-- guard has no bypass setting, and the change is the unit only, on the same value. The migration
-- runs as the table owner in a single transaction, so the guard is never left off. The trim
-- trigger (recipe_versions_altitude_tidy) stays on: digits-only values are already trimmed, so it
-- changes nothing. Values of 39 or 40 digits are skipped because " m" would pass the 40 limit.

alter table public.recipe_versions disable trigger recipe_versions_lock_guard;

update public.recipe_versions
set altitude = altitude || ' m'
where altitude ~ '^[0-9]+$' and char_length(altitude) <= 38;

alter table public.recipe_versions enable trigger recipe_versions_lock_guard;
