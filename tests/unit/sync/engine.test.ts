import { afterEach, describe, expect, it } from 'vitest';
import { getMeta, setMeta } from '@/lib/sync/db';
import { META, outboxCounts, syncOnce } from '@/lib/sync/engine';
import { FULL_PULL_AFTER_MS } from '@/lib/sync/pull';
import {
  deleteBrew,
  discardBrew,
  editBrew,
  keepServerCopy,
  retryBrew,
  saveLog,
  undoDelete,
  useMyCopy,
} from '@/lib/sync/writes';
import type { LogBrewPayload } from '@/lib/brews/schema';
import { payload, session, setup, uuid } from './helpers';

let env: ReturnType<typeof setup>;
afterEach(() => env?.close());

async function logBrew(extra: Partial<LogBrewPayload['brew']> = {}, quickChange = false) {
  const id = uuid();
  const s = session(id);
  await env.db.sessions.put(s);
  await saveLog(env.db, s, payload(id, extra, quickChange), { now: env.clock.t });
  return id;
}
const ops = () => env.db.outbox.toArray();
const brew = (id: string) => env.db.brews.get(id);

describe('saving a log', () => {
  it('removes the session, adds a pending brew and a create op in one go', async () => {
    env = setup();
    const id = uuid();
    const s = session(id);
    await env.db.sessions.put(s);
    await saveLog(env.db, s, payload(id), { now: env.clock.t });
    expect(await env.db.sessions.get(id)).toBeUndefined();
    expect(await brew(id)).toMatchObject({ sync_state: 'pending', overall: 7.5, recipe: { slug: 'recipe' } });
    expect(await ops()).toMatchObject([{ kind: 'create', status: 'queued', brewId: id }]);
    // Saving the same session again does nothing.
    await saveLog(env.db, s, payload(id), { now: env.clock.t });
    expect(await ops()).toHaveLength(1);
  });

  it('a quick change shows the expected number until the server numbers it', async () => {
    env = setup();
    const id = await logBrew({}, true);
    expect(await brew(id)).toMatchObject({ pending_version_no: 2, version_no_snapshot: 2 });
  });
});

describe('queued → sending → done', () => {
  it('sends, replaces the brew with the server row and removes the op', async () => {
    env = setup();
    const id = await logBrew();
    const report = await syncOnce(env.deps);
    expect(report).toMatchObject({ status: 'ok', synced: [id], changed: true });
    expect(await ops()).toEqual([]);
    const row = await brew(id);
    expect(row).toMatchObject({ sync_state: 'synced', updated_at: env.server.rows.get(id)!.updated_at });
    expect(env.server.rows.size).toBe(1);
  });

  it('a quick change saved offline creates exactly one version, with its note', async () => {
    env = setup();
    env.server.offline();
    const id = await logBrew({}, true);
    expect((await syncOnce(env.deps)).status).toBe('offline');
    env.clock.t += 5000;
    await syncOnce(env.deps);
    expect(env.server.versions).toEqual([{ id: 'v-2', version_no: 2, change_note: 'Brewed with changes: grind 18 → 17' }]);
    const row = await brew(id);
    expect(row).toMatchObject({ sync_state: 'synced', pending_version_no: null, version_no_snapshot: 2 });
    expect(row?.version?.change_note).toBe('Brewed with changes: grind 18 → 17');
  });
});

