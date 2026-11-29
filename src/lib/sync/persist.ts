import type { Query } from '@tanstack/react-query';
import type { PersistedClient, Persister } from '@tanstack/react-query-persist-client';

/**
 * The TanStack Query cache kept in IndexedDB, per person, so recipes, versions, gear, settings and
 * profile are there with no connection. Brews aren't in it (they live in Dexie), and neither are
 * other people's pages.
 */

export const PERSIST_PREFIX = 'rq-cache-v1-';
export const persistKey = (userId: string): string => `${PERSIST_PREFIX}${userId}`;
export const PERSIST_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/** A new build drops the persisted cache (data shapes can change between releases). */
export const persistBuster = `${process.env.NEXT_PUBLIC_APP_VERSION ?? 'dev'}-${process.env.NEXT_PUBLIC_COMMIT_SHA ?? 'local'}`;

const OWN_ROOTS = new Set(['recipes', 'gear', 'gear-catalog', 'settings', 'brew-stats']);

/** Whether a query is worth keeping offline and is the person's own. */
export function shouldPersistQuery(
  query: Pick<Query, 'queryKey' | 'state'>,
  userId: string,
): boolean {
  if (query.state.status !== 'success') return false;
  const [root, second] = query.queryKey as readonly unknown[];
  if (typeof root !== 'string') return false;
  if (OWN_ROOTS.has(root)) return true;
  if (root === 'profile') return second === 'me';
  if (root === 'recipe') {
    // A recipe page: only my own recipes (a public page of someone else stays online-only).
    const data = query.state.data as { owner?: { id?: string } } | null | undefined;
    return data?.owner?.id === userId;
  }
  return false;
}

export type KeyValue = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
};

/** A persister over a key-value store (idb-keyval in the app), one key per person. */
export function createKeyValuePersister(store: KeyValue, userId: string): Persister {
  const key = persistKey(userId);
  return {
    persistClient: (client: PersistedClient) => store.set(key, client),
    restoreClient: () => store.get<PersistedClient>(key),
    removeClient: () => store.del(key),
  };
}
