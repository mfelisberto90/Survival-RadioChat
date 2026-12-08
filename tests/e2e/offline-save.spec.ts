import { expect, test } from '@playwright/test';

/**
 * Open the link once, the app saves itself, then it keeps working with the network off.
 * No install step.
 */
test('saves itself on first visit and reopens with the network off', async ({ page, context }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/', { waitUntil: 'networkidle' });

  const note = page.locator('.feed-sub');
  await expect(note).toHaveText(/Saved on this phone/, { timeout: 30_000 });
  await expect(note).toHaveAttribute('data-offline', 'saved');
  await expect(page.locator('.brand-status')).toContainText('Offline ready');

  // The app shell and the WASM modems are in the precache. The keep-awake clip uses its own
  // runtime cache with range support, so it is not listed here.
  const cachedPaths = await page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) paths.push(new URL(req.url).pathname);
    }
    return paths;
  });
  expect(cachedPaths.some((p) => p.endsWith('/index.html'))).toBe(true);
  expect(cachedPaths.some((p) => p.endsWith('.wasm'))).toBe(true);

  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });

  await expect(page.locator('[data-primary-cta="true"]')).toBeVisible();
  await expect(note).toHaveText(/Saved on this phone/, { timeout: 15_000 });
  await expect(page.locator('.brand-status')).toContainText('Offline ready');

  await context.setOffline(false);
  expect(pageErrors).toEqual([]);
});
