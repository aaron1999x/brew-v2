import { createSession, toSessionVersion } from '@/lib/brews/sessions';
import type { BrewSession, LogBrewPayload } from '@/lib/brews/schema';
import { closeLocalDb, getLocalDb, type LocalDb } from '@/lib/sync/db';
import type { SyncDeps } from '@/lib/sync/engine';
import { V60_STEPS } from '../brews/fixtures';
import { FakeServer } from './fake-server';

export const USER = '11111111-1111-4111-8111-111111111111';
let n = 0;
export const uuid = () => {
  n += 1;
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
};

export function session(id = uuid(), overrides: Partial<Parameters<typeof createSession>[0]> = {}): BrewSession {
  return createSession(
    {
      userId: USER,
      recipeId: 'r1',
      versionId: 'v1',
      versionNo: 1,
      latestVersionNo: 1,
      handle: 'me',
      slug: 'recipe',
      recipeName: 'Recipe',
      method: 'pour_over',
      entry: 'timer',
      version: toSessionVersion(
        {
          dose_g: 15,
          brew_water_g: 250,
          bypass_g: 0,
          retention_ratio: null,
          temp_c: 93,
          grind_setting: '18',
          drawdown_min_s: null,
          drawdown_max_s: null,
          tds_min: null,
          tds_max: null,
          ey_min: null,
          ey_max: null,
          steps: V60_STEPS,
        },
        null,
      ),
      ...overrides,
    },
    1000,
    id,
  );
}

export function payload(id: string, extra: Partial<LogBrewPayload['brew']> = {}, quickChange = false): LogBrewPayload {
  return {
    brew: {
      id,
      recipe_version_id: 'v1',
      brewed_at: '2026-11-30T08:00:00.000Z',
      source: 'timer',
      drawdown_s: 180,
      beverage_g: null,
      tds_pct: null,
      sweetness: 5,
      acidity: 5,
      brightness: 5,
      body: 5,
      clarity: 5,
      balance: 5,
      aftertaste: 5,
      overall: 7.5,
      flavours: [],
      tasted_temp: null,
      tasted_after_min: null,
      notes: null,
      next_change: null,
      client_updated_at: '2026-11-30T08:05:00.000Z',
      ...extra,
    },
    newVersion: quickChange
      ? { grind_setting: '17', temp_c: 93, dose_g: 15, brew_water_g: 250, steps: V60_STEPS, change_note: 'Brewed with changes: grind 18 → 17' }
      : null,
  };
}

/** A fresh database, a fake server and a phone clock (in 2026; the server's is in 2030). */
export function setup() {
  const userId = `${USER}-${uuid()}`;
  const db: LocalDb = getLocalDb(userId);
  const server = new FakeServer();
  const clock = { t: Date.parse('2026-11-30T09:00:00.000Z') };
  const deps: SyncDeps = { db, transport: server.transport, now: () => clock.t, random: () => 0.5 };
  return {
    userId,
    db,
    server,
    clock,
    deps,
    close: () => closeLocalDb(userId),
  };
}
