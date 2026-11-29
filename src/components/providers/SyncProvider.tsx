'use client';

import { IsRestoringProvider, useQueryClient } from '@tanstack/react-query';
import { persistQueryClient } from '@tanstack/react-query-persist-client';
import { liveQuery } from 'dexie';
import { del, get, set } from 'idb-keyval';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSession } from '@/lib/auth/useSession';
import { logAppEvent } from '@/lib/brews/events';
import { getSessionStore } from '@/lib/brews/sessionStore';
import { queryKeys } from '@/lib/query/keys';
import { getLocalDb, type LocalDb } from '@/lib/sync/db';
import { META, outboxCounts, syncOnce, type SyncReport } from '@/lib/sync/engine';
import { nextDueAt } from '@/lib/sync/outbox';
import {
  createKeyValuePersister,
  persistBuster,
  PERSIST_MAX_AGE_MS,
  shouldPersistQuery,
} from '@/lib/sync/persist';
import { supabaseTransport } from '@/lib/sync/transport';
import { prefetchOwnRecipes, PREFETCH_EVERY_MS } from '@/lib/offline/prefetch';
import { warmBrewPath } from '@/lib/offline/warm';

/** How often to try again while something is waiting to sync. */
export const SYNC_INTERVAL_MS = 30_000;

export type SyncStatus = {
  /** Brews with a write still to send. */
  waiting: number;
  attention: number;
  conflict: number;
  /** The session expired: "Sign in to sync". */
  paused: 'auth' | null;
  /** False after a request failed on the network, until one succeeds (navigator.onLine isn't trusted on iOS). */
  reachable: boolean;
  running: boolean;
};

export type SyncApi = {
  userId: string | null;
  db: LocalDb | null;
  status: SyncStatus;
  /** Runs a sync now (or joins the one running, and runs again after it). */
  requestSync: () => Promise<SyncReport | null>;
};

const INITIAL: SyncStatus = { waiting: 0, attention: 0, conflict: 0, paused: null, reachable: true, running: false };

const SyncContext = createContext<SyncApi>({
  userId: null,
  db: null,
  status: INITIAL,
  requestSync: async () => null,
});

export function useSync(): SyncApi {
  return useContext(SyncContext);
}

const idbStore = {
  get: <T,>(key: string) => get<T>(key),
  set: (key: string, value: unknown) => set(key, value),
  del: (key: string) => del(key),
};

/** One sync at a time across tabs where the browser has Web Locks; within the tab, see `run`. */
async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return fn();
  return locks.request(name, { ifAvailable: true }, async (lock) => (lock ? fn() : null));
}

/**
 * Local data and sync for the signed-in person: opens their database, moves M4's sessions in,
 * keeps the query cache in IndexedDB, and runs sync when the app starts, comes back online, is
 * shown or focused, when a write is queued, and every 30 s while anything is waiting.
 */
