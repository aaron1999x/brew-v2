import { localTable } from './helpers/local-db';
import { readyForOffline } from './helpers/offline';
import { createRecipe, seedBrew } from './helpers/recipes';
import { expect, signIn, test, waitForApp } from './helpers/test-users';
import type { Page } from '@playwright/test';

// M5: the brew path opens offline from a cold start, through the service worker's cached pages.
// Needs a production build (`npm run build`, then the Playwright web server runs `next start`).

test('cold start offline: a brew never opened on this phone opens from the cached page', async ({
  page,
  users,
  context,
}) => {
  test.slow();
  const user = await signIn(page, users, 'sw-shell');
  const recipe = await createRecipe(users, user, 'Shell V60');
  const { id } = await seedBrew(users, user.id, recipe.v1Id);

  await page.goto('/home');
  await waitForApp(page);
  await readyForOffline(page);
  await expect.poll(async () => (await localTable(page, user.id, 'brews')).length, { timeout: 20_000 }).toBe(1);

  // Airplane mode, then a new tab straight onto the brew (never opened while online).
  await context.setOffline(true);
  const cold = await context.newPage();
  await cold.goto(`/brews/${id}`);
  await expect(cold.getByRole('heading', { level: 1, name: 'Shell V60' })).toBeVisible();
  expect(new URL(cold.url()).pathname).toBe(`/brews/${id}`);

  // Home, from the cached page too.
  await cold.goto('/home');
  await expect(cold.getByRole('heading', { name: 'Recent brews' })).toBeVisible();

  // A client navigation offline (a link) falls back to a full load of the cached page.
  await cold.getByRole('link', { name: /Shell V60/ }).first().click();
  await cold.waitForURL(`**/brews/${id}`);
  await expect(cold.getByRole('heading', { level: 1, name: 'Shell V60' })).toBeVisible();
  await context.setOffline(false);
});

/** Whether the persisted query cache (idb-keyval) holds this text for the person. */
function persistedHas(page: Page, userId: string, text: string) {
  return page.evaluate(
    async ({ key, text }) =>
      new Promise<boolean>((resolve) => {
        const req = indexedDB.open('keyval-store');
        req.onerror = () => resolve(false);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('keyval')) {
            db.close();
            resolve(false);
            return;
          }
          const get = db.transaction('keyval', 'readonly').objectStore('keyval').get(key);
          get.onsuccess = () => {
            db.close();
            resolve(JSON.stringify(get.result ?? null).includes(text));
          };
          get.onerror = () => resolve(false);
        };
      }),
    { key: `rq-cache-v1-${userId}`, text },
  );
}

test('cold start offline: a recipe never opened is brewed, logged and saved, then syncs once', async ({
  page,
  users,
  context,
}) => {
  test.slow();
  const user = await signIn(page, users, 'sw-brew');
  await createRecipe(users, user, 'Never Opened');
  const serverCount = async () =>
    (await users.admin.from('brews').select('id', { count: 'exact', head: true }).eq('user_id', user.id)).count;

  await page.goto('/home');
  await waitForApp(page);
  await readyForOffline(page);
  // Every own recipe with its versions, and the picker's list, are in the persisted cache.
  await expect
    .poll(
      async () =>
        (await persistedHas(page, user.id, '["recipes","mine",{}]')) &&
        (await persistedHas(page, user.id, '"never-opened"')),
      { timeout: 30_000 },
    )
    .toBe(true);

  await context.setOffline(true);
  const cold = await context.newPage();
  await cold.goto('/brew');
  await cold.getByRole('button', { name: /Never Opened/ }).click();
  const sheet = cold.getByRole('dialog', { name: 'Brew this recipe' });
  await sheet.getByRole('button', { name: 'Guided timer' }).click();
  await cold.waitForURL(/\/v\/1\/brew\?session=/);
  await expect(cold.getByRole('button', { name: 'Start', exact: true })).toBeVisible();

  // Log only, from a cold load of the picker.
  await cold.goto('/brew');
  await cold.getByRole('button', { name: /Never Opened/ }).click();
  await cold.getByRole('dialog', { name: 'Brew this recipe' }).getByRole('button', { name: 'Log only' }).click();
  await cold.waitForURL('**/brews/new?session=*');
  await expect(cold.getByRole('heading', { level: 1, name: 'Log brew' })).toBeVisible();
  const overall = cold.getByRole('slider', { name: /^Overall/ });
  await overall.focus();
  await cold.keyboard.press('ArrowRight');
  await cold.getByRole('textbox', { name: 'Notes', exact: true }).fill('brewed offline');
  await cold.getByRole('button', { name: 'Save', exact: true }).first().click();
  await expect(cold.getByText("Saved on this phone. It will sync when you're back online.").first()).toBeVisible();
  await cold.waitForURL(/\/brews\/[0-9a-f-]{36}$/);
  await expect(cold.getByText('brewed offline')).toBeVisible();
  expect(await serverCount()).toBe(0);

  // Back online: the brew reaches the server, once.
  await context.setOffline(false);
  await cold.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(serverCount, { timeout: 30_000 }).toBe(1);
});
