import type { LogBrewPayload } from '@/lib/brews/schema';
import type { Outcome } from './classify';
import {
  isCreate,
  type BrewPatch,
  type CreateOp,
  type OpError,
  type OutboxOp,
  type PatchOp,
} from './types';

/**
 * The outbox as pure functions over a list of ops: what to queue (with coalescing), what to send
 * next, and how a result moves an op. The clock and randomness are passed in.
 *
 *   queued ──send──▶ sending ──ok──▶ done (removed)
 *                       ├──network / timeout / 5xx / 429──▶ retry (backoff) ──▶ sending
 *                       ├──stale base──▶ conflict   (waits for the person's choice)
 *                       ├──refused──▶ attention     (waits for Retry, Edit or Discard)
 *                       └──session expired──▶ queued (the whole queue pauses)
 *
 * Ops for one brew run in order, one at a time; a brew whose first op waits on the person doesn't
 * hold up any other brew.
 */

export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

/** 2 s, 4 s, 8 s … up to 5 min, ±20 % jitter (never above the cap). `attempt` starts at 1. */
export function backoffMs(attempt: number, random: number): number {
  const exact = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), BACKOFF_MAX_MS);
  return Math.min(Math.round(exact * (0.8 + 0.4 * random)), BACKOFF_MAX_MS);
}

type NewOpBase = { opId: string; brewId: string; now: number };

/** A new op, always ordered after the brew's earlier ops (two writes can share a millisecond). */
function fresh(base: NewOpBase, after?: OutboxOp): Omit<OutboxOp, 'kind' | 'payload' | 'baseUpdatedAt'> {
  return {
    opId: base.opId,
    brewId: base.brewId,
    status: 'queued',
    attempts: 0,
    nextAttemptAt: base.now,
    lastError: null,
    createdAt: after ? Math.max(base.now, after.createdAt + 1) : base.now,
  };
}

/** Not sent yet, so it can still change. Anything that might have reached the server can't. */
export function isUnsent(op: OutboxOp): boolean {
  return op.status === 'queued' && op.attempts === 0;
}

/**
 * Can still change: not sent yet, or refused by the server (a refused write committed nothing).
 * An op that is sending, or whose result is unknown, never changes.
 */
export function isMergeable(op: OutboxOp): boolean {
  return isUnsent(op) || op.status === 'attention';
}

/** A merge into a refused op sends it again straight away (the person just fixed it). */
function merged(op: OutboxOp, payload: OutboxOp['payload'], now: number): OutboxOp {
  return op.status === 'attention'
    ? { ...op, payload, status: 'retry', nextAttemptAt: now, lastError: null }
    : { ...op, payload };
}

export function opsFor(ops: readonly OutboxOp[], brewId: string): OutboxOp[] {
  return ops.filter((o) => o.brewId === brewId).sort(byCreated);
}

function byCreated(a: OutboxOp, b: OutboxOp): number {
  return a.createdAt - b.createdAt || (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0);
}

export function createOp(base: NewOpBase, payload: LogBrewPayload): CreateOp {
  return { ...fresh(base), kind: 'create', payload, baseUpdatedAt: null };
}

/** Patch columns as the `log_brew` payload names them (the same names, minus deleted_at). */
function mergeIntoCreate(payload: LogBrewPayload, patch: BrewPatch): LogBrewPayload {
  const rest: BrewPatch = { ...patch };
  delete rest.deleted_at;
  return { ...payload, brew: { ...payload.brew, ...(rest as Partial<LogBrewPayload['brew']>) } };
}

export type QueueResult = {
  /** The outbox after the change. */
  ops: OutboxOp[];
  /** Ops taken out by the change (kept so Undo can put them back). */
  removed: OutboxOp[];
  /** The brew never reached the server and is now gone: remove it from the mirror too. */
  dropLocal: boolean;
};

/**
 * An edit. Merged into an unsent or refused create (or update) of the same brew; otherwise a new
 * update op. `baseUpdatedAt` is the server time my copy was made on, or null when the server
 * hasn't confirmed the brew yet.
 */
export function queueUpdate(
  ops: readonly OutboxOp[],
  base: NewOpBase,
  patch: BrewPatch,
  baseUpdatedAt: string | null,
): QueueResult {
  const mine = opsFor(ops, base.brewId);
  const last = mine[mine.length - 1];
  if (last && isMergeable(last) && isCreate(last)) {
    const next = merged(last, mergeIntoCreate(last.payload, patch), base.now) as CreateOp;
    return { ops: ops.map((o) => (o.opId === last.opId ? next : o)), removed: [], dropLocal: false };
  }
  if (last && isMergeable(last) && last.kind === 'update') {
    const next = merged(last, { ...(last.payload as BrewPatch), ...patch }, base.now);
    return { ops: ops.map((o) => (o.opId === last.opId ? next : o)), removed: [], dropLocal: false };
  }
  const op: PatchOp = {
    ...fresh(base, last),
    kind: 'update',
    payload: patch,
    baseUpdatedAt: last ? null : baseUpdatedAt,
  };
  return { ops: [...ops, op], removed: [], dropLocal: false };
}

