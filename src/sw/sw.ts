/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { Serwist } from 'serwist';
import type { PrecacheEntry, RouteHandlerCallbackOptions, SerwistGlobalConfig } from 'serwist';
import { PAGES_CACHE, pageCacheKey, shellFor } from '../lib/offline/routes';

// The service worker (M5). Precaches the app shell (build assets, fonts, icons, /~offline).
// Pages: network first (3 s), then the last cached copy of that page, then the brew-path shell
// for its route (see src/lib/offline/routes.ts), then the offline page. Client navigations (RSC
// requests) are never cached: offline they get a non-Flight 503, so Next falls back to a full
// page load, which the page rule above answers. Supabase and /api/* aren't matched: network only.

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    // Replaced at build time with the precache manifest.
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const NETWORK_TIMEOUT_MS = 3_000;

function fetchWithTimeout(request: Request, ms: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(request).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function offlinePage(): Promise<Response> {
  return (await caches.match('/~offline', { ignoreSearch: true })) ?? Response.error();
}

async function pageHandler({ request }: RouteHandlerCallbackOptions): Promise<Response> {
  const url = new URL(request.url);
  const cache = await caches.open(PAGES_CACHE);
  try {
    const response = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
    // Only real pages: not redirects (e.g. to log in), not errors.
    if (response.ok && response.type === 'basic' && !response.redirected) {
      void cache.put(pageCacheKey(url), response.clone());
    }
    return response;
  } catch {
    const exact = (await cache.match(pageCacheKey(url))) ?? (await cache.match(url.href, { ignoreSearch: true }));
    if (exact) return exact;
    const shell = shellFor(url.pathname);
    if (shell) {
      const copy = await cache.match(new URL(shell, url.origin).href);
      if (copy) return copy;
    }
    return offlinePage();
  }
}

async function rscHandler({ request }: RouteHandlerCallbackOptions): Promise<Response> {
  try {
    return await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
  } catch {
    // Not a Flight response: Next.js turns the navigation into a full page load.
    return new Response('offline', { status: 503, headers: { 'content-type': 'text/plain' } });
  }
}

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  // A new worker waits until the page says it's a good moment (the update toast).
  skipWaiting: false,
  clientsClaim: true,
  runtimeCaching: [
    {
      matcher: ({ request, sameOrigin }) => sameOrigin && request.mode === 'navigate',
      handler: pageHandler,
    },
    {
      matcher: ({ request, sameOrigin }) => sameOrigin && request.headers.get('RSC') === '1',
      handler: rscHandler,
    },
  ],
});

self.addEventListener('message', (event) => {
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting();
});

serwist.addEventListeners();
