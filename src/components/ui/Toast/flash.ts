'use client';

import { toast } from './toast';

/**
 * A toast that survives the page change after an action. Offline, the next page is a full page
 * load from the service worker's cache (the in-memory toast would be lost), so the message waits
 * in sessionStorage and `FlashToast` shows it on the next page, whichever way it loads.
 */

export const FLASH_KEY = 'flash-toast:v1';
const MAX_AGE_MS = 10_000;

type Flash = { kind: 'success'; message: string; at: number };

export function flashToast(kind: Flash['kind'], message: string): void {
  try {
    window.sessionStorage.setItem(FLASH_KEY, JSON.stringify({ kind, message, at: Date.now() }));
  } catch {
    // No storage: show it now (it may not survive a full page load).
    toast.success(message);
  }
}

/** Shows (once) a flash left by the previous page. */
export function showPendingFlash(now: number = Date.now()): void {
  let flash: Flash | null = null;
  try {
    const raw = window.sessionStorage.getItem(FLASH_KEY);
    window.sessionStorage.removeItem(FLASH_KEY);
    flash = raw ? (JSON.parse(raw) as Flash) : null;
  } catch {
    flash = null;
  }
  if (flash && now - flash.at < MAX_AGE_MS && typeof flash.message === 'string') {
    toast.success(flash.message);
  }
}
