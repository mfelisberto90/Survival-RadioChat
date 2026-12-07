import { expect, test, type Page } from '@playwright/test';

/**
 * Transmit choice (Encrypted or Plain text), the Chat button next to Transmit,
 * and the session-only chat screen.
 */

async function openApp(page: Page): Promise<string[]> {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto('/', { waitUntil: 'networkidle' });
  return pageErrors;
}

test.describe('Transmit mode and chat screen', () => {
  test('Chat button sits beside Transmit and opens the chat screen', async ({ page }) => {
    const pageErrors = await openApp(page);

    const chatBtn = page.locator('[data-chat-open="true"]');
    const transmitBtn = page.locator('[data-primary-cta="true"]');
    await expect(chatBtn).toBeVisible();
    await expect(page.locator('.top-actions').getByRole('button', { name: 'Chat' })).toHaveCount(0);

    // Same row: vertical centres match within a few pixels.
    const chatBox = await chatBtn.boundingBox();
    const transmitBox = await transmitBtn.boundingBox();
    expect(chatBox).not.toBeNull();
    expect(transmitBox).not.toBeNull();
    expect(Math.abs(chatBox!.y + chatBox!.height / 2 - (transmitBox!.y + transmitBox!.height / 2))).toBeLessThan(4);
    expect(chatBox!.x).toBeLessThan(transmitBox!.x);

    await chatBtn.click();
    const chatDialog = page.locator('dialog.chat-sheet[open]');
    await expect(chatDialog).toBeVisible();
    await expect(chatDialog.locator('.chat-composer textarea')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test('plain text transmit is labelled PLAIN in the chat screen', async ({ page }) => {
    const pageErrors = await openApp(page);

    await page.locator('textarea').fill('PLAIN TEST ALPHA');
    await page.locator('[data-primary-cta="true"]').click();

    const modeSheet = page.locator('dialog[open] [data-mode="plain"]');
    await expect(modeSheet).toBeVisible();
    await modeSheet.click();

    await expect(page.locator('.brand-status')).toContainText('TX complete', { timeout: 60_000 });

    await page.locator('[data-chat-open="true"]').click();
    const bubble = page.locator('dialog.chat-sheet[open] .chat-bubble[data-transport="plain"]');
    await expect(bubble).toHaveCount(1);
    await expect(bubble).toContainText('PLAIN TEST ALPHA');
    await expect(bubble.locator('.chat-meta')).toContainText(/plain/i);

    expect(pageErrors).toEqual([]);
  });

  test('encrypted transmit without a code opens Keys and keeps the draft', async ({ page }) => {
    const pageErrors = await openApp(page);

    await page.locator('textarea').fill('DRAFT KEEP BRAVO');
    await page.locator('[data-primary-cta="true"]').click();

    await page.locator('dialog[open] [data-mode="encrypted"]').click();

    await expect(
      page.getByText('Set the code here, then tap Transmit again. Your draft is kept.'),
    ).toBeVisible();
    await expect(page.locator('#key-vault-title')).toBeVisible();

    // Close Keys and check the draft is still in the composer, ready to transmit again.
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('textarea')).toHaveValue('DRAFT KEEP BRAVO');

    expect(pageErrors).toEqual([]);
  });

  test('chat history is session-only: a reload leaves the chat empty', async ({ page }) => {
    await openApp(page);

    await page.locator('textarea').fill('SESSION ONLY CHARLIE');
    await page.locator('[data-primary-cta="true"]').click();
    await page.locator('dialog[open] [data-mode="plain"]').click();
    await expect(page.locator('.brand-status')).toContainText('TX complete', { timeout: 60_000 });

    await page.reload({ waitUntil: 'networkidle' });

    await page.locator('[data-chat-open="true"]').click();
    await expect(page.locator('dialog.chat-sheet[open] .chat-bubble')).toHaveCount(0);
  });
});
