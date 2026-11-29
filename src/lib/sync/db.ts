import Dexie, { type Table } from 'dexie';
import { parseSessions, sessionsKey, type StorageLike } from '@/lib/brews/sessions';
import type { BrewSession } from '@/lib/brews/schema';
import type { LocalBrew, OutboxOp } from './types';

/**
 * The phone's own data, one IndexedDB database per person (`brew-local-v1-<userId>`):
 *   sessions  brew sessions (timer + log draft) until the log is saved          key: id
 *   brews     the local mirror of my brews (the latest 200 plus anything pending)  key: id
 *   outbox    writes waiting to reach the server                                 key: opId
 *   meta      the sync cursor, last pull, flags                                  key: key
 * New schema versions are added with `this.version(n).stores(…).upgrade(…)`; data is never wiped.
 */

export const DB_PREFIX = 'brew-local-v1-';
export const dbName = (userId: string): string => `${DB_PREFIX}${userId}`;

export type MetaRow = { key: string; value: unknown };

export class LocalDb extends Dexie {
  sessions!: Table<BrewSession, string>;
  brews!: Table<LocalBrew, string>;
  outbox!: Table<OutboxOp, string>;
  meta!: Table<MetaRow, string>;

  constructor(userId: string) {
    super(dbName(userId));
    this.version(1).stores({
      sessions: 'id, createdAt',
      brews: 'id, brewed_at, recipe_id, recipe_version_id, sync_state',
      outbox: 'opId, brewId, createdAt, status',
      meta: 'key',
    });
  }
}

const open = new Map<string, LocalDb>();

/** The person's database, opened once per page. */
export function getLocalDb(userId: string): LocalDb {
  let db = open.get(userId);
  if (!db) {
    db = new LocalDb(userId);
    open.set(userId, db);
  }
  return db;
}

/** Closes and forgets an open database (before it is deleted, or in tests). */
export function closeLocalDb(userId: string): void {
  open.get(userId)?.close();
  open.delete(userId);
}

export async function getMeta<T>(db: LocalDb, key: string): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}

export async function setMeta(db: LocalDb, key: string, value: unknown): Promise<void> {
  await db.meta.put({ key, value });
}

/**
 * One-off move of M4's sessions from localStorage into the database. Idempotent: a session
 * already in the database (and possibly newer) is kept; unreadable entries are skipped; the
 * localStorage key is removed only after the copy has committed. Returns how many were copied.
 */
export async function migrateSessions(
  db: LocalDb,
  userId: string,
  storage: StorageLike | null,
): Promise<number> {
  if (!storage) return 0;
  const key = sessionsKey(userId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return 0;
  }
  if (raw == null) return 0;
  const sessions = parseSessions(userId, raw);
  let copied = 0;
  await db.transaction('rw', db.sessions, async () => {
    for (const session of sessions) {
      const existing = await db.sessions.get(session.id);
      if (existing && existing.updatedAt >= session.updatedAt) continue;
      await db.sessions.put(session);
      copied += 1;
    }
  });
  try {
    storage.removeItem(key);
  } catch {
    /* the copy is done; a key left behind is copied again harmlessly next time */
  }
  return copied;
}
