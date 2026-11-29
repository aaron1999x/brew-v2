/**
 * What the sync status indicator says. Every state has an icon and words (never colour alone).
 * Pure, so the wording is unit-tested.
 */
export type IndicatorState = 'synced' | 'syncing' | 'waiting' | 'attention' | 'auth';

export type IndicatorInput = {
  waiting: number;
  attention: number;
  conflict: number;
  paused: 'auth' | null;
  running: boolean;
};

export function indicatorFor(s: IndicatorInput): { state: IndicatorState; label: string } {
  if (s.paused === 'auth') return { state: 'auth', label: 'Sign in to sync' };
  const needs = s.attention + s.conflict;
  if (needs > 0) return { state: 'attention', label: `${needs} needs attention` };
  if (s.running && s.waiting > 0) return { state: 'syncing', label: 'Syncing…' };
  if (s.waiting > 0) return { state: 'waiting', label: `${s.waiting} waiting to sync` };
  return { state: 'synced', label: 'Synced' };
}
