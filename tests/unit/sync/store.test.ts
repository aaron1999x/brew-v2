import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionsKey } from '@/lib/brews/sessions';
import { clearUserData, isPersonalKey } from '@/lib/sync/clear';
import { closeLocalDb, dbName, getLocalDb, migrateSessions } from '@/lib/sync/db';
import { createKeyValuePersister, persistKey, shouldPersistQuery } from '@/lib/sync/persist';
import { advanceCursor, droppedByFullPull, needsFullPull, planPull, pullSince, trimToLimit, FULL_PULL_AFTER_MS } from '@/lib/sync/pull';
import { diffFromServer, patchApplied } from '@/lib/sync/reconcile';
import type { ServerBrew } from '@/lib/sync/types';
import { session, USER, uuid } from './helpers';

const row = (id: string, updated_at: string, extra: Partial<ServerBrew> = {}) =>
  ({ id, updated_at, deleted_at: null, brewed_at: updated_at, ...extra }) as ServerBrew;

describe('pull helpers', () => {
  it('starts 5 minutes before the cursor', () => {
    expect(pullSince('2030-01-01T00:10:00.000Z')).toBe('2030-01-01T00:05:00.000Z');
  });
  it('the cursor is the highest updated_at seen and never moves back', () => {
    const rows = [row('a', '2030-01-01T00:00:02.000Z'), row('b', '2030-01-01T00:00:01.000Z')];
    expect(advanceCursor(null, rows)).toBe('2030-01-01T00:00:02.000Z');
    expect(advanceCursor('2030-01-02T00:00:00.000Z', rows)).toBe('2030-01-02T00:00:00.000Z');
    // The server's own string is kept (microseconds included).
    expect(advanceCursor(null, [row('c', '2030-01-01T00:00:02.123456+00:00')])).toBe('2030-01-01T00:00:02.123456+00:00');
  });
  it('a full re-pull on the first sync and after 25 days', () => {
    expect(needsFullPull({ cursor: null, lastPullAt: null }, 0)).toBe(true);
    expect(needsFullPull({ cursor: 'x', lastPullAt: 0 }, FULL_PULL_AFTER_MS)).toBe(false);
    expect(needsFullPull({ cursor: 'x', lastPullAt: 0 }, FULL_PULL_AFTER_MS + 1)).toBe(true);
  });
  it('overlapping rows collapse to the newest copy; pending brews are left alone', () => {
    const plan = planPull(
      [
        row('a', '2030-01-01T00:00:01.000Z', { notes: 'old' }),
        row('a', '2030-01-01T00:00:02.000Z', { notes: 'new' }),
        row('b', '2030-01-01T00:00:01.000Z', { deleted_at: '2030-01-01T00:00:01.000Z' }),
        row('c', '2030-01-01T00:00:01.000Z', { deleted_at: '2030-01-01T00:00:01.000Z' }),
      ],
      new Set(['c']),
    );
    expect(plan.put.map((r) => r.notes)).toEqual(['new']);
    expect(plan.remove).toEqual(['b']);
  });
  it('a full re-pull drops synced rows the server no longer has, never pending ones', () => {
    expect(
      droppedByFullPull(
        [
          { id: 'a', sync_state: 'synced' },
          { id: 'b', sync_state: 'pending' },
          { id: 'c', sync_state: 'synced' },
        ],
        new Set(['c']),
      ),
    ).toEqual(['a']);
  });
  it('keeps the newest 200, plus anything pending', () => {
    const local = Array.from({ length: 203 }, (_, i) => ({
      id: `b${i}`,
      brewed_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      sync_state: i === 0 ? 'pending' : 'synced',
    }));
    expect(trimToLimit(local)).toEqual(['b2', 'b1']);
  });
});