export function SyncProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { user } = useSession();
  const userId = user?.id ?? null;
  const db = useMemo(() => (userId ? getLocalDb(userId) : null), [userId]);
  const [status, setStatus] = useState<SyncStatus>(INITIAL);
  const running = useRef<Promise<SyncReport | null> | null>(null);
  const again = useRef(false);

  // Sessions: open the store (which moves M4's localStorage sessions in once).
  useEffect(() => {
    if (userId) getSessionStore(userId);
  }, [userId]);

  // The query cache, kept per person in IndexedDB. Queries wait for it to be read back (offline,
  // the restored copy is all there is).
  const [restoredFor, setRestoredFor] = useState<string | null>(null);
  const restoring = Boolean(userId) && restoredFor !== userId;
  useEffect(() => {
    if (!userId) return;
    const [unsubscribe, restored] = persistQueryClient({
      queryClient,
      persister: createKeyValuePersister(idbStore, userId),
      maxAge: PERSIST_MAX_AGE_MS,
      buster: persistBuster,
      dehydrateOptions: { shouldDehydrateQuery: (query) => shouldPersistQuery(query, userId) },
    });
    void restored.catch(() => undefined).finally(() => setRestoredFor(userId));
    return unsubscribe;
  }, [queryClient, userId]);

  // Every own recipe and its versions, so any synced recipe can be brewed offline.
  const lastPrefetch = useRef(0);
  const prefetch = useCallback(() => {
    if (!userId || Date.now() - lastPrefetch.current < PREFETCH_EVERY_MS) return;
    lastPrefetch.current = Date.now();
    prefetchOwnRecipes(queryClient, userId).catch(() => {
      lastPrefetch.current = 0;
    });
  }, [queryClient, userId]);

  // The brew-path pages, cached so they open offline (service worker builds only).
  useEffect(() => {
    if (!userId || typeof caches === 'undefined' || !navigator.serviceWorker) return;
    let cancelled = false;
    // Only where a worker is registered (production builds); `ready` never settles in development.
    void navigator.serviceWorker.ready.then(() => {
      if (cancelled) return;
      let storage: Storage | null = null;
      try {
        storage = window.localStorage;
      } catch {
        storage = null;
      }
      void warmBrewPath(userId, persistBuster, { caches, fetch: window.fetch.bind(window), storage, origin: location.origin });
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const handle = useCallback(
    (report: SyncReport) => {
      setStatus((s) => ({ ...s, reachable: report.status !== 'offline', paused: report.status === 'auth' ? 'auth' : s.paused }));
      for (const e of report.events) logAppEvent('sync_failed', { code: e.code, kind: e.kind });
      if (report.status === 'ok') prefetch();
      if (!report.changed) return;
      void queryClient.invalidateQueries({ queryKey: ['brews'] });
      void queryClient.invalidateQueries({ queryKey: ['brew'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.flavourTags() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.brewStats() });
      if (report.versionCreated) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.recipePages() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.recipes.all() });
      }
    },
    [queryClient, prefetch],
  );

  const requestSync = useCallback(async (): Promise<SyncReport | null> => {
    if (!db || !userId) return null;
    if (running.current) {
      again.current = true;
      return running.current;
    }
    const go = async () => {
      setStatus((s) => ({ ...s, running: true }));
      let report: SyncReport | null = null;
      try {
        do {
          again.current = false;
          report = await withLock(`brew-sync:${userId}`, () =>
            syncOnce({ db, transport: supabaseTransport, now: Date.now, random: Math.random }),
          );
          if (report) handle(report);
        } while (again.current && report?.status === 'ok');
      } catch {
        report = null;
      } finally {
        setStatus((s) => ({ ...s, running: false }));
      }
      return report;
    };
    running.current = go().finally(() => {
      running.current = null;
    });
    return running.current;
  }, [db, userId, handle]);

  // Counts and the paused flag follow the database (this tab and others).
  const [dueAt, setDueAt] = useState<number | null>(null);
  useEffect(() => {
    if (!db) return;
    const outbox = liveQuery(() => db.outbox.toArray()).subscribe({
      next: (ops) => {
        setStatus((s) => ({ ...s, ...outboxCounts(ops) }));
        setDueAt(nextDueAt(ops));
      },
    });
    const meta = liveQuery(() => db.meta.get(META.paused)).subscribe({
      next: (row) => setStatus((s) => ({ ...s, paused: row?.value === 'auth' ? 'auth' : null })),
    });
    return () => {
      outbox.unsubscribe();
      meta.unsubscribe();
      setStatus(INITIAL);
    };
  }, [db]);

  // Triggers: start, online, shown, focused.
  useEffect(() => {
    if (!db) return;
    void requestSync();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void requestSync();
    };
    const onEvent = () => void requestSync();
    window.addEventListener('online', onEvent);
    window.addEventListener('focus', onEvent);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onEvent);
      window.removeEventListener('focus', onEvent);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [db, requestSync]);

  // While anything waits: every 30 s, or sooner when a retry falls due.
  useEffect(() => {
    if (!db || status.waiting === 0 || status.paused) return;
    const delay = dueAt == null ? SYNC_INTERVAL_MS : Math.min(Math.max(dueAt - Date.now(), 1_000), SYNC_INTERVAL_MS);
    const timer = window.setTimeout(() => void requestSync(), delay);
    return () => window.clearTimeout(timer);
  }, [db, status.waiting, status.paused, status.running, dueAt, requestSync]);

  const value = useMemo<SyncApi>(() => ({ userId, db, status, requestSync }), [userId, db, status, requestSync]);
  return (
    <SyncContext.Provider value={value}>
      <IsRestoringProvider value={restoring}>{children}</IsRestoringProvider>
    </SyncContext.Provider>
  );
}
