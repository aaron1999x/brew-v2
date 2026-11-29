import { describe, expect, it } from 'vitest';
import { classify, errorCode } from '@/lib/sync/classify';
import {
  afterFailure,
  backoffMs,
  BACKOFF_MAX_MS,
  createOp,
  markSending,
  queueDelete,
  queueUndoDelete,
  queueUpdate,
  readyOps,
  recoverInterrupted,
  requeue,
} from '@/lib/sync/outbox';
import type { LogBrewPayload } from '@/lib/brews/schema';
import type { OutboxOp } from '@/lib/sync/types';
import { payload } from './helpers';

const T = 1_000_000;
const base = (brewId: string, opId: string, now = T) => ({ brewId, opId, now });

describe('backoff', () => {
  it('doubles from 2 s and stops at 5 minutes', () => {
    expect([1, 2, 3, 4].map((a) => backoffMs(a, 0.5))).toEqual([2000, 4000, 8000, 16000]);
    expect(backoffMs(9, 0.5)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(30, 0.5)).toBe(BACKOFF_MAX_MS);
  });
  it('adds ±20 % jitter but never goes over the cap', () => {
    expect(backoffMs(1, 0)).toBe(1600);
    expect(backoffMs(1, 1)).toBe(2400);
    expect(backoffMs(12, 1)).toBe(BACKOFF_MAX_MS);
  });
});

describe('state machine', () => {
  const op = createOp(base('b1', 'o1'), payload('b1'));

  it('queued → sending counts an attempt', () => {
    expect(op.status).toBe('queued');
    const sending = markSending(op);
    expect(sending).toMatchObject({ status: 'sending', attempts: 1 });
  });

  it('retry waits for its backoff', () => {
    const next = afterFailure(markSending(op), 'retry', { code: 'network' }, T, 0.5);
    expect(next).toMatchObject({ status: 'retry', nextAttemptAt: T + 2000 });
    expect(readyOps([next], T + 1999)).toEqual([]);
    expect(readyOps([next], T + 2000)).toEqual([next]);
    const second = afterFailure(markSending(next), 'retry', { code: 'network' }, T, 0.5);
    expect(second.nextAttemptAt).toBe(T + 4000);
  });

  it('conflict and attention wait for the person', () => {
    const c = afterFailure(markSending(op), 'conflict', { code: 'brew_conflict' }, T, 0.5);
    const a = afterFailure(markSending(op), 'attention', { code: 'overall_required' }, T, 0.5);
    expect(c.status).toBe('conflict');
    expect(a.status).toBe('attention');
    expect(readyOps([c], T + 10 ** 9)).toEqual([]);
    expect(readyOps([a], T + 10 ** 9)).toEqual([]);
  });

  it('auth puts the op back in the queue, never in attention', () => {
    const next = afterFailure(markSending(op), 'auth', { code: 'sync_auth' }, T, 0.5);
    expect(next.status).toBe('queued');
    expect(next.attempts).toBe(1);
    expect(readyOps([next], T)).toEqual([next]);
  });

  it('an interrupted send is retried', () => {
    expect(recoverInterrupted(markSending(op), T).status).toBe('retry');
    expect(recoverInterrupted(op, T)).toBe(op);
  });

  it('runs one op per brew at a time, in order', () => {
    const first = createOp(base('b1', 'o1', T), payload('b1'));
    const sending = markSending(first);
    const update = queueUpdate([sending], base('b1', 'o2', T + 1), { notes: 'x' }, null).ops[1]!;
    expect(readyOps([sending, update], T + 5)).toEqual([]);
    expect(readyOps([first, update], T + 5)).toEqual([first]);
  });

  it('a brew that needs attention never blocks another brew', () => {
    const stuck = afterFailure(markSending(createOp(base('b1', 'o1'), payload('b1'))), 'attention', { code: 'x' }, T, 0.5);
    const other = createOp(base('b2', 'o2', T + 1), payload('b2'));
    expect(readyOps([stuck, other], T + 1)).toEqual([other]);
  });

  it('requeue clears the error and can take a new base', () => {
    const c = afterFailure(markSending(op), 'conflict', { code: 'brew_conflict' }, T, 0.5);
    expect(requeue(c, T + 5, 'server-time')).toMatchObject({ status: 'retry', lastError: null, baseUpdatedAt: 'server-time', nextAttemptAt: T + 5 });
  });
});