describe('reconcile', () => {
  const server = row('a', '2030-01-01T00:00:01.000Z', {
    brewed_at: '2026-11-30T08:00:00+00:00',
    notes: 'first',
    overall: 7.5,
    flavours: ['Orange'],
  });
  it('finds what the phone changed since the server row', () => {
    expect(diffFromServer(server, { ...server, notes: 'edited' })).toEqual({ notes: 'edited' });
    // Same instant in another format, same numbers and tags: no difference.
    expect(diffFromServer(server, { ...server, brewed_at: '2026-11-30T08:00:00.000Z' })).toEqual({});
  });
  it('tells whether a patch already applied (a replay after a lost response)', () => {
    expect(patchApplied({ notes: 'first', overall: 7.5 }, server)).toBe(true);
    expect(patchApplied({ notes: 'other' }, server)).toBe(false);
    expect(patchApplied({ deleted_at: '2026-01-01T00:00:00Z' }, { ...server, deleted_at: '2030-01-01T00:00:00Z' })).toBe(true);
    expect(patchApplied({ deleted_at: null }, server)).toBe(true);
    expect(patchApplied({ deleted_at: '2026-01-01T00:00:00Z' }, server)).toBe(false);
  });
});

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe('sessions migration', () => {
  let userId = '';
  afterEach(() => closeLocalDb(userId));

  it('copies M4 sessions into the database, then removes the key', async () => {
    userId = USER;
    const db = getLocalDb(`${userId}-m1`);
    const s1 = session();
    const s2 = session();
    const storage = memoryStorage({ [sessionsKey(USER)]: JSON.stringify([s1, s2]) });
    expect(await migrateSessions(db, USER, storage)).toBe(2);
    expect((await db.sessions.toArray()).map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort());
    expect(storage.data.has(sessionsKey(USER))).toBe(false);
    closeLocalDb(`${userId}-m1`);
  });

  it('is idempotent and keeps a newer copy already in the database', async () => {
    const db = getLocalDb(`${USER}-m2`);
    const s1 = session();
    await db.sessions.put({ ...s1, updatedAt: 9999, form: null });
    const storage = memoryStorage({ [sessionsKey(USER)]: JSON.stringify([s1]) });
    expect(await migrateSessions(db, USER, storage)).toBe(0);
    expect((await db.sessions.get(s1.id))?.updatedAt).toBe(9999);
    expect(await migrateSessions(db, USER, storage)).toBe(0); // nothing left to copy
    closeLocalDb(`${USER}-m2`);
  });

  it('skips bad JSON and bad entries', async () => {
    const db = getLocalDb(`${USER}-m3`);
    const good = session();
    const bad = memoryStorage({ [sessionsKey(USER)]: '{not json' });
    expect(await migrateSessions(db, USER, bad)).toBe(0);
    expect(bad.data.has(sessionsKey(USER))).toBe(false);
    const mixed = memoryStorage({ [sessionsKey(USER)]: JSON.stringify([{ nope: true }, good]) });
    expect(await migrateSessions(db, USER, mixed)).toBe(1);
    closeLocalDb(`${USER}-m3`);
  });

  it('keeps the key when the copy fails', async () => {
    const db = getLocalDb(`${USER}-m4`);
    const storage = memoryStorage({ [sessionsKey(USER)]: JSON.stringify([session()]) });
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(migrateSessions(db, USER, storage)).rejects.toThrow('QuotaExceededError');
    expect(storage.data.has(sessionsKey(USER))).toBe(true);
    closeLocalDb(`${USER}-m4`);
  });
});

describe('sign-out clear', () => {
  it('removes the database, the persisted cache, personal keys and page caches', async () => {
    const userId = `user-${uuid()}`;
    const db = getLocalDb(userId);
    await db.meta.put({ key: 'x', value: 1 });
    const idb = new Map<string, unknown>([[persistKey(userId), { clientState: {} }], ['other', 1]]);
    const storage = memoryStorage({
      [`brew-sessions:v1:${userId}`]: '[]',
      [`recipe-draft:${userId}:r:v:edit`]: '{}',
      'recipe-draft:new': '{}',
      'brew-timer-prefs:v1': '{}',
      theme: 'dark',
    });
    const cacheNames = ['pages', 'rsc', 'serwist-precache-v2', 'pages-2'];
    const caches = {
      keys: async () => [...cacheNames],
      delete: async (name: string) => {
        cacheNames.splice(cacheNames.indexOf(name), 1);
        return true;
      },
    };
    await clearUserData(userId, { idb: { del: async (k) => void idb.delete(k) }, storage, caches });
    expect(await Dexie.exists(dbName(userId))).toBe(false);
    expect(idb.has(persistKey(userId))).toBe(false);
    expect(idb.has('other')).toBe(true);
    expect([...storage.data.keys()].sort()).toEqual(['brew-timer-prefs:v1', 'theme']);
    expect(cacheNames).toEqual(['serwist-precache-v2']);
  });

  it('only counts keys that are someone’s data as personal', () => {
    expect(isPersonalKey('brew-sessions:v1:abc', 'abc')).toBe(true);
    expect(isPersonalKey('recipe-draft:me:r:v:edit', 'abc')).toBe(true);
    expect(isPersonalKey('brew-timer-prefs:v1', 'abc')).toBe(false);
  });
});

describe('persisted query cache', () => {
  const q = (queryKey: unknown[], data: unknown = {}, status = 'success') =>
    ({ queryKey, state: { status, data } }) as never;

  it('keeps my recipes, versions, gear, settings and profile', () => {
    for (const key of [['recipes', 'mine', {}], ['gear'], ['gear-catalog'], ['settings'], ['profile', 'me'], ['brew-stats']]) {
      expect(shouldPersistQuery(q(key), 'me')).toBe(true);
    }
    expect(shouldPersistQuery(q(['recipe', 'aaron', 'v60'], { owner: { id: 'me' } }), 'me')).toBe(true);
  });

  it("never keeps someone else's page, brews (in Dexie) or failed queries", () => {
    expect(shouldPersistQuery(q(['recipe', 'bob', 'v60'], { owner: { id: 'bob' } }), 'me')).toBe(false);
    expect(shouldPersistQuery(q(['profile', 'bob']), 'me')).toBe(false);
    expect(shouldPersistQuery(q(['verified', 'all']), 'me')).toBe(false);
    expect(shouldPersistQuery(q(['brews', 'mine', {}]), 'me')).toBe(false);
    expect(shouldPersistQuery(q(['brew', 'x']), 'me')).toBe(false);
    expect(shouldPersistQuery(q(['gear'], null, 'error'), 'me')).toBe(false);
  });

  it('stores each person under their own key', async () => {
    const store = new Map<string, unknown>();
    const kv = {
      get: async <T,>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      del: async (k: string) => void store.delete(k),
    };
    await createKeyValuePersister(kv, 'a').persistClient({ timestamp: 1, buster: 'x', clientState: { queries: [], mutations: [] } });
    expect(await createKeyValuePersister(kv, 'b').restoreClient()).toBeUndefined();
    expect(await createKeyValuePersister(kv, 'a').restoreClient()).toMatchObject({ timestamp: 1 });
  });
});
