'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSync } from '@/components/providers/SyncProvider';
import { reportUnexpected } from '@/lib/errors/report';
import { queryKeys, type BrewFilters } from '@/lib/query/keys';
import { createClient } from '@/lib/supabase/client';
import { getMeta, type LocalDb } from '@/lib/sync/db';
import { META } from '@/lib/sync/engine';
import { localFromServer } from '@/lib/sync/local';
import { LOCAL_BREW_LIMIT } from '@/lib/sync/pull';
import { BREW_SELECT, type ServerBrewJoined } from '@/lib/sync/transport';
import type { BrewPatch, LocalBrew, LocalVersion } from '@/lib/sync/types';
import { deleteBrew, editBrew, saveLog, undoDelete, type DeleteUndo } from '@/lib/sync/writes';
import type { CompareBrew } from './compare';
import { PRESET_FLAVOURS, normalizeFlavours, type BrewLogForm, type BrewSession, type LogBrewPayload } from './schema';
import { getSessionStore } from './sessionStore';

/**
 * Brews are local-first (M5): every brew screen reads the person's local database through
 * TanStack Query (the `queryFn` reads Dexie; sync invalidates), and every write goes to the
 * database and the outbox, then asks for a sync. Nothing here needs a connection, except reading
 * brews older than the latest 200, which come from the server on demand.
 */

/** A brew as the screens see it (the server columns, its sync state, and what it joins to). */
export type BrewRow = LocalBrew;

/** A brew with the recipe and version it was made from, when they are still there. */
export type BrewDetailData = {
  brew: BrewRow;
  /** Null when the recipe was deleted (the page then reads from the brew's snapshots). */
  recipe: { slug: string; name: string; method: string } | null;
  /** Null when the version is gone. */
  version: LocalVersion | null;
};

function toDetail(brew: LocalBrew): BrewDetailData {
  const alive = brew.recipe && !brew.recipe.deleted_at;
  return {
    brew,
    recipe: alive ? { slug: brew.recipe!.slug, name: brew.recipe!.name, method: brew.recipe!.method } : null,
    version: alive ? brew.version : null,
  };
}

/**
 * On a phone that has never pulled (a new device, or after Discard asked for a full re-pull), wait
 * for one sync before reading, so lists don't flash "no brews". Offline this returns at once.
 */
async function firstPullDone(db: LocalDb, requestSync: () => Promise<unknown>): Promise<void> {
  if ((await getMeta<number | null>(db, META.lastPullAt)) == null) await requestSync().catch(() => undefined);
}

/** True when the browser says it is offline (a "yes" can still fail; the fetch then throws). */
const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** A brew from the server (one older than the local 200), or null. */
async function fetchServerBrew(id: string): Promise<LocalBrew | null> {
  const { data, error } = await createClient()
    .from('brews')
    .select(BREW_SELECT)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) throw error;
  return data ? localFromServer(data as unknown as ServerBrewJoined) : null;
}

/** A brew by id, or null when it doesn't exist, was deleted, or isn't mine (the same answer for all). */
export async function readBrew(db: LocalDb, id: string): Promise<BrewDetailData | null> {
  const local = await db.brews.get(id);
  if (local) return local.deleted_at ? null : toDetail(local);
  if (offline()) return null;
  const server = await fetchServerBrew(id);
  return server ? toDetail(server) : null;
}

const REFRESH_JOINS_MS = 60_000;
const joinsCheckedAt = new Map<string, number>();

/**
 * The recipe and version a synced brew links to can change without the brew changing (the recipe
 * deleted, a version gone), so the pull doesn't see it. Online, the detail re-reads them in the
 * background, at most once a minute per brew. True when the mirror changed.
 */