describe('retry', () => {
  it('network failure: backs off and sends later', async () => {
    env = setup();
    const id = await logBrew();
    env.server.offline();
    expect((await syncOnce(env.deps)).status).toBe('offline');
    const [op] = await ops();
    expect(op).toMatchObject({ status: 'retry', attempts: 1, nextAttemptAt: env.clock.t + 2000 });
    // Not due yet: nothing is sent.
    await syncOnce(env.deps);
    expect(env.server.count('log_brew')).toBe(1);
    env.clock.t += 2000;
    await syncOnce(env.deps);
    expect(await ops()).toEqual([]);
    expect((await brew(id))?.sync_state).toBe('synced');
  });

  it('5xx then success', async () => {
    env = setup();
    await logBrew();
    env.server.fail({ type: 'http', status: 503, message: 'unavailable' });
    expect((await syncOnce(env.deps)).status).toBe('ok');
    expect((await ops())[0]?.status).toBe('retry');
    env.clock.t += 10_000;
    await syncOnce(env.deps);
    expect(await ops()).toEqual([]);
  });

  it('429 is retried, not refused', async () => {
    env = setup();
    await logBrew();
    env.server.fail({ type: 'http', status: 429, message: 'too many' });
    await syncOnce(env.deps);
    expect((await ops())[0]).toMatchObject({ status: 'retry', lastError: { code: 'http_429' } });
  });

  it('a timeout halfway through a batch keeps the rest for later, with no duplicates', async () => {
    env = setup();
    const a = await logBrew();
    env.clock.t += 1;
    const b = await logBrew();
    env.clock.t += 1;
    const c = await logBrew();
    // a reaches the server but its response is lost (a timeout): the run stops there.
    env.server.loseResponse();
    expect((await syncOnce(env.deps)).status).toBe('offline');
    expect(env.server.rows.has(a)).toBe(true);
    expect(env.server.rows.has(b)).toBe(false);
    expect(env.server.rows.has(c)).toBe(false);
    env.clock.t += 10_000;
    await syncOnce(env.deps);
    expect([...env.server.rows.keys()].sort()).toEqual([a, b, c].sort());
    expect(await ops()).toEqual([]);
  });
});

describe('lost response', () => {
  it('the server committed but the response was lost: the retry returns the same row, nothing duplicated', async () => {
    env = setup();
    const id = await logBrew();
    env.server.loseResponse();
    await syncOnce(env.deps);
    expect(env.server.rows.size).toBe(1);
    env.clock.t += 5000;
    await syncOnce(env.deps);
    expect(env.server.rows.size).toBe(1);
    expect(await ops()).toEqual([]);
    expect((await brew(id))?.sync_state).toBe('synced');
  });

  it('…with an edit in between: exactly one follow-up update with the returned base', async () => {
    env = setup();
    const id = await logBrew({ notes: 'first' });
    env.server.loseResponse();
    await syncOnce(env.deps);
    const firstUpdatedAt = env.server.rows.get(id)!.updated_at;
    // The person edits while the result is unknown: this can't merge into the sent create.
    await editBrew(env.db, id, { notes: 'edited' }, { now: env.clock.t });
    expect(await ops()).toHaveLength(2);
    env.clock.t += 5000;
    await syncOnce(env.deps);
    const updates = env.server.calls.filter((c) => c.fn === 'update_brew');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args).toMatchObject({ patch: { notes: 'edited' }, base: firstUpdatedAt });
    expect(env.server.rows.get(id)?.notes).toBe('edited');
    expect(env.server.rows.size).toBe(1);
    expect(await ops()).toEqual([]);
    expect(await brew(id)).toMatchObject({ notes: 'edited', sync_state: 'synced' });
  });

  it('a replayed update that already applied is done, not a conflict', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    await editBrew(env.db, id, { notes: 'once' }, { now: env.clock.t });
    env.server.loseResponse();
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)?.notes).toBe('once');
    env.clock.t += 5000;
    const report = await syncOnce(env.deps);
    expect(report.events).toEqual([]);
    expect(await ops()).toEqual([]);
    expect(await brew(id)).toMatchObject({ notes: 'once', sync_state: 'synced' });
  });
});

