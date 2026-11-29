import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { LogBrewPayload } from '@/lib/brews/schema';
import { createClient } from '@/lib/supabase/client';
import type {
  BrewPatch,
  LocalBrewRecipe,
  LocalVersion,
  ServerBrew,
  TransportError,
  TransportResult,
} from './types';

/**
 * The only module that talks to Supabase for sync. Every call returns a result instead of
 * throwing, with errors already shaped for `classify`. Each request gives up after 15 seconds.
 */

export const REQUEST_TIMEOUT_MS = 15_000;

/** A server brew with what the brew screens join to it. */
export type ServerBrewJoined = ServerBrew & { recipe: LocalBrewRecipe | null; version: LocalVersion | null };

export const BREW_SELECT =
  '*, recipe:recipes(slug, name, method, deleted_at), version:recipe_versions(id, version_no, change_note, brew_water_g, bypass_g, temp_c, grind_setting, tds_min, tds_max, ey_min, ey_max, drawdown_min_s, drawdown_max_s, steps)';

export type Transport = {
  /** Checks (and if needed refreshes) the stored session before a sync. */
  ensureSession(): Promise<'ok' | 'network' | 'auth'>;
  logBrew(payload: LogBrewPayload): Promise<TransportResult<ServerBrew>>;
  updateBrew(id: string, patch: BrewPatch, baseUpdatedAt: string): Promise<TransportResult<ServerBrew>>;
  /** One brew (deleted ones too), or null when it isn't there or isn't mine. */
  getBrew(id: string): Promise<TransportResult<ServerBrewJoined | null>>;
  /** My brews changed at or after `since`, oldest first, after the keyset `after`. Deleted ones included. */
  pullChanges(
    since: string,
    after: { updatedAt: string; id: string } | null,
    limit: number,
  ): Promise<TransportResult<ServerBrewJoined[]>>;
  /** My latest brews (not deleted), newest first. */
  pullRecent(limit: number): Promise<TransportResult<ServerBrewJoined[]>>;
};

type PgError = { code?: string; message?: string } | null;

function toError(error: PgError, status: number): TransportError {
  if (status === 0 || !error) {
    return { type: 'network', message: error?.message ?? 'network' };
  }
  return { type: 'http', status, code: error.code || undefined, message: error.message ?? '' };
}

async function run<T>(
  request: (signal: AbortSignal) => PromiseLike<{ data: unknown; error: PgError; status: number }>,
): Promise<TransportResult<T>> {
  try {
    const { data, error, status } = await request(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    if (error) return { ok: false, error: toError(error, status) };
    return { ok: true, data: data as T };
  } catch (e) {
    return { ok: false, error: { type: 'network', message: e instanceof Error ? e.message : 'network' } };
  }
}

const quote = (value: string) => `"${value.replaceAll('"', '\\"')}"`;

export const supabaseTransport: Transport = {
  async ensureSession() {
    try {
      const { data, error } = await createClient().auth.getSession();
      if (error) return isAuthRetryableFetchError(error) ? 'network' : 'auth';
      return data.session ? 'ok' : 'auth';
    } catch {
      return 'network';
    }
  },

  logBrew(payload) {
    return run<ServerBrew>((signal) =>
      createClient()
        .rpc('log_brew', {
          p_brew: payload.brew as never,
          p_new_version: (payload.newVersion ?? undefined) as never,
        })
        .abortSignal(signal),
    );
  },

  updateBrew(id, patch, baseUpdatedAt) {
    return run<ServerBrew>((signal) =>
      createClient()
        .rpc('update_brew', { p_id: id, p_patch: patch as never, p_base_updated_at: baseUpdatedAt })
        .abortSignal(signal),
    );
  },

  getBrew(id) {
    return run<ServerBrewJoined | null>((signal) =>
      createClient().from('brews').select(BREW_SELECT).eq('id', id).abortSignal(signal).maybeSingle(),
    );
  },

  pullChanges(since, after, limit) {
    return run<ServerBrewJoined[]>((signal) => {
      let query = createClient().from('brews').select(BREW_SELECT).gte('updated_at', since);
      if (after) {
        query = query.or(
          `updated_at.gt.${quote(after.updatedAt)},and(updated_at.eq.${quote(after.updatedAt)},id.gt.${after.id})`,
        );
      }
      return query
        .order('updated_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(limit)
        .abortSignal(signal);
    });
  },

  pullRecent(limit) {
    return run<ServerBrewJoined[]>((signal) =>
      createClient()
        .from('brews')
        .select(BREW_SELECT)
        .is('deleted_at', null)
        .order('brewed_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(limit)
        .abortSignal(signal),
    );
  },
};
