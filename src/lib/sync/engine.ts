import { classify, toOpError } from './classify';
import { getMeta, setMeta, type LocalDb } from './db';
import { localFromServer, mergeServerRow } from './local';
import { afterFailure, isWaiting, markSending, opsFor, readyOps, recoverInterrupted } from './outbox';
import {
  advanceCursor,
  droppedByFullPull,
  LOCAL_BREW_LIMIT,
  needsFullPull,
  pageAfter,
  planPull,
  PULL_PAGE_SIZE,
  pullSince,
  trimToLimit,
} from './pull';
import { diffFromServer, patchApplied } from './reconcile';
import type { ServerBrewJoined, Transport } from './transport';
import {
  isCreate,
  PATCH_KEYS,
  type BrewPatch,
  type LocalBrew,
  type OpKind,
  type OutboxOp,
  type ServerBrew,
} from './types';

/**
 * One sync run: send what is ready, then (once nothing is left to send) pull server changes.
 * The caller makes sure only one run happens at a time (see SyncProvider).
 */

export type SyncDeps = {
  db: LocalDb;
  transport: Transport;
  now: () => number;
  random: () => number;
};

export type SyncEvent = { name: 'sync_failed'; code: string; kind: OpKind };

export type SyncReport = {
  /** `offline`: a request failed on the network (navigator.onLine isn't trusted). */
  status: 'ok' | 'offline' | 'auth';
  /** Something in the mirror changed: the brew queries should refetch. */
  changed: boolean;
  /** A quick change created a version: recipe queries should refetch too. */
  versionCreated: boolean;
  /** Brews the server accepted in this run. */
  synced: string[];
  events: SyncEvent[];
};

export const META = {
  cursor: 'pull.cursor',
  lastPullAt: 'pull.lastPullAt',
  paused: 'sync.paused',
} as const;

const EDITABLE = PATCH_KEYS.filter((k) => k !== 'deleted_at');

/** The phone's editable fields on top of a server row, kept while more of my changes are queued. */
function overlayLocal(server: LocalBrew, local: LocalBrew | undefined): LocalBrew {
  if (!local) return server;
  const out: Record<string, unknown> = { ...server };
  for (const key of EDITABLE) out[key] = local[key];
  out.deleted_at = local.deleted_at;
  return out as LocalBrew;
}

export async function syncOnce(deps: SyncDeps): Promise<SyncReport> {
  const { db, transport, now } = deps;
  const report: SyncReport = { status: 'ok', changed: false, versionCreated: false, synced: [], events: [] };

  // A send cut short by closing the app: its result is unknown, so it is retried.
  await db.transaction('rw', db.outbox, async () => {
    const stuck = await db.outbox.where('status').equals('sending').toArray();
    for (const op of stuck) await db.outbox.put(recoverInterrupted(op, now()));
  });

  const session = await transport.ensureSession();
  if (session === 'auth') {
    await setMeta(db, META.paused, 'auth');
    report.status = 'auth';
    return report;
  }
  if (session === 'network') {
    report.status = 'offline';
    return report;
  }
  await setMeta(db, META.paused, null);

  // ---- send -----------------------------------------------------------------------------------
  for (;;) {
    const ready = readyOps(await db.outbox.toArray(), now());
    if (ready.length === 0) break;
    let stop = false;
    for (const op of ready) {
      const result = await sendOne(deps, op, report);
      if (result === 'offline' || result === 'auth') {
        report.status = result;
        stop = true;
        break;
      }
    }
    if (stop) return report;
  }

  // ---- pull (only once nothing is left to send) ------------------------------------------------
  const ops = await db.outbox.toArray();
  if (ops.some((o) => o.status === 'queued' || o.status === 'retry')) return report;
  const pulled = await pull(deps, new Set(ops.map((o) => o.brewId)));
  if (pulled === 'offline') report.status = 'offline';
  else if (pulled) report.changed = true;
  return report;
}

type SendResult = 'sent' | 'failed' | 'offline' | 'auth';

