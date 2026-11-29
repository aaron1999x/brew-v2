import type { Page } from '@playwright/test';

/**
 * Reads one table of the signed-in person's local database (`brew-local-v1-<userId>`, Dexie) in
 * the page, without Dexie. An empty list when the database or table doesn't exist yet.
 */
export async function localTable<T = Record<string, unknown>>(
  page: Page,
  userId: string,
  table: 'sessions' | 'brews' | 'outbox' | 'meta',
): Promise<T[]> {
  return page.evaluate(
    async ({ name, table }) => {
      const names = (await indexedDB.databases()).map((d) => d.name);
      if (!names.includes(name)) return [];
      return new Promise<T[]>((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(table)) {
            db.close();
            resolve([]);
            return;
          }
          const all = db.transaction(table, 'readonly').objectStore(table).getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            db.close();
            resolve(all.result as T[]);
          };
        };
      });
    },
    { name: `brew-local-v1-${userId}`, table },
  );
}

/** The person's open brew sessions on this device. */
export const localSessions = <T = Record<string, unknown>>(page: Page, userId: string) =>
  localTable<T>(page, userId, 'sessions');
