import type { BrewSession, LogBrewPayload } from '@/lib/brews/schema';
import { setMeta, type LocalDb } from './db';
import { META } from './engine';
import { localFromLog } from './local';
import { createOp, opsFor, queueDelete, queueUndoDelete, queueUpdate, requeue, type QueueResult } from './outbox';
import { applyPatch } from './reconcile';
import type { BrewPatch, LocalBrew, OutboxOp } from './types';

/**
 * Writes on the phone. Each one is a single Dexie transaction over the tables it touches, so the
 * mirror and the outbox never disagree. None of them needs a connection; the caller asks for a
 * sync afterwards.
 */

type Clock = { now: number; opId?: string };
const newId = () => globalThis.crypto.randomUUID();

async function applyQueue(db: LocalDb, before: readonly OutboxOp[], result: QueueResult): Promise<void> {
  const after = new Map(result.ops.map((o) => [o.opId, o]));
  const gone = before.filter((o) => !after.has(o.opId)).map((o) => o.opId);
  if (gone.length) await db.outbox.bulkDelete(gone);
  const beforeById = new Map(before.map((o) => [o.opId, o]));
  const changed = result.ops.filter((o) => beforeById.get(o.opId) !== o);
  if (changed.length) await db.outbox.bulkPut(changed);
}

/**
 * Saving a log: removes the session, puts the brew in the mirror as pending and queues its
 * create, all at once. Saving the same session twice does nothing the second time.
 */
export async function saveLog(
  db: LocalDb,
  session: BrewSession,
  payload: LogBrewPayload,
  clock: Clock,
): Promise<LocalBrew> {
  return db.transaction('rw', db.sessions, db.brews, db.outbox, async () => {
    const existing = await db.brews.get(payload.brew.id);
    await db.sessions.delete(session.id);
    if (existing) return existing;
    const local = localFromLog(session, payload, clock.now);
    await db.brews.put(local);
    await db.outbox.add(createOp({ opId: clock.opId ?? newId(), brewId: local.id, now: clock.now }, payload));
    return local;
  });
}

/** An edit of a brew on the phone (merged into anything of it not sent yet). */
export async function editBrew(db: LocalDb, brewId: string, patch: BrewPatch, clock: Clock): Promise<LocalBrew | null> {
  return db.transaction('rw', db.brews, db.outbox, async () => {
    const local = await db.brews.get(brewId);
    if (!local) return null;
    const before = opsFor(await db.outbox.where('brewId').equals(brewId).toArray(), brewId);
    const result = queueUpdate(before, { opId: clock.opId ?? newId(), brewId, now: clock.now }, patch, local.updated_at);
    await applyQueue(db, before, result);
    const next: LocalBrew = { ...applyPatch(local, patch), sync_state: 'pending' };
    await db.brews.put(next);
    return next;
  });
}

/** What Undo needs to put a delete back. */
export type DeleteUndo = { brewId: string; removed: OutboxOp[]; before: LocalBrew };

/** A delete on the phone. A brew whose create was never sent simply disappears (nothing is sent). */
export async function deleteBrew(db: LocalDb, brewId: string, clock: Clock): Promise<DeleteUndo | null> {
  return db.transaction('rw', db.brews, db.outbox, async () => {
    const local = await db.brews.get(brewId);
    if (!local) return null;
    const before = opsFor(await db.outbox.where('brewId').equals(brewId).toArray(), brewId);
    const result = queueDelete(before, { opId: clock.opId ?? newId(), brewId, now: clock.now }, local.updated_at);
    await applyQueue(db, before, result);
    if (result.dropLocal) await db.brews.delete(brewId);
    else await db.brews.put({ ...local, deleted_at: new Date(clock.now).toISOString(), sync_state: 'pending' });
    return { brewId, removed: result.removed, before: local };
  });
}

/** Undo of a delete: before it was sent, it is taken back; after, a restore is queued. */
export async function undoDelete(db: LocalDb, undo: DeleteUndo, clock: Clock): Promise<LocalBrew> {
  return db.transaction('rw', db.brews, db.outbox, async () => {
    const before = opsFor(await db.outbox.where('brewId').equals(undo.brewId).toArray(), undo.brewId);
    const current = (await db.brews.get(undo.brewId)) ?? undo.before;
    const result = queueUndoDelete(
      before,
      { opId: clock.opId ?? newId(), brewId: undo.brewId, now: clock.now },
      undo.removed,
      current.updated_at,
    );
    await applyQueue(db, before, result);
    const stillQueued = result.ops.some((o) => o.brewId === undo.brewId);
    // An unsent delete taken back leaves exactly what was there before.
    const next: LocalBrew = stillQueued
      ? { ...current, deleted_at: null, sync_state: 'pending' }
      : { ...undo.before, deleted_at: null };
    await db.brews.put(next);
    return next;
  });
}

/** Retry from Needs attention. */
export async function retryBrew(db: LocalDb, brewId: string, now: number): Promise<void> {
  await db.transaction('rw', db.brews, db.outbox, async () => {
    const ops = opsFor(await db.outbox.where('brewId').equals(brewId).toArray(), brewId);
    const head = ops[0];
    if (!head || head.status !== 'attention') return;
    await db.outbox.put(requeue(head, now));
    const local = await db.brews.get(brewId);
    if (local) await db.brews.put({ ...local, sync_state: 'pending' });
  });
}

/**
 * Discard from Needs attention: my unsent changes to this brew are deleted from the phone. A brew
 * the server never had disappears; otherwise the phone's copy is dropped and the next pull reads
 * the server's again (a full re-pull, so it comes back even if it didn't change).
 */
export async function discardBrew(db: LocalDb, brewId: string): Promise<void> {
  await db.transaction('rw', db.brews, db.outbox, db.meta, async () => {
    const ops = await db.outbox.where('brewId').equals(brewId).toArray();
    await db.outbox.bulkDelete(ops.map((o) => o.opId));
    await db.brews.delete(brewId);
    if (!ops.some((o) => o.kind === 'create')) await setMeta(db, META.lastPullAt, null);
  });
}

/** "Keep this" (or "Keep deleted"): my change is dropped and the server copy stays. */
export async function keepServerCopy(db: LocalDb, brewId: string): Promise<void> {
  await db.transaction('rw', db.brews, db.outbox, async () => {
    const ops = await db.outbox.where('brewId').equals(brewId).toArray();
    await db.outbox.bulkDelete(ops.map((o) => o.opId));
    const local = await db.brews.get(brewId);
    if (!local) return;
    if (local.deleted_at) await db.brews.delete(brewId);
    else await db.brews.put({ ...local, sync_state: 'synced' });
  });
}

/**
 * "Use mine" (or "Restore mine" for a brew deleted elsewhere): my change is sent again on the
 * server copy's updated_at. Restoring also clears deleted_at.
 */
export async function useMyCopy(db: LocalDb, brewId: string, now: number): Promise<void> {
  await db.transaction('rw', db.brews, db.outbox, async () => {
    const ops = opsFor(await db.outbox.where('brewId').equals(brewId).toArray(), brewId);
    const head = ops[0];
    const server = await db.brews.get(brewId);
    if (!head || head.status !== 'conflict' || !server) return;
    const restore = Boolean(server.deleted_at) && head.kind !== 'delete';
    const patch = { ...(head.payload as BrewPatch), ...(restore ? { deleted_at: null } : {}) };
    await db.outbox.put({ ...requeue(head, now, server.updated_at), payload: patch });
    await db.brews.put({ ...applyPatch(server, patch), sync_state: 'pending' });
  });
}