/**
 * A delete. If the brew's create hasn't been sent, the create and everything after it go and
 * nothing is sent. Otherwise a delete op (the server sets the time).
 */
export function queueDelete(
  ops: readonly OutboxOp[],
  base: NewOpBase,
  baseUpdatedAt: string | null,
): QueueResult {
  const mine = opsFor(ops, base.brewId);
  const first = mine[0];
  if (first && isCreate(first) && isMergeable(first)) {
    const ids = new Set(mine.map((o) => o.opId));
    return { ops: ops.filter((o) => !ids.has(o.opId)), removed: mine, dropLocal: true };
  }
  const op: PatchOp = {
    ...fresh(base, mine[mine.length - 1]),
    kind: 'delete',
    payload: { deleted_at: new Date(base.now).toISOString() },
    baseUpdatedAt: mine.length > 0 ? null : baseUpdatedAt,
  };
  return { ops: [...ops, op], removed: [], dropLocal: false };
}

/**
 * Undo of a delete. An unsent delete is simply removed; ops a delete took out of the outbox (an
 * unsent create) come back; otherwise the delete was sent and a restore (`deleted_at: null`) is queued.
 */
export function queueUndoDelete(
  ops: readonly OutboxOp[],
  base: NewOpBase,
  removedByDelete: readonly OutboxOp[],
  baseUpdatedAt: string | null,
): QueueResult {
  if (removedByDelete.length > 0) {
    return { ops: [...ops, ...removedByDelete], removed: [], dropLocal: false };
  }
  const mine = opsFor(ops, base.brewId);
  const pendingDelete = [...mine].reverse().find((o) => o.kind === 'delete' && isUnsent(o));
  if (pendingDelete) {
    return { ops: ops.filter((o) => o.opId !== pendingDelete.opId), removed: [pendingDelete], dropLocal: false };
  }
  const op: PatchOp = {
    ...fresh(base, mine[mine.length - 1]),
    kind: 'update',
    payload: { deleted_at: null },
    baseUpdatedAt: mine.length > 0 ? null : baseUpdatedAt,
  };
  return { ops: [...ops, op], removed: [], dropLocal: false };
}

/**
 * The ops to send now: per brew, its first op, if it is queued or its retry time has come. A brew
 * whose first op is sending, in conflict or needs attention sends nothing else.
 */
export function readyOps(ops: readonly OutboxOp[], now: number): OutboxOp[] {
  const heads = new Map<string, OutboxOp>();
  for (const op of [...ops].sort(byCreated)) if (!heads.has(op.brewId)) heads.set(op.brewId, op);
  return [...heads.values()].filter(
    (op) => (op.status === 'queued' || op.status === 'retry') && op.nextAttemptAt <= now,
  );
}

/** Still to send at some point (not waiting on the person). */
export function isWaiting(op: OutboxOp): boolean {
  return op.status === 'queued' || op.status === 'retry' || op.status === 'sending';
}

/** The soonest time a waiting op is due, or null. */
export function nextDueAt(ops: readonly OutboxOp[]): number | null {
  const due = ops.filter((o) => o.status === 'queued' || o.status === 'retry').map((o) => o.nextAttemptAt);
  return due.length ? Math.min(...due) : null;
}

export function markSending(op: OutboxOp): OutboxOp {
  return { ...op, status: 'sending', attempts: op.attempts + 1 };
}

/**
 * After a send that failed. `auth` puts the op back as it was before the send (but still counted
 * as possibly sent), so the queue resumes where it stopped.
 */
export function afterFailure(
  op: OutboxOp,
  outcome: Outcome,
  error: OpError,
  now: number,
  random: number,
): OutboxOp {
  switch (outcome) {
    case 'retry':
      return { ...op, status: 'retry', nextAttemptAt: now + backoffMs(op.attempts, random), lastError: error };
    case 'conflict':
      return { ...op, status: 'conflict', lastError: error };
    case 'attention':
      return { ...op, status: 'attention', lastError: error };
    case 'auth':
      return { ...op, status: 'queued', nextAttemptAt: now, lastError: error };
  }
}

/** A send that was interrupted (the app closed while sending): its result is unknown, so retry it. */
export function recoverInterrupted(op: OutboxOp, now: number): OutboxOp {
  return op.status === 'sending' ? { ...op, status: 'retry', nextAttemptAt: now } : op;
}

/** Retry from Needs attention, or "Use mine" after a conflict (with the server's new base). */
export function requeue(op: OutboxOp, now: number, baseUpdatedAt?: string | null): OutboxOp {
  return {
    ...op,
    status: 'retry',
    nextAttemptAt: now,
    lastError: null,
    ...(baseUpdatedAt !== undefined ? { baseUpdatedAt } : {}),
  };
}
