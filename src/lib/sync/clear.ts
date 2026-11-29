import Dexie from 'dexie';
import { closeLocalDb, dbName } from './db';
import { persistKey } from './persist';

/**
 * Everything on this phone that holds one person's data, removed at sign-out and account
 * deletion: their Dexie database, their persisted query cache, their localStorage keys (brew
 * sessions, recipe editor drafts) and the service worker's runtime page caches (pages rendered
 * with their data). Device settings that aren't anyone's data (timer sound, theme) stay.
 */

/** Runtime caches the service worker fills with pages (see src/sw/sw.ts). */
export const RUNTIME_CACHE_PREFIXES = ['pages', 'rsc'] as const;

/** localStorage keys that belong to a person: ones naming their id, and every recipe draft. */
export function isPersonalKey(key: string, userId: string): boolean {
  return key.includes(userId) || key.startsWith('recipe-draft:') || key.startsWith('brew-sessions:');
}

type KeyValueStore = { del(key: string): Promise<void> };
type StorageLike = Pick<Storage, 'length' | 'key' | 'removeItem'>;
type CacheStorageLike = Pick<CacheStorage, 'keys' | 'delete'>;

export type ClearDeps = {
  idb: KeyValueStore;
  storage: StorageLike | null;
  caches: CacheStorageLike | null;
};

export async function clearUserData(userId: string, deps: ClearDeps): Promise<void> {
  closeLocalDb(userId);
  await Dexie.delete(dbName(userId));
  await deps.idb.del(persistKey(userId));

  if (deps.storage) {
    const keys: string[] = [];
    for (let i = 0; i < deps.storage.length; i += 1) {
      const key = deps.storage.key(i);
      if (key && isPersonalKey(key, userId)) keys.push(key);
    }
    for (const key of keys) deps.storage.removeItem(key);
  }

  if (deps.caches) {
    const names = await deps.caches.keys();
    await Promise.all(
      names
        .filter((name) => RUNTIME_CACHE_PREFIXES.some((p) => name === p || name.startsWith(`${p}-`)))
        .map((name) => deps.caches!.delete(name)),
    );
  }
}