async function sendOne(deps: SyncDeps, queued: OutboxOp, report: SyncReport): Promise<SendResult> {
  const { db, transport, now, random } = deps;
  const op = markSending(queued);
  await db.outbox.put(op);
  const local = await db.brews.get(op.brewId);

  const result = isCreate(op)
    ? await transport.logBrew(op.payload)
    : await transport.updateBrew(op.brewId, op.payload as BrewPatch, op.baseUpdatedAt ?? local?.updated_at ?? '');

  if (result.ok) {
    await onSuccess(deps, op, result.data, report);
    return 'sent';
  }

  const outcome = classify(result.error, op.kind);
  if (outcome === 'conflict') return onConflict(deps, op, report);

  const error = toOpError(result.error);
  const next = afterFailure(op, outcome, error, now(), random());
  await db.transaction('rw', db.outbox, db.brews, async () => {
    await db.outbox.put(next);
    if (outcome === 'attention' && local) await db.brews.put({ ...local, sync_state: 'attention' });
  });
  if (outcome === 'attention') {
    report.events.push({ name: 'sync_failed', code: error.code, kind: op.kind });
    report.changed = true;
  }
  if (outcome === 'auth') {
    await setMeta(db, META.paused, 'auth');
    return 'auth';
  }
  return result.error.type === 'network' ? 'offline' : 'failed';
}

/**
 * The server accepted an op. A create may have returned a brew saved by an earlier send whose
 * response was lost: its fields are then the first payload's, so anything the person changed
 * since (still on the phone) becomes exactly one follow-up update on the returned base.
 */
async function onSuccess(deps: SyncDeps, op: OutboxOp, row: ServerBrew, report: SyncReport): Promise<void> {
  const { db, transport, now } = deps;
  const quickChange = isCreate(op) && op.payload.newVersion != null;
  // log_brew returns no joins; a quick change also needs the new version's number and note.
  let joined: ServerBrewJoined | null = null;
  if (quickChange) {
    const fetched = await transport.getBrew(op.brewId);
    if (fetched.ok) joined = fetched.data;
  }

  await db.transaction('rw', db.outbox, db.brews, async () => {
    await db.outbox.delete(op.opId);
    const local = await db.brews.get(op.brewId);
    let later = opsFor(await db.outbox.where('brewId').equals(op.brewId).toArray(), op.brewId);

    if (isCreate(op)) {
      // Fold queued edits into one reconcile update against what the server really holds.
      const edits = later.filter((o) => o.kind === 'update');
      if (edits.length) await db.outbox.bulkDelete(edits.map((o) => o.opId));
      later = later.filter((o) => o.kind !== 'update');
      const diff = local ? diffFromServer(row, local) : {};
      if (Object.keys(diff).length > 0) {
        const follow: OutboxOp = {
          opId: globalThis.crypto.randomUUID(),
          brewId: op.brewId,
          kind: 'update',
          payload: diff,
          baseUpdatedAt: row.updated_at,
          status: 'queued',
          attempts: 0,
          nextAttemptAt: now(),
          lastError: null,
          createdAt: op.createdAt,
        };
        await db.outbox.add(follow);
        later = [follow, ...later];
      }
    }

    const server = joined ? localFromServer(joined) : mergeServerRow(row, local, 'synced');
    if (later.length > 0) {
      // The brew's next op is based on what the server holds now.
      const head = later[0];
      if (head && head.baseUpdatedAt === null) await db.outbox.put({ ...head, baseUpdatedAt: row.updated_at });
      await db.brews.put({ ...overlayLocal(server, local), sync_state: 'pending' });
    } else {
      await db.brews.put(server);
    }
  });
  report.changed = true;
  report.synced.push(op.brewId);
  if (quickChange) report.versionCreated = true;
}

/**
 * The server copy changed since my base. A replay of an update that already applied (first send
 * worked, response lost) also lands here: if the server already holds every field of my patch,
 * the op is done. Otherwise the server copy goes into the mirror and my change waits for a choice.
 */
