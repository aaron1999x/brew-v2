'use client';

import { CircleAlert, CloudCheck, CloudUpload, LogIn, RefreshCw, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useSync } from '@/components/providers/SyncProvider';
import { Icon } from '@/components/ui/Icon/Icon';
import { VisuallyHidden } from '@/components/ui/VisuallyHidden/VisuallyHidden';
import { cx } from '@/lib/cx';
import { indicatorFor, type IndicatorState } from '@/lib/sync/status';
import styles from './SyncIndicator.module.css';

const ICONS: Record<IndicatorState, LucideIcon> = {
  synced: CloudCheck,
  syncing: RefreshCw,
  waiting: CloudUpload,
  attention: CircleAlert,
  auth: LogIn,
};

/**
 * The sync status in the top bar (phones) and the left rail (desktop): icon and words, a link to
 * `/brews/sync`. "Synced" is quiet. Changes are announced politely, except "Syncing…", so the
 * 30-second retries aren't read out each time.
 */
export function SyncIndicator({ placement }: Readonly<{ placement: 'bar' | 'rail' }>) {
  const { userId, status } = useSync();
  if (!userId) return null;
  const { state, label } = indicatorFor(status);
  const settled = indicatorFor({ ...status, running: false }).label;
  return (
    <>
      <Link
        href="/brews/sync"
        className={cx(styles.indicator, styles[placement], styles[state])}
        aria-label={`Sync status: ${label}`}
        data-primary-control=""
      >
        <Icon icon={ICONS[state]} size="md" />
        <span className={styles.label}>{label}</span>
      </Link>
      {placement === 'bar' ? (
        <VisuallyHidden>
          <span role="status">{settled}</span>
        </VisuallyHidden>
      ) : null}
    </>
  );
}
