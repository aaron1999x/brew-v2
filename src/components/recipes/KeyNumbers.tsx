'use client';

import { StatTile } from '@/components/ui/StatTile/StatTile';
import { keyStats, type KeyStatsVersion } from '@/lib/recipes/key-stats';
import { useUnits } from '@/lib/settings/useSettings';
import styles from './KeyNumbers.module.css';

/**
 * A version's key numbers: one grid of the same tiles the brew log's Results use. The numbers read
 * while brewing come first and large; the supporting ones follow, smaller, in the same four columns
 * so the columns line up. One component wherever key numbers appear (the recipe page, the compare).
 */
export function KeyNumbers({
  version,
  grinderName,
  label = 'Key numbers',
}: Readonly<{ version: KeyStatsVersion; grinderName?: string; label?: string }>) {
  const { weight, temp, duration, units } = useUnits();
  const { primary, secondary } = keyStats(version, grinderName, {
    weight,
    temp,
    duration,
    tempUnit: units.temp_unit,
  });
  return (
    <div className={styles.wrap} role="group" aria-label={label} data-testid="key-numbers">
      <dl className={styles.grid}>
        {primary.map((s) => (
          <StatTile key={s.label} label={s.label} value={s.value} sub={s.sub} size="lg" />
        ))}
        {secondary.map((s) => (
          <StatTile key={s.label} label={s.label} value={s.value} sub={s.sub} />
        ))}
      </dl>
    </div>
  );
}