async function refreshJoins(db: LocalDb, id: string): Promise<boolean> {
  const last = joinsCheckedAt.get(id) ?? 0;
  if (offline() || Date.now() - last < REFRESH_JOINS_MS) return false;
  joinsCheckedAt.set(id, Date.now());
  const local = await db.brews.get(id);
  if (!local || local.sync_state !== 'synced') return false;
  const server = await fetchServerBrew(id).catch(() => null);
  if (!server || server.updated_at !== local.updated_at) return false;
  const same =
    JSON.stringify([server.recipe, server.version]) === JSON.stringify([local.recipe, local.version]);
  if (same) return false;
  await db.brews.put({ ...local, recipe: server.recipe, version: server.version });
  return true;
}

export function useBrew(id: string) {
  const { db, requestSync } = useSync();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.brew(id),
    enabled: Boolean(db),
    networkMode: 'always',
    queryFn: async () => {
      await firstPullDone(db!, requestSync);
      void refreshJoins(db!, id).then((changed) => {
        if (changed) void queryClient.invalidateQueries({ queryKey: queryKeys.brew(id) });
      });
      return readBrew(db!, id);
    },
  });
}

/** After a write on the phone: the brew screens read the database again. */
function useInvalidateLocal() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['brews'] }),
      queryClient.invalidateQueries({ queryKey: ['brew'] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.flavourTags() }),
    ]);
}

/** How long a save waits for the server before saying "Saved on this phone". */
export const SAVE_SYNC_WAIT_MS = 1_500;

export type SavedBrew = { brew: LocalBrew; synced: boolean };

/**
 * Saving a log: one local transaction (session removed, brew pending, create queued), then a sync.
 * If the server confirms within about 1.5 s the result says so ("Brew saved as v4"); otherwise
 * the brew is on the phone and syncs later. Saving never needs a connection.
 */
export function useLogBrew() {
  const { db, userId, requestSync } = useSync();
  const invalidate = useInvalidateLocal();
  return useMutation({
    networkMode: 'always',
    mutationFn: async ({ session, payload }: { session: BrewSession; payload: LogBrewPayload }): Promise<SavedBrew> => {
      if (!db || !userId) throw new Error('not_authenticated');
      const store = getSessionStore(userId);
      await store.flushed();
      const local = await saveLog(db, session, payload, { now: Date.now() });
      store.forget(session.id);
      void invalidate();
      const synced = await Promise.race([
        requestSync().then(async () => (await db.brews.get(local.id))?.sync_state === 'synced'),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SAVE_SYNC_WAIT_MS)),
      ]);
      return { brew: (await db.brews.get(local.id)) ?? local, synced };
    },
    onError: (error) => reportUnexpected(error),
  });
}

const orNull = (text: string): string | null => (text.trim() === '' ? null : text);

/** The columns an edit may change, as `update_brew` takes them. */
export function brewPatchFromForm(form: BrewLogForm): BrewPatch {
  return {
    brewed_at: new Date(form.brewedAt).toISOString(),
    drawdown_s: form.drawdownS,
    beverage_g: form.beverageG,
    tds_pct: form.tdsPct,
    sweetness: form.sweetness,
    acidity: form.acidity,
    brightness: form.brightness,
    body: form.body,
    clarity: form.clarity,
    balance: form.balance,
    aftertaste: form.aftertaste,
    ...(form.overall != null ? { overall: form.overall } : {}),
    flavours: normalizeFlavours(form.flavours),
    tasted_temp: form.tastedTemp,
    notes: orNull(form.notes),
    next_change: orNull(form.nextChange),
  };
}

/** An edit, saved on the phone and queued (merged into anything of this brew not sent yet). */
export function useUpdateBrew() {
  const { db, requestSync } = useSync();
  const invalidate = useInvalidateLocal();
  return useMutation({
    networkMode: 'always',
    mutationFn: async (input: { id: string; form: BrewLogForm }): Promise<LocalBrew> => {
      if (!db) throw new Error('not_authenticated');
      const next = await editBrew(db, input.id, brewPatchFromForm(input.form), { now: Date.now() });
      if (!next) throw new Error('brew_not_found');
      void invalidate();
      void requestSync();
      return next;
    },
    onError: (error) => reportUnexpected(error),
  });
}

