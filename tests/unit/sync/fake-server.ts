import type { LogBrewPayload } from '@/lib/brews/schema';
import type { ServerBrewJoined, Transport } from '@/lib/sync/transport';
import type { BrewPatch, ServerBrew, TransportError, TransportResult } from '@/lib/sync/types';

/**
 * An in-memory stand-in for the brews table, `log_brew` and `update_brew`, with fault injection:
 * fail the next call before it reaches the server, or let it commit and lose the response.
 * Server time comes from its own clock (deliberately different from the phone's).
 */
type Fault =
  | { kind: 'before'; error: TransportError }
  | { kind: 'lose-response' };

export class FakeServer {
  rows = new Map<string, ServerBrewJoined>();
  versions: { id: string; version_no: number; change_note: string }[] = [];
  calls: { fn: string; args: unknown }[] = [];
  private faults: Fault[] = [];
  private tick = 0;
  /** The server's clock: starts a year away from the phone's, moves a millisecond per write. */
  serverTime = Date.parse('2030-01-01T00:00:00.000Z');
  session: 'ok' | 'network' | 'auth' = 'ok';

  /** The next call (of any kind) gets this fault; queue several for several calls. */
  fail(error: TransportError): this {
    this.faults.push({ kind: 'before', error });
    return this;
  }
  loseResponse(): this {
    this.faults.push({ kind: 'lose-response' });
    return this;
  }
  offline(): this {
    return this.fail({ type: 'network', message: 'Failed to fetch' });
  }

  private now(): string {
    this.tick += 1;
    return new Date(this.serverTime + this.tick).toISOString();
  }

  private take(): Fault | undefined {
    return this.faults.shift();
  }

  private respond<T>(commit: () => TransportResult<T>): TransportResult<T> {
    const fault = this.take();
    if (fault?.kind === 'before') return { ok: false, error: fault.error };
    const result = commit();
    if (fault?.kind === 'lose-response') return { ok: false, error: { type: 'network', message: 'lost' } };
    return result;
  }

  /** Another device edits a brew directly. */
  editElsewhere(id: string, patch: Partial<ServerBrew>): ServerBrewJoined {
    const row = this.rows.get(id)!;
    const next = { ...row, ...patch, updated_at: this.now() };
    this.rows.set(id, next);
    return next;
  }

  readonly transport: Transport = {
    ensureSession: async () => this.session,

    logBrew: async (payload: LogBrewPayload) => {
      this.calls.push({ fn: 'log_brew', args: payload });
      return this.respond<ServerBrew>(() => {
        const existing = this.rows.get(payload.brew.id);
        if (existing) return { ok: true, data: strip(existing) };
        if (payload.brew.overall == null) {
          return { ok: false, error: { type: 'http', status: 400, code: 'P0001', message: 'overall_required' } };
        }
        let versionNo = 1;
        let versionId = payload.brew.recipe_version_id;
        if (payload.newVersion) {
          versionNo = this.versions.length + 2;
          versionId = `v-${versionNo}`;
          this.versions.push({ id: versionId, version_no: versionNo, change_note: payload.newVersion.change_note });
        }
        const at = this.now();
        const row: ServerBrewJoined = {
          ...payload.brew,
          recipe_version_id: versionId,
          user_id: 'u1',
          recipe_id: 'r1',
          recipe_name_snapshot: 'Recipe',
          author_handle_snapshot: 'me',
          version_no_snapshot: versionNo,
          dose_g_snapshot: 15,
          is_others_recipe: false,
          ey_pct: null,
          deleted_at: null,
          created_at: at,
          updated_at: at,
          recipe: { slug: 'recipe', name: 'Recipe', method: 'pour_over', deleted_at: null },
          version: payload.newVersion
            ? ({ id: versionId, version_no: versionNo, change_note: payload.newVersion.change_note } as never)
            : null,
        };
        this.rows.set(row.id, row);
        return { ok: true, data: strip(row) };
      });
    },

    updateBrew: async (id: string, patch: BrewPatch, base: string) => {
      this.calls.push({ fn: 'update_brew', args: { id, patch, base } });
      return this.respond<ServerBrew>(() => {
        const row = this.rows.get(id);
        if (!row) return { ok: false, error: { type: 'http', status: 400, code: 'P0001', message: 'brew_not_found' } };
        if (row.updated_at !== base) {
          return { ok: false, error: { type: 'http', status: 400, code: 'P0001', message: 'brew_conflict' } };
        }
        const { deleted_at, ...rest } = patch;
        const next: ServerBrewJoined = { ...row, ...rest, updated_at: this.now() };
        if ('deleted_at' in patch) next.deleted_at = deleted_at == null ? null : (row.deleted_at ?? next.updated_at);
        this.rows.set(id, next);
        return { ok: true, data: strip(next) };
      });
    },

    getBrew: async (id: string) => {
      this.calls.push({ fn: 'get', args: id });
      return this.respond(() => ({ ok: true, data: this.rows.get(id) ?? null }));
    },

    pullChanges: async (since, after, limit) => {
      this.calls.push({ fn: 'pullChanges', args: { since, after, limit } });
      return this.respond(() => {
        const rows = [...this.rows.values()]
          .filter((r) => r.updated_at >= since)
          .filter((r) => !after || r.updated_at > after.updatedAt || (r.updated_at === after.updatedAt && r.id > after.id))
          .sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id < b.id ? -1 : 1))
          .slice(0, limit);
        return { ok: true, data: rows };
      });
    },

    pullRecent: async (limit) => {
      this.calls.push({ fn: 'pullRecent', args: limit });
      return this.respond(() => ({
        ok: true,
        data: [...this.rows.values()]
          .filter((r) => !r.deleted_at)
          .sort((a, b) => (a.brewed_at < b.brewed_at ? 1 : -1))
          .slice(0, limit),
      }));
    },
  };

  count(fn: string): number {
    return this.calls.filter((c) => c.fn === fn).length;
  }
}

function strip(row: ServerBrewJoined): ServerBrew {
  const rest: Partial<ServerBrewJoined> = { ...row };
  delete rest.recipe;
  delete rest.version;
  return rest as ServerBrew;
}
