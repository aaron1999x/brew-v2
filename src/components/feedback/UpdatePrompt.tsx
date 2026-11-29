'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { toast } from '@/components/ui/Toast/toast';
import { isBusy, isBusyPath, subscribeBusy } from '@/lib/offline/busy';

/**
 * A new service worker waits (it never takes over on its own). When one is waiting, this shows
 * "A new version is ready" with Reload, but never during a timer or with unsaved changes: the
 * toast waits, and goes away again if the person starts something. Updating never touches the
 * phone's brews (Dexie); only the cached app files change.
 */
export function UpdatePrompt() {
  const pathname = usePathname() ?? '';
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const busyFlag = useSyncExternalStore(subscribeBusy, isBusy, () => false);
  const busy = busyFlag || isBusyPath(pathname);
  const shown = useRef<string | number | null>(null);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    let cancelled = false;
    void navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg || cancelled) return;
      const offer = (worker: ServiceWorker | null) => {
        if (worker && navigator.serviceWorker.controller && !cancelled) setWaiting(worker);
      };
      offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const next = reg.installing;
        next?.addEventListener('statechange', () => {
          if (next.state === 'installed') offer(next);
        });
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!waiting) return;
    if (busy) {
      if (shown.current !== null) toast.dismiss(shown.current);
      shown.current = null;
      return;
    }
    if (shown.current !== null) return;
    shown.current = toast.update('A new version is ready', () => {
      navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
      waiting.postMessage({ type: 'SKIP_WAITING' });
    });
  }, [waiting, busy]);

  return null;
}
