'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { showPendingFlash } from '@/components/ui/Toast/flash';

/**
 * Shows a toast the previous page left with `flashToast` (sessionStorage), on every page change
 * and on a full page load (offline, the page after a save is a full load from the cache).
 */
export function SessionFlashToast() {
  const pathname = usePathname();
  useEffect(() => {
    showPendingFlash();
  }, [pathname]);
  return null;
}
