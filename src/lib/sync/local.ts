import type { BrewSession, LogBrewPayload } from '@/lib/brews/schema';
import { nextVersionNo } from '@/lib/brews/sessions';
import type { ServerBrewJoined } from './transport';
import type { LocalBrew, LocalVersion, ServerBrew, SyncState } from './types';

/** EY the way the database trigger works it out, so a brew reads the same before it syncs. */
export function localEy(tdsPct: number | null, beverageG: number | null, doseG: number): number | null {
  if (tdsPct == null || beverageG == null || !(doseG > 0)) return null;
  return Math.round(((tdsPct * beverageG) / doseG) * 10) / 10;
}

/** A server row (with its joins) as a mirror row. */
export function localFromServer(row: ServerBrewJoined, state: SyncState = 'synced'): LocalBrew {
  const v = row.version;
  return {
    ...row,
    recipe: row.recipe ?? null,
    // Steps arrive as JSON; a version row always holds an array (checked by the database).
    version: v ? { ...v, steps: Array.isArray(v.steps) ? v.steps : [] } : null,
    sync_state: state,
    pending_version_no: null,
  };
}

/**
 * A plain server row (`log_brew` and `update_brew` return no joins) on top of what the mirror
 * already knows about its recipe and version.
 */
export function mergeServerRow(row: ServerBrew, known: LocalBrew | undefined, state: SyncState): LocalBrew {
  return {
    ...row,
    recipe: known?.recipe ?? null,
    version: known?.pending_version_no != null ? null : (known?.version ?? null),
    sync_state: state,
    pending_version_no: null,
  };
}

/**
 * The brew a saved log puts in the mirror before the server has it: the payload's fields, the
 * session's snapshots, and server-only columns filled the way the server would. A quick change
 * shows its expected number ("v4 · waiting to sync") until the server numbers it.
 */
export function localFromLog(session: BrewSession, payload: LogBrewPayload, now: number): LocalBrew {
  const v = session.version;
  const change = payload.newVersion;
  const doseG = change?.dose_g ?? v.dose_g;
  const at = new Date(now).toISOString();
  // With a quick change, the version it will become (its id and number are the server's to give).
  const version: LocalVersion = {
    id: session.versionId,
    version_no: change ? nextVersionNo(session) : session.versionNo,
    change_note: change?.change_note ?? null,
    brew_water_g: change?.brew_water_g ?? v.brew_water_g,
    bypass_g: v.bypass_g,
    temp_c: change ? change.temp_c : v.temp_c,
    grind_setting: change ? change.grind_setting : v.grind_setting,
    tds_min: v.tds_min,
    tds_max: v.tds_max,
    ey_min: v.ey_min,
    ey_max: v.ey_max,
    drawdown_min_s: v.drawdown_min_s,
    drawdown_max_s: v.drawdown_max_s,
    steps: change?.steps ?? v.steps,
  };
  const b = payload.brew;
  return {
    id: b.id,
    user_id: session.userId,
    recipe_id: session.recipeId,
    recipe_version_id: session.versionId,
    recipe_name_snapshot: session.recipeName,
    author_handle_snapshot: session.handle,
    version_no_snapshot: change ? nextVersionNo(session) : session.versionNo,
    dose_g_snapshot: doseG,
    is_others_recipe: false,
    brewed_at: b.brewed_at,
    source: b.source,
    drawdown_s: b.drawdown_s,
    beverage_g: b.beverage_g,
    tds_pct: b.tds_pct,
    ey_pct: localEy(b.tds_pct, b.beverage_g, doseG),
    sweetness: b.sweetness,
    acidity: b.acidity,
    brightness: b.brightness,
    body: b.body,
    clarity: b.clarity,
    balance: b.balance,
    aftertaste: b.aftertaste,
    overall: b.overall,
    flavours: b.flavours,
    tasted_temp: b.tasted_temp,
    tasted_after_min: b.tasted_after_min,
    notes: b.notes,
    next_change: b.next_change,
    client_updated_at: b.client_updated_at,
    deleted_at: null,
    created_at: at,
    updated_at: at,
    recipe: { slug: session.slug, name: session.recipeName, method: session.method, deleted_at: null },
    version,
    sync_state: 'pending',
    pending_version_no: change ? nextVersionNo(session) : null,
  };
}
