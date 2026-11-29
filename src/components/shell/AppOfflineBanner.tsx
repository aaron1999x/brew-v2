'use client';

import { useSync } from '@/components/providers/SyncProvider';
import { OfflineBanner, useOnlineStatus } from '@/components/ui/OfflineBanner/OfflineBanner';

/**
 * The app shell's offline banner: shown while the browser says it's offline, or after a sync
 * request failed on the network until one gets through (navigator.onLine isn't trusted on iOS).
 * Not on the full-screen timer, which works the same offline.
 */
export function AppOfflineBanner() {
  const online = useOnlineStatus();
  const { userId, status } = useSync();
  return <OfflineBanner isOffline={!online || (Boolean(userId) && !status.reachable)} />;
}
