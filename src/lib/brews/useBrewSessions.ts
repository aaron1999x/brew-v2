'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { useSession } from '@/lib/auth/useSession';
import type { BrewSession } from './schema';
import { getSessionStore } from './sessionStore';

/**
 * Brew sessions live in the person's local database (M5; they were in localStorage in M4, and are
 * moved over on first load). The API is unchanged: reads and writes are synchronous, through the
 * in-memory store in `sessionStore.ts`.
 */

const EMPTY: BrewSession[] = [];
const noop = () => () => {};

/** Kept for callers from M4; the store tells every screen itself. */
export function notifySessionsChanged(): void {}

/** Saves a session on this device and tells the screens. False when the device refused to store it. */
export function saveSession(userId: string, session: BrewSession): boolean {
  try {
    return getSessionStore(userId).put(session);
  } catch {
    return false;
  }
}

/**
 * The signed-in person's open brew sessions, newest first. The first render (and the server) is
 * "not ready"; after that the list follows the device's database (this tab and other tabs).
 */
export function useBrewSessions(): { sessions: BrewSession[]; ready: boolean; userId: string | null } {
  const { user, isLoading } = useSession();
  const userId = user?.id ?? null;
  const store = userId ? getSessionStore(userId) : null;
  const sessions = useSyncExternalStore(
    store?.subscribe ?? noop,
    store ? store.snapshot : () => EMPTY,
    () => EMPTY,
  );
  const ready = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => Boolean(store?.ready),
    () => false,
  );
  return { sessions, ready: ready && !isLoading, userId };
}

/** One session by id, with ways to change or remove it. */
export function useBrewSession(id: string | null) {
  const { sessions, ready, userId } = useBrewSessions();
  const session = id ? (sessions.find((s) => s.id === id) ?? null) : null;

  const update = useCallback(
    (change: (current: BrewSession) => BrewSession): BrewSession | null => {
      if (!userId || !id) return null;
      return getSessionStore(userId).update(id, change);
    },
    [userId, id],
  );

  const remove = useCallback((): void => {
    if (!userId || !id) return;
    getSessionStore(userId).remove(id);
  }, [userId, id]);

  return { session, ready, userId, update, remove };
}

/** Removes any session by id (the Home card's Discard). */
export function discardSession(userId: string, id: string): void {
  getSessionStore(userId).remove(id);
}
