import type { LogBrewPayload } from '@/lib/brews/schema';
import type { StepData } from '@/lib/recipes/steps';
import type { Database } from '@/types/database';

/** A brew row as the server returns it. */
export type ServerBrew = Database['public']['Tables']['brews']['Row'];
type VersionRowDb = Database['public']['Tables']['recipe_versions']['Row'];

/** The recipe a local brew links to (null when it was deleted or isn't known). */
export type LocalBrewRecipe = { slug: string; name: string; method: string; deleted_at: string | null };

/** What brew screens need from the version a brew was made with. */
export type LocalVersion = { steps: StepData[] } & Pick<
  VersionRowDb,
  | 'id'
  | 'version_no'
  | 'change_note'
  | 'brew_water_g'
  | 'bypass_g'
  | 'temp_c'
  | 'grind_setting'
  | 'tds_min'
  | 'tds_max'
  | 'ey_min'
  | 'ey_max'
  | 'drawdown_min_s'
  | 'drawdown_max_s'
>;

/**
 * `synced`: matches the server. `pending`: a write is waiting. `conflict`: the server copy changed
 * on another device (the mirror shows the server copy, the op keeps mine). `attention`: the server
 * refused a write.
 */
export type SyncState = 'synced' | 'pending' | 'conflict' | 'attention';

/** One brew in the local mirror: the server columns plus what the brew screens join to it. */
export type LocalBrew = ServerBrew & {
  recipe: LocalBrewRecipe | null;
  version: LocalVersion | null;
  sync_state: SyncState;
  /** A quick change not synced yet: "v4 · waiting to sync". Null once the server has numbered it. */
  pending_version_no: number | null;
};

/** The columns `update_brew` accepts. `deleted_at`: any string deletes (server time), null restores. */
export const PATCH_KEYS = [
  'brewed_at',
  'drawdown_s',
  'beverage_g',
  'tds_pct',
  'sweetness',
  'acidity',
  'brightness',
  'body',
  'clarity',
  'balance',
  'aftertaste',
  'overall',
  'flavours',
  'tasted_temp',
  'notes',
  'next_change',
  'deleted_at',
] as const;
export type PatchKey = (typeof PATCH_KEYS)[number];
export type BrewPatch = Partial<Pick<ServerBrew, PatchKey>>;

export type OpKind = 'create' | 'update' | 'delete';
/** `done` ops are removed from the outbox, so it isn't a stored status. */
export type OpStatus = 'queued' | 'sending' | 'retry' | 'conflict' | 'attention';

export type OpError = { code: string; message?: string };

export type OutboxOp = {
  opId: string;
  brewId: string;
  kind: OpKind;
  /** `create`: the `log_brew` payload, unchanged. `update` / `delete`: the patch for `update_brew`. */
  payload: LogBrewPayload | BrewPatch;
  /**
   * The server `updated_at` my change was made on, exactly as the server sent it. Null on an
   * update queued while the brew's create was still unsent or in flight: it is taken from the
   * mirror when the op is sent.
   */
  baseUpdatedAt: string | null;
  status: OpStatus;
  /** Sends that may have reached the server. An op with attempts > 0 is never merged into. */
  attempts: number;
  nextAttemptAt: number;
  lastError: OpError | null;
  createdAt: number;
};

export type CreateOp = OutboxOp & { kind: 'create'; payload: LogBrewPayload };
export type PatchOp = OutboxOp & { kind: 'update' | 'delete'; payload: BrewPatch };

export function isCreate(op: OutboxOp): op is CreateOp {
  return op.kind === 'create';
}

/** An error from the transport, before it is classified. */
export type TransportError =
  | { type: 'network'; message: string }
  | { type: 'auth'; message: string }
  | { type: 'http'; status: number; code?: string; message: string };

export type TransportResult<T> = { ok: true; data: T } | { ok: false; error: TransportError };
