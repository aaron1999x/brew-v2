import type { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query/keys';
import { toVersionRow, type RecipeWithVersion } from '@/lib/recipes/fetch';
import { fetchMyRecipes } from '@/lib/recipes/hooks';
import { createClient } from '@/lib/supabase/client';

/**
 * After sign-in and whenever the app is online: every own recipe (not deleted) with all its
 * versions goes into the query cache, which is persisted, so every synced recipe can be brewed
 * offline, not only the ones opened on this phone. Three requests, whatever the number of recipes.
 */

export const PREFETCH_EVERY_MS = 10 * 60_000;

export async function prefetchOwnRecipes(queryClient: QueryClient, userId: string): Promise<number> {
  const supabase = createClient();
  const [profile, recipes] = await Promise.all([
    supabase.from('profiles').select('id, handle').eq('id', userId).single(),
    supabase.from('recipes').select('*').eq('owner_id', userId).is('deleted_at', null),
  ]);
  if (profile.error) throw profile.error;
  if (recipes.error) throw recipes.error;
  const ids = recipes.data.map((r) => r.id);
  const versions = ids.length
    ? await supabase.from('recipe_versions').select('*').in('recipe_id', ids).order('version_no', { ascending: false })
    : { data: [], error: null };
  if (versions.error) throw versions.error;

  const owner = { id: profile.data.id, handle: profile.data.handle };
  let stored = 0;
  for (const recipe of recipes.data) {
    const mine = versions.data.filter((v) => v.recipe_id === recipe.id).map(toVersionRow);
    const latest = mine.find((v) => v.id === recipe.latest_version_id) ?? mine[0];
    if (!latest) continue;
    const data: RecipeWithVersion = { recipe, version: latest, versions: mine, owner };
    queryClient.setQueryData(queryKeys.recipe(owner.handle, recipe.slug), data);
    stored += 1;
  }

  // The brew picker's list, always read again (a restored copy can look fresh and be out of date).
  await queryClient.fetchQuery({
    queryKey: queryKeys.recipes.mine(),
    queryFn: () => fetchMyRecipes(userId),
    staleTime: 0,
  });
  return stored;
}