async function onConflict(deps: SyncDeps, op: OutboxOp, report: SyncReport): Promise<SendResult> {
  const { db, transport, now, random } = deps;
  const fetched = await transport.getBrew(op.brewId);
  if (!fetched.ok) {
    const outcome = classify(fetched.error, op.kind);
    await db.outbox.put(afterFailure(op, outcome === 'conflict' ? 'retry' : outcome, toOpError(fetched.error), now(), random()));
    return fetched.error.type === 'network' ? 'offline' : outcome === 'auth' ? 'auth' : 'failed';
  }
  const server = fetched.data;
  if (!server) {
    const error = { code: 'brew_not_found' };
    await db.outbox.put(afterFailure(op, 'attention', error, now(), random()));
    report.events.push({ name: 'sync_failed', code: error.code, kind: op.kind });
    report.changed = true;
    return 'failed';
  }
  if (patchApplied(op.payload as BrewPatch, server)) {
    await onSuccess(deps, op, server, report);
    return 'sent';
  }
  const code = server.deleted_at && op.kind !== 'delete' ? 'brew_deleted_elsewhere' : 'brew_conflict';
  await db.transaction('rw', db.outbox, db.brews, async () => {
    await db.outbox.put({ ...op, status: 'conflict', lastError: { code } });
    await db.brews.put(localFromServer(server, 'conflict'));
  });
  report.events.push({ name: 'sync_failed', code, kind: op.kind });
  report.changed = true;
  return 'failed';
}

/** Pull server changes into the mirror. True when something changed; 'offline' on a network failure. */
async function pull(deps: SyncDeps, pending: ReadonlySet<string>): Promise<boolean | 'offline'> {
  const { db, transport, now } = deps;
  const meta = {
    cursor: (await getMeta<string>(db, META.cursor)) ?? null,
    lastPullAt: (await getMeta<number>(db, META.lastPullAt)) ?? null,
  };
  let cursor = meta.cursor;
  let changed = false;

  if (needsFullPull(meta, now())) {
    const res = await transport.pullRecent(LOCAL_BREW_LIMIT);
    if (!res.ok) return res.error.type === 'network' ? 'offline' : false;
    const plan = planPull(res.data, pending);
    await db.transaction('rw', db.brews, async () => {
      const local = await db.brews.toArray();
      const drop = droppedByFullPull(local, new Set(res.data.map((r) => r.id)));
      await db.brews.bulkDelete([...drop, ...plan.remove]);
      await db.brews.bulkPut(plan.put.map((r) => localFromServer(r as ServerBrewJoined)));
      changed = changed || drop.length > 0 || plan.put.length > 0 || plan.remove.length > 0;
    });
    cursor = advanceCursor(cursor, res.data);
  } else if (cursor) {
    const since = pullSince(cursor);
    let after: { updatedAt: string; id: string } | null = null;
    for (;;) {
      const res = await transport.pullChanges(since, after, PULL_PAGE_SIZE);
      if (!res.ok) return res.error.type === 'network' ? 'offline' : changed;
      const plan = planPull(res.data, pending);
      if (plan.put.length || plan.remove.length) {
        await db.transaction('rw', db.brews, async () => {
          // Only rows the server really changed: an overlap row already in the mirror is skipped.
          const puts: LocalBrew[] = [];
          for (const row of plan.put) {
            const known = await db.brews.get(row.id);
            if (known?.sync_state === 'synced' && known.updated_at === row.updated_at) continue;
            puts.push(localFromServer(row as ServerBrewJoined));
          }
          // A tombstone removes the brew, except my own delete whose server copy the mirror already
          // holds: that row stays (hidden everywhere) so Undo can restore it on the right base.
          const removes: string[] = [];
          const byId = new Map(res.data.map((r) => [r.id, r]));
          for (const id of plan.remove) {
            const known = await db.brews.get(id);
            if (!known) continue;
            if (known.deleted_at && known.updated_at === byId.get(id)?.updated_at) continue;
            removes.push(id);
          }
          await db.brews.bulkPut(puts);
          await db.brews.bulkDelete(removes);
          changed = changed || puts.length > 0 || removes.length > 0;
        });
      }
      cursor = advanceCursor(cursor, res.data);
      after = pageAfter(res.data);
      if (res.data.length < PULL_PAGE_SIZE) break;
    }
  }

  await db.transaction('rw', db.brews, db.meta, async () => {
    const extra = trimToLimit(await db.brews.toArray());
    if (extra.length) await db.brews.bulkDelete(extra);
    await setMeta(db, META.cursor, cursor);
    await setMeta(db, META.lastPullAt, now());
  });
  return changed;
}

/** Counts for the sync status. */
export function outboxCounts(ops: readonly OutboxOp[]): { waiting: number; attention: number; conflict: number } {
  const brews = (pred: (o: OutboxOp) => boolean) => new Set(ops.filter(pred).map((o) => o.brewId)).size;
  return {
    waiting: brews(isWaiting),
    attention: brews((o) => o.status === 'attention'),
    conflict: brews((o) => o.status === 'conflict'),
  };
}