describe('conflict', () => {
  async function conflicted() {
    const id = await logBrew();
    await syncOnce(env.deps);
    env.server.editElsewhere(id, { notes: 'laptop' });
    await editBrew(env.db, id, { notes: 'phone' }, { now: env.clock.t });
    const report = await syncOnce(env.deps);
    return { id, report };
  }

  it('a newer server copy goes into the mirror and my change waits in the op', async () => {
    env = setup();
    const { id, report } = await conflicted();
    expect(report.events).toEqual([{ name: 'sync_failed', code: 'brew_conflict', kind: 'update' }]);
    expect(await brew(id)).toMatchObject({ notes: 'laptop', sync_state: 'conflict' });
    expect(await ops()).toMatchObject([{ status: 'conflict', payload: { notes: 'phone' } }]);
    expect(env.server.rows.get(id)?.notes).toBe('laptop');
  });

  it('Keep this drops my change', async () => {
    env = setup();
    const { id } = await conflicted();
    await keepServerCopy(env.db, id);
    expect(await ops()).toEqual([]);
    expect(await brew(id)).toMatchObject({ notes: 'laptop', sync_state: 'synced' });
  });

  it('Use mine re-sends my change on the new base', async () => {
    env = setup();
    const { id } = await conflicted();
    const serverBase = env.server.rows.get(id)!.updated_at;
    await useMyCopy(env.db, id, env.clock.t);
    expect((await ops())[0]).toMatchObject({ status: 'retry', baseUpdatedAt: serverBase });
    expect((await brew(id))?.notes).toBe('phone');
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)?.notes).toBe('phone');
    expect(await ops()).toEqual([]);
  });

  it('deleted on another device: Restore mine brings it back with my change', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    env.server.editElsewhere(id, { deleted_at: '2030-02-01T00:00:00.000Z' });
    await editBrew(env.db, id, { notes: 'phone' }, { now: env.clock.t });
    const report = await syncOnce(env.deps);
    expect(report.events[0]?.code).toBe('brew_deleted_elsewhere');
    await useMyCopy(env.db, id, env.clock.t);
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)).toMatchObject({ notes: 'phone', deleted_at: null });
  });

  it('deleted on another device: Keep deleted removes it from the phone', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    env.server.editElsewhere(id, { deleted_at: '2030-02-01T00:00:00.000Z' });
    await editBrew(env.db, id, { notes: 'phone' }, { now: env.clock.t });
    await syncOnce(env.deps);
    await keepServerCopy(env.db, id);
    expect(await brew(id)).toBeUndefined();
    expect(await ops()).toEqual([]);
  });
});

describe('attention', () => {
  it('a refused brew needs attention and never blocks a later brew', async () => {
    env = setup();
    const bad = await logBrew({ overall: null as unknown as number });
    env.clock.t += 1;
    const good = await logBrew();
    const report = await syncOnce(env.deps);
    expect(report.events).toEqual([{ name: 'sync_failed', code: 'overall_required', kind: 'create' }]);
    expect(await brew(bad)).toMatchObject({ sync_state: 'attention' });
    expect(await brew(good)).toMatchObject({ sync_state: 'synced' });
    expect(outboxCounts(await ops())).toEqual({ waiting: 0, attention: 1, conflict: 0 });
  });

  it('Edit fixes a refused brew and sends it again', async () => {
    env = setup();
    const bad = await logBrew({ overall: null as unknown as number });
    await syncOnce(env.deps);
    await editBrew(env.db, bad, { overall: 6 }, { now: env.clock.t });
    expect(await ops()).toMatchObject([{ kind: 'create', status: 'retry' }]);
    await syncOnce(env.deps);
    expect(await ops()).toEqual([]);
    expect(env.server.rows.get(bad)?.overall).toBe(6);
  });

  it('Retry sends it again as it is; Discard removes it from the phone', async () => {
    env = setup();
    const bad = await logBrew({ overall: null as unknown as number });
    await syncOnce(env.deps);
    await retryBrew(env.db, bad, env.clock.t);
    expect((await ops())[0]?.status).toBe('retry');
    await syncOnce(env.deps);
    expect((await ops())[0]?.status).toBe('attention');
    await discardBrew(env.db, bad);
    expect(await brew(bad)).toBeUndefined();
    expect(await ops()).toEqual([]);
    expect(env.server.rows.has(bad)).toBe(false);
  });
});

describe('auth', () => {
  it('an expired session pauses the whole queue and moves nothing to attention', async () => {
    env = setup();
    const id = await logBrew();
    env.server.session = 'auth';
    expect((await syncOnce(env.deps)).status).toBe('auth');
    expect(await getMeta(env.db, META.paused)).toBe('auth');
    expect(await ops()).toMatchObject([{ status: 'queued' }]);
    env.server.session = 'ok';
    await syncOnce(env.deps);
    expect(await getMeta(env.db, META.paused)).toBeNull();
    expect((await brew(id))?.sync_state).toBe('synced');
  });

  it('a 401 in the middle of a send pauses too', async () => {
    env = setup();
    await logBrew();
    env.server.fail({ type: 'http', status: 401, code: 'PGRST301', message: 'JWT expired' });
    expect((await syncOnce(env.deps)).status).toBe('auth');
    expect((await ops())[0]?.status).toBe('queued');
  });
});

