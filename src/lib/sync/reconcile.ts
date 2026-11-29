import { PATCH_KEYS, type BrewPatch, type LocalBrew, type PatchKey, type ServerBrew } from './types';

/**
 * Comparing a server row with what the person has on the phone. Used after a create (the server
 * may return a brew saved by an earlier send whose response was lost, so its fields are the first
 * payload's) and after a conflict on an update (a replay of an update that already applied).
 */

const EDITABLE: readonly Exclude<PatchKey, 'deleted_at'>[] = PATCH_KEYS.filter(
  (k): k is Exclude<PatchKey, 'deleted_at'> => k !== 'deleted_at',
);

function same(key: PatchKey, a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (key === 'brewed_at' || key === 'deleted_at') {
    return new Date(String(a)).getTime() === new Date(String(b)).getTime();
  }
  if (key === 'flavours') {
    const x = a as string[];
    const y = b as string[];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return a === b;
}

/** The editable fields where the phone's copy differs from the server row (empty when they match). */
export function diffFromServer(server: ServerBrew, local: Pick<LocalBrew, PatchKey>): BrewPatch {
  const patch: Record<string, unknown> = {};
  for (const key of EDITABLE) {
    if (!same(key, server[key], local[key])) patch[key] = local[key];
  }
  return patch as BrewPatch;
}

/**
 * Whether the server row already holds everything a patch asks for. For `deleted_at` only
 * deleted vs not deleted matters (the server picks the time).
 */
export function patchApplied(patch: BrewPatch, server: ServerBrew): boolean {
  return (Object.keys(patch) as PatchKey[]).every((key) => {
    if (key === 'deleted_at') return (patch.deleted_at == null) === (server.deleted_at == null);
    return same(key, server[key], patch[key]);
  });
}

/** The phone's copy with a patch applied (a delete shows the phone's time until the server's arrives). */
export function applyPatch<T extends Pick<LocalBrew, PatchKey>>(brew: T, patch: BrewPatch): T {
  return { ...brew, ...patch };
}
