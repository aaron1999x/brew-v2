import { PAGES_CACHE, WARM_URLS } from './routes';

/**
 * Puts the brew-path pages in the page cache (signed in, online), so the installed app opens and
 * brews offline even on pages never visited. Once per build and person: a new build's pages load
 * new script files, so the copies are refreshed with each release.
 */

export const WARM_KEY = 'brew-path-warm:v1';

type Deps = {
  caches: Pick<CacheStorage, 'open'>;
  fetch: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  origin: string;
};

export async function warmBrewPath(userId: string, build: string, deps: Deps): Promise<number> {
  const stamp = `${build}:${userId}`;
  try {
    if (deps.storage?.getItem(WARM_KEY) === stamp) return 0;
  } catch {
    /* no storage: warm anyway */
  }
  const cache = await deps.caches.open(PAGES_CACHE);
  let stored = 0;
  for (const path of WARM_URLS) {
    try {
      // `manual`: a redirect (e.g. signed out) is never cached as the page.
      const res = await deps.fetch(path, { credentials: 'same-origin', redirect: 'manual' });
      if (res.ok && res.type === 'basic') {
        await cache.put(new URL(path, deps.origin).href, res);
        stored += 1;
      }
    } catch {
      /* offline halfway: the rest are warmed next time */
    }
  }
  if (stored === WARM_URLS.length) {
    try {
      deps.storage?.setItem(WARM_KEY, stamp);
    } catch {
      /* fine */
    }
  }
  return stored;
}
