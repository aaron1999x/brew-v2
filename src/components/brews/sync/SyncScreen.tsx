'use client';

import { CloudCheck } from 'lucide-react';
import { useState } from 'react';
import { useSync } from '@/components/providers/SyncProvider';
import { Button } from '@/components/ui/Button/Button';
import { EmptyState } from '@/components/ui/EmptyState/EmptyState';
import { toast } from '@/components/ui/Toast/toast';
import styles from './SyncScreen.module.css';

/**
 * `/brews/sync`: what hasn't reached the server yet. Stage 3 shows the counts and Sync now;
 * Stage 4 adds the lists (Waiting, Needs attention, Updated on another device) and their actions.
 */
export function SyncScreen() {
  const { status, requestSync } = useSync();
  const [syncing, setSyncing] = useState(false);
  const pending = status.waiting + status.attention + status.conflict;

  async function syncNow() {
    setSyncing(true);
    const report = await requestSync();
    setSyncing(false);
    if (report?.status === 'offline') toast.error("You're offline. Your brews will sync when you're back.");
  }

  if (pending === 0) {
    return <EmptyState icon={CloudCheck} title="Everything's synced." />;
  }
  return (
    <div className={styles.body}>
      <section aria-labelledby="sync-waiting" className={styles.card}>
        <h2 id="sync-waiting" className={styles.title}>
          Waiting
        </h2>
        <p className={styles.text}>
          {status.waiting === 1 ? '1 brew is waiting to sync.' : `${status.waiting} brews are waiting to sync.`}
        </p>
        <Button onPress={() => void syncNow()} isPending={syncing} pendingLabel="Syncing…">
          Sync now
        </Button>
      </section>
      {status.attention > 0 ? (
        <section aria-labelledby="sync-attention" className={styles.card}>
          <h2 id="sync-attention" className={styles.title}>
            Needs attention
          </h2>
          <p className={styles.text}>
            {status.attention === 1 ? '1 brew needs attention.' : `${status.attention} brews need attention.`}
          </p>
        </section>
      ) : null}
      {status.conflict > 0 ? (
        <section aria-labelledby="sync-conflict" className={styles.card}>
          <h2 id="sync-conflict" className={styles.title}>
            Updated on another device
          </h2>
          <p className={styles.text}>
            {status.conflict === 1 ? '1 brew was changed on another device.' : `${status.conflict} brews were changed on another device.`}
          </p>
        </section>
      ) : null}
    </div>
  );
}
