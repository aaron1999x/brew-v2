import type { Page } from '@playwright/test';
import { expect } from './test-users';

/** The service worker controls the page (production builds only). */
export async function swControlled(page: Page) {
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), { timeout: 20_000 })
    .toBe(true);
}

/** Every brew-path page is in the page cache (the warm-up stamps localStorage when all are stored). */
export async function brewPathWarmed(page: Page) {
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('brew-path-warm:v1') !== null), { timeout: 30_000 })
    .toBe(true);
}

/** Ready to go offline: controlled by the worker and the brew path cached. */
export async function readyForOffline(page: Page) {
  await swControlled(page);
  await brewPathWarmed(page);
}
