import type { CSSProperties, ReactNode } from 'react';
import { cx } from '@/lib/cx';
import styles from './StatTile.module.css';

type Props = Readonly<{
  label: string;
  value: ReactNode;
  /** A muted line under the value. It may wrap; the label and value never do. */
  sub?: ReactNode;
  /** `lg` for the numbers read first (about twice the size of `md`). */
  size?: 'md' | 'lg';
  /** Where a measured value stands against its target (styling hook; the words are in `sub`). */
  status?: string;
}>;

/**
 * One stat: a label, a value and an optional muted line, in a quiet tile. Render it inside a `<dl>`.
 * The brew log's Results tiles and the recipe's key numbers (and the version compare) are all this
 * component, so they always look the same.
 */
export function StatTile({ label, value, sub, size = 'md', status }: Props) {
  // A large value is as big as the tile allows (up to a cap), given how many characters it has.
  const chars = typeof value === 'string' || typeof value === 'number' ? String(value).length : 1;
  return (
    <div className={cx(styles.tile, size === 'lg' && styles.lg)} data-status={status}>
      <dt className={styles.label}>{label}</dt>
      <dd className={styles.value} style={{ '--chars': Math.max(chars, 1) } as CSSProperties}>
        {value}
      </dd>
      {sub ? <dd className={styles.sub}>{sub}</dd> : null}
    </div>
  );
}