/** What the last delete of each brew needs for its Undo. */
const undos = new Map<string, DeleteUndo>();

/** Soft delete on the phone (the version stays locked) and its Undo. */
export function useDeleteBrew() {
  const { db, requestSync } = useSync();
  const invalidate = useInvalidateLocal();
  const remove = useMutation({
    networkMode: 'always',
    mutationFn: async (id: string) => {
      if (!db) throw new Error('not_authenticated');
      const undo = await deleteBrew(db, id, { now: Date.now() });
      if (!undo) throw new Error('brew_not_found');
      undos.set(id, undo);
    },
    onError: (error) => reportUnexpected(error),
    onSuccess: () => {
      void invalidate();
      void requestSync();
    },
  });
  const restore = useMutation({
    networkMode: 'always',
    mutationFn: async (id: string) => {
      const undo = undos.get(id);
      if (!db || !undo) throw new Error('brew_not_found');
      await undoDelete(db, undo, { now: Date.now() });
      undos.delete(id);
    },
    onError: (error) => reportUnexpected(error),
    onSuccess: () => {
      void invalidate();
      void requestSync();
    },
  });
  return { remove, restore };
}

const RECENT_BREWS = 50;
const RECENT_TAGS = 8;

/** The custom flavour tags (not presets) of my latest brews, newest first, without repeats. */
export function recentCustomTags(rows: readonly { flavours: string[] }[]): string[] {
  const presets = new Set(PRESET_FLAVOURS.map((p) => p.toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    for (const tag of row.flavours) {
      const key = tag.trim().toLowerCase();
      if (!key || presets.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(tag.trim());
      if (out.length >= RECENT_TAGS) return out;
    }
  }
  return out;
}

/** My brews on the phone that aren't deleted, newest first. */
async function liveBrews(db: LocalDb, requestSync: () => Promise<unknown>): Promise<LocalBrew[]> {
  await firstPullDone(db, requestSync);
  const all = await db.brews.orderBy('brewed_at').reverse().toArray();
  return all
    .filter((b) => !b.deleted_at)
    .sort((a, b) => (a.brewed_at === b.brewed_at ? (a.id < b.id ? 1 : -1) : a.brewed_at < b.brewed_at ? 1 : -1));
}

/** My recent custom flavour tags, worked out on the device from my last 50 brews. */
export function useRecentFlavourTags() {
  const { db, requestSync } = useSync();
  return useQuery({
    queryKey: queryKeys.flavourTags(),
    enabled: Boolean(db),
    networkMode: 'always',
    queryFn: async (): Promise<string[]> => recentCustomTags((await liveBrews(db!, requestSync)).slice(0, RECENT_BREWS)),
  });
}

// ---- lists --------------------------------------------------------------------------------------

/** What a row in a list of brews shows: when, which recipe, the overall score first, its sync state. */
export type BrewListRow = Pick<
  LocalBrew,
  | 'id'
  | 'recipe_id'
  | 'recipe_version_id'
  | 'recipe_name_snapshot'
  | 'version_no_snapshot'
  | 'brewed_at'
  | 'overall'
  | 'ey_pct'
  | 'flavours'
  | 'author_handle_snapshot'
  | 'sync_state'
  | 'pending_version_no'
> & { recipe: { slug: string; deleted_at: string | null } | null };

export const BREWS_PAGE_SIZE = 30;

type PageParam = { local: number } | { before: { brewedAt: string; id: string } };
type Page = { rows: BrewListRow[]; next: PageParam | undefined };

function matches(b: Pick<LocalBrew, 'recipe_id' | 'recipe_version_id'>, filters: BrewFilters): boolean {
  if (filters.recipeId && b.recipe_id !== filters.recipeId) return false;
  if (filters.versionId && b.recipe_version_id !== filters.versionId) return false;
  return true;
}

/** Older brews than the phone keeps, from the server (keyset on brewed_at, id). */
async function serverPage(before: { brewedAt: string; id: string }, filters: BrewFilters): Promise<Page> {
  let query = createClient()
    .from('brews')
    .select(BREW_SELECT)
    .is('deleted_at', null)
    .or(`brewed_at.lt."${before.brewedAt}",and(brewed_at.eq."${before.brewedAt}",id.lt.${before.id})`)
    .order('brewed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(BREWS_PAGE_SIZE);
  if (filters.recipeId) query = query.eq('recipe_id', filters.recipeId);
  if (filters.versionId) query = query.eq('recipe_version_id', filters.versionId);
  const { data, error } = await query;
  if (error) throw error;
  const rows = (data as unknown as ServerBrewJoined[]).map((r) => localFromServer(r));
  const last = rows[rows.length - 1];
  return {
    rows,
    next: rows.length === BREWS_PAGE_SIZE && last ? { before: { brewedAt: last.brewed_at, id: last.id } } : undefined,
  };
}

/**
 * My brews, newest first, 30 at a time ("Load more"). Optionally only one recipe's, or one
 * version's. Deleted brews never show. Pages come from the phone; past the phone's latest 200,
 * further pages come from the server when online.
 */
export function useMyBrews(filters: BrewFilters = {}) {
  const { db, requestSync } = useSync();
  return useInfiniteQuery({
    queryKey: queryKeys.brews.mine(filters),
    enabled: Boolean(db),
    networkMode: 'always',
    initialPageParam: { local: 0 } as PageParam,
    queryFn: async ({ pageParam }): Promise<Page> => {
      if ('before' in pageParam) return serverPage(pageParam.before, filters);
      const all = (await liveBrews(db!, requestSync)).filter((b) => matches(b, filters));
      const rows = all.slice(pageParam.local, pageParam.local + BREWS_PAGE_SIZE);
      const end = pageParam.local + rows.length;
      if (end < all.length) return { rows, next: { local: end } };
      // The phone's copy ends here. If it is full, older brews may be on the server.
      const last = rows[rows.length - 1] ?? all[all.length - 1];
      const full = (await db!.brews.count()) >= LOCAL_BREW_LIMIT;
      return { rows, next: full && last && !offline() ? { before: { brewedAt: last.brewed_at, id: last.id } } : undefined };
    },
    getNextPageParam: (last) => last.next,
    select: (data) => ({ ...data, pages: data.pages.map((p) => p.rows) }),
  });
}

/** My latest few brews (Home's "Recent brews" and "Continue"). */
export function useRecentBrews(limit = 5) {
  const { db, requestSync } = useSync();
  return useQuery({
    queryKey: queryKeys.brews.recent(limit),
    enabled: Boolean(db),
    networkMode: 'always',
    queryFn: async (): Promise<BrewListRow[]> => (await liveBrews(db!, requestSync)).slice(0, limit),
  });
}

/** Two or three brews for the compare page, in the order of the ids; ones that are missing are left out. */
export function useCompareBrews(ids: readonly string[]) {
  const { db, requestSync } = useSync();
  return useQuery({
    queryKey: queryKeys.brews.compare(ids),
    enabled: Boolean(db) && ids.length >= 2,
    networkMode: 'always',
    queryFn: async (): Promise<CompareBrew[]> => {
      await firstPullDone(db!, requestSync);
      const found = await Promise.all(ids.map((id) => readBrew(db!, id).catch(() => null)));
      return found
        .filter((d): d is BrewDetailData => Boolean(d))
        .map((d) => ({
          ...d.brew,
          version: d.brew.version
            ? {
                brew_water_g: d.brew.version.brew_water_g,
                temp_c: d.brew.version.temp_c,
                grind_setting: d.brew.version.grind_setting,
              }
            : null,
        })) as unknown as CompareBrew[];
    },
  });
}
