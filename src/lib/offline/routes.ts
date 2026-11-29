/**
 * The brew path: the pages that must open with no connection, from a cold start, for any synced
 * recipe or brew. They render from the phone's own data (Dexie and the persisted query cache), so
 * one cached copy of each page works for every id: the service worker serves a "shell" (the page
 * rendered for a placeholder id) and the page reads the real id from the address bar.
 *
 * Shared by the service worker (src/sw/sw.ts) and the page that fills the cache. No DOM, no React.
 */

/** Runtime cache for pages (HTML). Cleared at sign-out: it holds pages rendered for one person. */
export const PAGES_CACHE = 'pages';

/** The placeholder id the shells are rendered for. */
export const SHELL_ID = '00000000-0000-4000-8000-000000000000';
/** The placeholder handle, slug and version number of the timer shell. */
export const SHELL_HANDLE = 'offline-shell';
export const SHELL_SLUG = 'offline-shell';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

type ShellRoute = { pattern: RegExp; shell: string };

/** Pages with an id in the path: one cached shell each. Order matters (most specific first). */
export const SHELL_ROUTES: readonly ShellRoute[] = [
  { pattern: new RegExp(`^/brews/${UUID}/edit/?$`, 'i'), shell: `/brews/${SHELL_ID}/edit` },
  { pattern: new RegExp(`^/brews/${UUID}/?$`, 'i'), shell: `/brews/${SHELL_ID}` },
  { pattern: /^\/@[^/]+\/[^/]+\/v\/\d+\/brew\/?$/i, shell: `/@${SHELL_HANDLE}/${SHELL_SLUG}/v/1/brew` },
];

/**
 * Pages without an id. Their cached copy is keyed by path (the query string doesn't change what
 * the server renders: `/brews/new?session=…` reads the session on the phone).
 */
export const STATIC_BREW_PATHS: readonly string[] = ['/home', '/brew', '/brews', '/brews/new', '/brews/sync'];

/** Every URL the page puts in the cache after sign-in, so the brew path opens offline. */
export const WARM_URLS: readonly string[] = [...STATIC_BREW_PATHS, ...SHELL_ROUTES.map((r) => r.shell)];

/** The shell to serve for a path, or null. `/` (the installed app's start page) opens Home. */
export function shellFor(pathname: string): string | null {
  if (pathname === '/' || pathname === '') return '/home';
  const route = SHELL_ROUTES.find((r) => r.pattern.test(pathname));
  return route ? route.shell : null;
}

/** Whether a path is on the brew path (it must work offline). */
export function isBrewPath(pathname: string): boolean {
  const path = pathname.replace(/\/$/, '') || '/';
  return path === '/' || STATIC_BREW_PATHS.includes(path) || SHELL_ROUTES.some((r) => r.pattern.test(pathname));
}

/** The cache key for a page: its path, plus the query string for pages off the brew path. */
export function pageCacheKey(url: URL): string {
  return isBrewPath(url.pathname) ? `${url.origin}${url.pathname}` : `${url.origin}${url.pathname}${url.search}`;
}
