'use client';

import { usePathname, useSearchParams } from 'next/navigation';

/**
 * Brew-path pages read their ids from the address bar, not from the route params: offline, the
 * service worker answers with one cached copy of the page (rendered for a placeholder id), and
 * Next.js keeps the real URL as its pathname while the params stay the placeholder's.
 */

const BREW_ID = /\/brews\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const TIMER = /^\/(?:@|u\/)([^/]+)\/([^/]+)\/v\/(\d+)\/brew\/?$/i;

/** The brew id in `/brews/<id>` or `/brews/<id>/edit`. */
export function useBrewIdParam(fallback: string): string {
  const pathname = usePathname() ?? '';
  return BREW_ID.exec(pathname)?.[1] ?? fallback;
}

/** `?session=` of the timer and the log. */
export function useSessionParam(fallback: string | null): string | null {
  const search = useSearchParams();
  return search?.get('session') ?? fallback;
}

export type TimerParams = { handle: string; slug: string; versionNo: number };

export function parseTimerPath(pathname: string): TimerParams | null {
  const m = TIMER.exec(pathname);
  if (!m) return null;
  return { handle: decodeURIComponent(m[1]!).toLowerCase(), slug: decodeURIComponent(m[2]!), versionNo: Number(m[3]) };
}

/** Handle, slug and version number of `/@handle/slug/v/N/brew`. */
export function useTimerParams(fallback: TimerParams): TimerParams {
  const pathname = usePathname() ?? '';
  return parseTimerPath(pathname) ?? fallback;
}