describe('coalescing', () => {
  it('an edit merges into a create that is still queued', () => {
    const create = createOp(base('b1', 'o1'), payload('b1', { notes: 'first' }));
    const { ops } = queueUpdate([create], base('b1', 'o2'), { notes: 'second', overall: 9 }, null);
    expect(ops).toHaveLength(1);
    const p = ops[0]!.payload as LogBrewPayload;
    expect(p.brew.notes).toBe('second');
    expect(p.brew.overall).toBe(9);
    expect(p.brew.id).toBe('b1');
  });

  it('an edit after the create was sent queues an update with no base yet', () => {
    const create = markSending(createOp(base('b1', 'o1'), payload('b1')));
    const { ops } = queueUpdate([create], base('b1', 'o2'), { notes: 'x' }, 'ignored');
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({ kind: 'update', baseUpdatedAt: null, payload: { notes: 'x' } });
  });

  it('an edit of a synced brew queues an update on its server time', () => {
    const { ops } = queueUpdate([], base('b1', 'o2'), { notes: 'x' }, '2030-01-01T00:00:00.001Z');
    expect(ops[0]).toMatchObject({ kind: 'update', baseUpdatedAt: '2030-01-01T00:00:00.001Z' });
  });

  it('two unsent edits become one update', () => {
    const first = queueUpdate([], base('b1', 'o1'), { notes: 'a' }, 'base').ops;
    const { ops } = queueUpdate(first, base('b1', 'o2'), { overall: 8 }, 'base');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.payload).toEqual({ notes: 'a', overall: 8 });
  });

  it('deleting a brew whose create is still queued sends nothing', () => {
    const create = createOp(base('b1', 'o1'), payload('b1'));
    const merged = queueUpdate([create], base('b1', 'o2'), { notes: 'x' }, null).ops;
    const result = queueDelete(merged, base('b1', 'o3'), null);
    expect(result.ops).toEqual([]);
    expect(result.dropLocal).toBe(true);
    expect(result.removed).toHaveLength(1);
  });

  it('Undo before the delete was sent removes it', () => {
    const del = queueDelete([], base('b1', 'o1'), 'base');
    expect(del.ops[0]).toMatchObject({ kind: 'delete', baseUpdatedAt: 'base' });
    const undo = queueUndoDelete(del.ops, base('b1', 'o2'), del.removed, 'base');
    expect(undo.ops).toEqual([]);
  });

  it('Undo of a coalesced delete puts the create back', () => {
    const create = createOp(base('b1', 'o1'), payload('b1'));
    const del = queueDelete([create], base('b1', 'o2'), null);
    const undo = queueUndoDelete(del.ops, base('b1', 'o3'), del.removed, null);
    expect(undo.ops).toEqual([create]);
  });

  it('Undo after the delete was sent queues a restore', () => {
    const sent: OutboxOp[] = []; // the delete op is gone: it reached the server
    const undo = queueUndoDelete(sent, base('b1', 'o2'), [], 'server-time');
    expect(undo.ops[0]).toMatchObject({ kind: 'update', payload: { deleted_at: null }, baseUpdatedAt: 'server-time' });
  });

  it('a delete in flight is never merged into', () => {
    const del = markSending(queueDelete([], base('b1', 'o1'), 'base').ops[0]!);
    const undo = queueUndoDelete([del], base('b1', 'o2'), [], 'base');
    expect(undo.ops).toHaveLength(2);
    expect(undo.ops[1]).toMatchObject({ kind: 'update', payload: { deleted_at: null }, baseUpdatedAt: null });
  });
});

describe('classify', () => {
  const http = (status: number, message = '', code?: string) => ({ type: 'http' as const, status, message, code });
  it('retries network errors, timeouts, 5xx and 429', () => {
    expect(classify({ type: 'network', message: 'x' }, 'create')).toBe('retry');
    for (const s of [500, 502, 503, 429, 408]) expect(classify(http(s), 'create')).toBe('retry');
  });
  it('a stale base on an update or delete is a conflict', () => {
    expect(classify(http(400, 'brew_conflict', 'P0001'), 'update')).toBe('conflict');
    expect(classify(http(400, 'brew_conflict', 'P0001'), 'delete')).toBe('conflict');
  });
  it("log_brew's brew_conflict (an id someone else owns) needs attention", () => {
    expect(classify(http(400, 'brew_conflict', 'P0001'), 'create')).toBe('attention');
  });
  it('an expired session pauses the queue', () => {
    expect(classify({ type: 'auth', message: 'x' }, 'create')).toBe('auth');
    expect(classify(http(401, 'JWT expired', 'PGRST301'), 'update')).toBe('auth');
    expect(classify(http(403, 'not_authenticated', '42501'), 'create')).toBe('auth');
  });
  it('validation, permission and other 4xx need attention', () => {
    expect(classify(http(400, 'overall_required', 'P0001'), 'create')).toBe('attention');
    expect(classify(http(400, 'new row violates check constraint "brews_flavours_valid"', '23514'), 'create')).toBe('attention');
    expect(classify(http(403, 'permission denied', '42501'), 'update')).toBe('attention');
    expect(classify(http(404, ''), 'update')).toBe('attention');
  });
  it('keeps a named error code when there is one', () => {
    expect(errorCode(http(400, 'overall_required', 'P0001'))).toBe('overall_required');
    expect(errorCode(http(400, 'x', '23514'))).toBe('23514');
    expect(errorCode({ type: 'network', message: '' })).toBe('network');
  });
});
