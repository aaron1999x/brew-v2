import type { ServerBrew } from './types';

/**
 * Bringing server changes into the mirror. The cursor is the highest `updated_at` seen, in the
 * server's time: the phone's clock never sets it. Each pull starts 5 minutes before the cursor (a
 * transaction that committed late can carry an older `updated_at`); upserts make the overlap harmless.
 * The first pull, or one after more than 25 days (tombstones are purged after 30), re-reads the
 * latest brews in full and drops synced rows the server no longer has.
 */

export const LOCAL_BREW_LIMIT = 200;
export const PULL_PAGE_SIZE = 100;
export const PULL_OVERLAP_MS = 5 * 60_000;
export const FULL_PULL_AFTER_MS = 25 * 24 * 60 * 60_000;

export type PullMeta = {
  /** Highest server `updated_at` seen (the server's own string). */
  cursor: string | null;
  /** When the last pull finished, on the phone's clock. Only used to decide on a full re-pull. */
  lastPullAt: number | null;
};

export function needsFullPull(meta: PullMeta, now: number): boolean {
  return !meta.cursor || meta.lastPullAt == null || now - meta.lastPullAt > FULL_PULL_AFTER_MS;
}

/** Where an incremental pull starts: 5 minutes before the cursor. */
export function pullSince(cursor: string): string {
  return new Date(new Date(cursor).getTime() - PULL_OVERLAP_MS).toISOString();
}

const time = (s: string) => new Date(s).getTime();

/** The new cursor: the highest `updated_at` among the rows (never lower than the old one). */
export function advanceCursor(cursor: string | null, rows: readonly Pick<ServerBrew, 'updated_at'>[]): string | null {
  let best = cursor;
  for (const row of rows) if (!best || time(row.updated_at) > time(best)) best = row.updated_at;
  return best;
}

/** The keyset after a page ordered by (updated_at, id). */
export function pageAfter(rows: readonly Pick<ServerBrew, 'updated_at' | 'id'>[]): { updatedAt: string; id: string } | null {
  const last = rows[rows.length - 1];
  return last ? { updatedAt: last.updated_at, id: last.id } : null;
}

export type PullPlan = {
  /** Server rows to store as synced. */
  put: ServerBrew[];
  /** Local brews to remove (deleted on the server, or gone after a full re-pull). */
  remove: string[];
};

/**
 * What a page of server rows does to the mirror. Brews with a pending op on this phone are left
 * alone: the op will send my change (or meet a conflict), and nothing is dropped behind my back.
 */
export function planPull(rows: readonly ServerBrew[], pendingBrewIds: ReadonlySet<string>): PullPlan {
  const put: ServerBrew[] = [];
  const remove: string[] = [];
  const latest = new Map<string, ServerBrew>();
  for (const row of rows) {
    const seen = latest.get(row.id);
    if (!seen || time(row.updated_at) >= time(seen.updated_at)) latest.set(row.id, row);
  }
  for (const row of latest.values()) {
    if (pendingBrewIds.has(row.id)) continue;
    if (row.deleted_at) remove.push(row.id);
    else put.push(row);
  }
  return { put, remove };
}

/**
 * After a full re-pull: the synced local brews the server didn't return are gone (purged, or
 * outside the latest 200). Pending ones stay.
 */
export function droppedByFullPull(
  local: readonly { id: string; sync_state: string }[],
  serverIds: ReadonlySet<string>,
): string[] {
  return local.filter((b) => b.sync_state === 'synced' && !serverIds.has(b.id)).map((b) => b.id);
}

/** Synced brews beyond the newest 200 (by brewed_at) are trimmed; pending ones are always kept. */
export function trimToLimit(
  local: readonly { id: string; brewed_at: string; sync_state: string }[],
  limit = LOCAL_BREW_LIMIT,
): string[] {
  const sorted = [...local].sort((a, b) => time(b.brewed_at) - time(a.brewed_at) || (a.id < b.id ? 1 : -1));
  return sorted.slice(limit).filter((b) => b.sync_state === 'synced').map((b) => b.id);
}
