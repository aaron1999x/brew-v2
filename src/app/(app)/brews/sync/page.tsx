import type { Metadata } from 'next';
import { SyncScreen } from '@/components/brews/sync/SyncScreen';
import { PageShell } from '@/components/shell/PageShell';
import { TopBar } from '@/components/shell/TopBar';
import styles from '../../shell.module.css';

export const metadata: Metadata = { title: 'Sync', robots: { index: false, follow: false } };

/** `/brews/sync`: brews that haven't reached the server yet. Works offline (the brew path). */
export default function SyncPage() {
  return (
    <PageShell>
      <TopBar title="Sync" />
      <div className={styles.body}>
        <SyncScreen />
      </div>
    </PageShell>
  );
}
