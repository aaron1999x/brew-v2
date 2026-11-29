import { liveQuery, type Subscription } from 'dexie';
import { getLocalDb, migrateSessions, type LocalDb } from '@/lib/sync/db';
import type { BrewSession } from './schema';

/**
 * Brew sessions for one person, held in memory and written through to Dexie. The timer and the
 * log form read and change sessions synchronously (every timer event saves), so the screens use
 * this copy; writes go to the database in order straight after. Other tabs' changes arrive through
 * Dexie's live queries. On first load, M4's localStorage sessions are moved in.
 */
export class SessionStore {
  private map = new Map<string, BrewSession>();
  private list: BrewSession[] = [];
  private listeners = new Set<() => void>();
  /** Ids removed here: a late write (a draft flushed after a save) must never bring one back. */
  private removed = new Set<string>();
  private pending = 0;
  private writes: Promise<unknown> = Promise.resolve();
  private live: Subscription | null = null;
  ready = false;

  constructor(
    private readonly db: LocalDb,
    private readonly userId: string,
  ) {}

  async load(storage: Storage | null): Promise<void> {
    try {
      await migrateSessions(this.db, this.userId, storage);
    } catch {
      /* the key stays; the move is tried again next time */
    }
    this.replace(await this.db.sessions.toArray());
    this.ready = true;
    this.emit();
    this.live = liveQuery(() => this.db.sessions.toArray()).subscribe({
      next: (rows) => {
        // While this tab's own writes are on their way, its memory is newer than the database.
        if (this.pending > 0) return;
        this.replace(rows);
        this.emit();
      },
    });
  }

  stop(): void {
    this.live?.unsubscribe();
  }

  private replace(rows: BrewSession[]): void {
    this.map = new Map(
      rows.filter((s) => s.userId === this.userId && !this.removed.has(s.id)).map((s) => [s.id, s]),
    );
    this.list = [...this.map.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  private emit(): void {
    this.list = [...this.map.values()].sort((a, b) => b.createdAt - a.createdAt);
    for (const l of this.listeners) l();
  }

  private write(task: () => Promise<unknown>): void {
    this.pending += 1;
    this.writes = this.writes
      .then(task)
      .catch(() => undefined)
      .finally(() => {
        this.pending -= 1;
      });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The sessions, newest first (the same array until something changes). */
  snapshot = (): BrewSession[] => this.list;

  get(id: string): BrewSession | null {
    return this.map.get(id) ?? null;
  }

  put(session: BrewSession): boolean {
    if (this.removed.has(session.id)) return false;
    this.map.set(session.id, session);
    this.emit();
    this.write(() => this.db.sessions.put(session));
    return true;
  }

  update(id: string, change: (s: BrewSession) => BrewSession): BrewSession | null {
    const current = this.map.get(id);
    if (!current) return null;
    const next = { ...change(current), updatedAt: Date.now() };
    this.put(next);
    return next;
  }

  remove(id: string): void {
    this.removed.add(id);
    this.map.delete(id);
    this.emit();
    this.write(() => this.db.sessions.delete(id));
  }

  /** The session is already gone from the database (a saved log removed it in its transaction). */
  forget(id: string): void {
    this.removed.add(id);
    if (this.map.delete(id)) this.emit();
  }

  /** Waits for the writes queued so far (before a log is saved from this session). */
  flushed(): Promise<unknown> {
    return this.writes;
  }
}

const stores = new Map<string, SessionStore>();

export function getSessionStore(userId: string): SessionStore {
  let store = stores.get(userId);
  if (!store) {
    store = new SessionStore(getLocalDb(userId), userId);
    stores.set(userId, store);
    let storage: Storage | null = null;
    try {
      storage = globalThis.localStorage ?? null;
    } catch {
      storage = null;
    }
    void store.load(storage);
  }
  return store;
}

/** Drops the in-memory store (sign-out). */
export function forgetSessionStore(userId: string): void {
  stores.get(userId)?.stop();
  stores.delete(userId);
}