describe('delete and Undo', () => {
  it('deleting a brew whose create is still queued sends nothing', async () => {
    env = setup();
    const id = await logBrew();
    const undo = await deleteBrew(env.db, id, { now: env.clock.t });
    expect(await brew(id)).toBeUndefined();
    expect(await ops()).toEqual([]);
    // Undo puts it back as it was.
    await undoDelete(env.db, undo!, { now: env.clock.t });
    expect(await brew(id)).toMatchObject({ sync_state: 'pending', deleted_at: null });
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)?.deleted_at).toBeNull();
    expect(env.server.count('update_brew')).toBe(0);
  });

  it('delete of a synced brew + Undo before sending: nothing is sent', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    const undo = await deleteBrew(env.db, id, { now: env.clock.t });
    expect((await brew(id))?.deleted_at).not.toBeNull();
    await undoDelete(env.db, undo!, { now: env.clock.t });
    expect(await ops()).toEqual([]);
    expect(await brew(id)).toMatchObject({ deleted_at: null, sync_state: 'synced' });
  });

  it('delete sent, then Undo: a restore clears deleted_at on the server', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    const undo = await deleteBrew(env.db, id, { now: env.clock.t });
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)?.deleted_at).not.toBeNull();
    // The server's time, never the phone's.
    expect(env.server.rows.get(id)!.deleted_at! > '2030').toBe(true);
    await undoDelete(env.db, undo!, { now: env.clock.t });
    expect((await ops())[0]).toMatchObject({ kind: 'update', payload: { deleted_at: null } });
    await syncOnce(env.deps);
    expect(env.server.rows.get(id)?.deleted_at).toBeNull();
  });
});

describe('pull', () => {
  it('brings in brews from another device, using the server clock for the cursor', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps); // first sync: a full pull
    const cursor = await getMeta<string>(env.db, META.cursor);
    expect(cursor).toBe(env.server.rows.get(id)!.updated_at);
    expect(cursor! > '2030').toBe(true); // the server's time, not the phone's (2026)

    env.server.editElsewhere(id, { notes: 'from the laptop' });
    await syncOnce(env.deps);
    expect((await brew(id))?.notes).toBe('from the laptop');
    const pulls = env.server.calls.filter((c) => c.fn === 'pullChanges');
    // The pull starts 5 minutes before the cursor.
    expect((pulls.at(-1)!.args as { since: string }).since).toBe(new Date(Date.parse(cursor!) - 5 * 60_000).toISOString());
  });

  it('the overlap re-reads rows without duplicating or rewriting them', async () => {
    env = setup();
    const id = await logBrew();
    await syncOnce(env.deps);
    const report = await syncOnce(env.deps);
    expect(report.changed).toBe(false);
    expect(await env.db.brews.count()).toBe(1);
    expect((await brew(id))?.sync_state).toBe('synced');
  });

  it('tombstones remove local rows, but not ones with a pending op', async () => {
    env = setup();
    const a = await logBrew();
    const b = await logBrew();
    await syncOnce(env.deps);
    env.server.editElsewhere(a, { deleted_at: '2030-02-01T00:00:00.000Z' });
    env.server.editElsewhere(b, { deleted_at: '2030-02-01T00:00:00.000Z' });
    // b has a pending edit and is offline-blocked: its row stays.
    await editBrew(env.db, b, { notes: 'mine' }, { now: env.clock.t });
    env.server.fail({ type: 'http', status: 400, code: 'P0001', message: 'overall_required' });
    await syncOnce(env.deps);
    expect(await brew(a)).toBeUndefined();
    expect(await brew(b)).toBeDefined();
  });

  it('a full re-pull after 25 days drops synced rows the server no longer has', async () => {
    env = setup();
    const a = await logBrew();
    const b = await logBrew();
    await syncOnce(env.deps);
    env.server.rows.delete(a); // purged on the server
    env.clock.t += FULL_PULL_AFTER_MS + 1;
    await syncOnce(env.deps);
    expect(env.server.count('pullRecent')).toBe(2);
    expect(await brew(a)).toBeUndefined();
    expect(await brew(b)).toBeDefined();
  });

  it('never moves the cursor back, and never from the phone clock', async () => {
    env = setup();
    await logBrew();
    await syncOnce(env.deps);
    const before = await getMeta<string>(env.db, META.cursor);
    env.clock.t += 60 * 60_000; // the phone's clock jumps
    await syncOnce(env.deps);
    expect(await getMeta<string>(env.db, META.cursor)).toBe(before);
    await setMeta(env.db, META.cursor, before);
  });
});
