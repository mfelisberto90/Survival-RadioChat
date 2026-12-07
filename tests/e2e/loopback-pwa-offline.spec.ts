import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';

const REPO_ROOT = process.cwd();

function readMasterUnlockCodeFromDotEnv(): string {
  const envPath = path.join(REPO_ROOT, '.env');
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('MASTER_UNLOCK_CODE=')) {
      const val = trimmed.slice('MASTER_UNLOCK_CODE='.length).trim();
      if (val && !val.startsWith('replace-with-')) {
        return val;
      }
    }
  }
  throw new Error('Valid MASTER_UNLOCK_CODE not found in .env');
}

function createSyntheticTestPng(width = 256, height = 192): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const rawRows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    rawRows[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      const inBox = x > 48 && x < 208 && y > 36 && y < 156;
      rawRows[px] = inBox ? 217 : 24;
      rawRows[px + 1] = inBox ? 119 : 36;
      rawRows[px + 2] = inBox ? 6 : 28;
      rawRows[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(rawRows, { level: 6 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function attachGuardListeners(page: Page) {
  const errors: string[] = [];
  const cspViolations: string[] = [];

  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (ev) => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
        `${ev.violatedDirective}:${ev.blockedURI}`,
      );
    });
  });

  return {
    async assertClean() {
      const recorded = await page.evaluate(
        () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
      );
      cspViolations.push(...recorded);
      expect(cspViolations, 'Expected zero CSP violations').toEqual([]);
      expect(errors, 'Expected zero console/page errors').toEqual([]);
    },
  };
}

test.describe('Survival-RadioChat Wave 3 E2E (CSP, Dual-Slot E2EE, Audio Loopback, Offline PWA)', () => {
  test('serves strict A+ security headers, excludes DT_NORMAL from UI, and leaks zero MASTER_UNLOCK_CODE in dist/', async ({
    page,
  }) => {
    const masterSecret = readMasterUnlockCodeFromDotEnv();
    const guard = await attachGuardListeners(page);

    const response = await page.goto('/', { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(200);

    const headers = response?.headers() ?? {};
    expect(headers['content-security-policy']).toContain("default-src 'self'");
    expect(headers['content-security-policy']).toContain("style-src-attr 'none'");
    expect(headers['content-security-policy']).toContain("form-action 'none'");
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(headers['strict-transport-security']).toContain('max-age=31536000');
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['permissions-policy']).toContain('microphone=(self)');

    // Verify DT_NORMAL is excluded from UI profile options and DIRECT_CABLE shows -28 dB / 0.04
    await page.getByRole('button', { name: 'Radio' }).click();
    const radioText = await page.evaluate(() => document.body.innerText);
    expect(radioText).not.toMatch(/master|escrow/i);
    const selectText = await page.getByLabel(/TX modulation profile/i).textContent();
    expect(selectText).toContain('Audible Normal');
    expect(selectText).toContain('Audible Fast');
    expect(selectText).not.toContain('DT Normal');
    const gainSelectText = await page.getByLabel(/TX output gain profile/i).textContent();
    expect(gainSelectText).toContain('Direct unattenuated cable (-28 dB / 0.04)');
    await page.getByRole('button', { name: 'Close' }).click();

    await page.getByRole('button', { name: 'Keys' }).click();
    const keysText = await page.evaluate(() => document.body.innerText);
    expect(keysText).not.toMatch(/master|escrow/i);
    await page.getByRole('button', { name: 'Done' }).click();

    // Scan entire dist/ bundle to guarantee secret and restricted strings never appear in dist/
    const distDir = path.join(REPO_ROOT, 'dist');
    const stack = [distDir];
    let scannedFiles = 0;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (/\.(?:js|mjs|html|css|webmanifest|json)$/i.test(entry.name)) {
          scannedFiles++;
          const text = fs.readFileSync(full, 'utf8');
          expect(text.includes(masterSecret), `Secret leaked in ${full}`).toBe(false);
          expect(
            /master\s+(?:unlock|escrow|code)|unlock\s+master|MASTER_UNLOCK_CODE|VITE_MASTER_PUBLIC_KEY/i.test(
              text,
            ),
            `Restricted UI phrase found in ${full}`,
          ).toBe(false);
        }
      }
    }
    expect(scannedFiles).toBeGreaterThan(3);

    await guard.assertClean();
  });

  test('executes real Web Worker Dual-Slot E2EE + Canvas photo + ggwave.wasm audio loopback + Master unlock + KEYX', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const masterSecret = readMasterUnlockCodeFromDotEnv();
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    const masterCtx = await browser.newContext();

    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();
    const masterPage = await masterCtx.newPage();

    const senderGuard = await attachGuardListeners(senderPage);
    const receiverGuard = await attachGuardListeners(receiverPage);
    const masterGuard = await attachGuardListeners(masterPage);

    await Promise.all([
      senderPage.goto('/', { waitUntil: 'networkidle' }),
      receiverPage.goto('/', { waitUntil: 'networkidle' }),
      masterPage.goto('/', { waitUntil: 'networkidle' }),
    ]);

    // 1. Sender generates a fresh Peer Encryption Code inside crypto.worker.ts
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    await senderPage.getByRole('button', { name: 'Generate code' }).click();
    await expect(senderPage.locator('.code-readout').first()).toContainText('SRC-');
    const senderCode = await senderPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').inputValue();
    expect(senderCode).toMatch(/^SRC-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    await senderPage.getByRole('button', { name: 'Done' }).click();

    // 2. Hook raw TX PCM capture on senderPage (no crypto bypass: captures modulated ggwave Float32Array)
    await senderPage.evaluate(() => {
      const captured: Float32Array[] = [];
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm = captured;
      window.__radioLoopback!.setTxCaptureHook((pcm) => {
        captured.push(pcm);
      });
    });

    // 3. Attach real PNG photo + type message and compress via Canvas (verify photo budget tiers)
    const pngBytes = createSyntheticTestPng();
    await senderPage.getByLabel('Attach photo').setInputFiles({
      name: 'grid-map.png',
      mimeType: 'image/png',
      buffer: pngBytes,
    });
    await expect(senderPage.locator('.attachment-preview')).toBeVisible();
    await expect(senderPage.locator('.attachment-meta')).toContainText(' B');

    await senderPage.locator('[data-budget-tier="micro"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('Photo ready (');
    const microMeta = (await senderPage.locator('.attachment-meta').textContent()) ?? '';
    const microBytesMatch = /(\d+)\s+B$/.exec(microMeta.trim());
    expect(microBytesMatch).not.toBeNull();
    expect(Number(microBytesMatch![1])).toBeLessThanOrEqual(1000);
    await senderPage.locator('[data-budget-tier="detail"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('Photo ready (');

    // One transmission carries a photo OR text, never both: drop the photo, then send the text.
    await senderPage.getByRole('button', { name: 'Remove attached photo' }).click();
    await senderPage.locator('textarea').fill('EVAC POINT BRAVO 774');
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();

    // Wait for TX scheduling + worker modulation to finish
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete', {
      timeout: 30_000,
    });

    const capturedCount = await senderPage.evaluate(
      () => (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length,
    );
    // Short text is one data chunk plus wake burst; multi-chunk TX is covered by the Wave C photo test.
    expect(capturedCount).toBeGreaterThanOrEqual(2);

    const readCapturedFrameB64 = async (srcPage: Page, idx: number): Promise<string> => {
      return srcPage.evaluate((i) => {
        const arr = (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm[i]!;
        const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        let bin = '';
        const chunk = 0x8000;
        for (let off = 0; off < bytes.length; off += chunk) {
          bin += String.fromCharCode(...bytes.subarray(off, off + chunk));
        }
        return btoa(bin);
      }, idx);
    };

    const capturedB64Frames: string[] = [];
    for (let i = 0; i < capturedCount; i++) {
      capturedB64Frames.push(await readCapturedFrameB64(senderPage, i));
    }

    // 4. Inject real TX PCM into receiverPage (with NO peer code loaded yet)
    const injectAll = async (target: Page, b64Frames: string[]) => {
      for (const b64 of b64Frames) {
        await target.evaluate(async (encoded) => {
          const bin = atob(encoded);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
          }
          await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
        }, b64);
      }
      await target.evaluate(async () => {
        await window.__radioLoopback!.flushRx();
      });
    };

    await injectAll(receiverPage, capturedB64Frames);

    // Receiver MUST show a Locked Encrypted Card with ZERO plaintext and ZERO image
    const lockedCard = receiverPage.locator('.msg-card[data-locked="true"]');
    await expect(lockedCard).toBeVisible({ timeout: 20_000 });
    await expect(lockedCard).toContainText('Encrypted (Locked)');
    await expect(receiverPage.locator('.feed-scroll')).not.toContainText('EVAC POINT BRAVO 774');
    await expect(receiverPage.locator('.msg-image')).toHaveCount(0);

    // 5. Wrong Peer Code keeps card locked
    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    await receiverPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill('SRC-AAAA-BBBB-CCCC');
    await receiverPage.getByRole('button', { name: 'Apply code' }).click();
    await expect(receiverPage.locator('.code-readout').first()).toContainText('SRC-AAAA-BBBB-CCCC');
    await receiverPage.getByRole('button', { name: 'Done' }).click();
    await expect(lockedCard).toBeVisible();
    await expect(receiverPage.locator('.feed-scroll')).not.toContainText('EVAC POINT BRAVO 774');

    // 6. Correct Peer Code immediately unlocks message AND photo in place
    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    await receiverPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill(senderCode);
    await receiverPage.getByRole('button', { name: 'Apply code' }).click();
    await receiverPage.getByRole('button', { name: 'Done' }).click();

    const unlockedCard = receiverPage.locator('.msg-card[data-locked="false"]').first();
    await expect(unlockedCard).toBeVisible({ timeout: 10_000 });
    await expect(unlockedCard).toContainText('Unlocked: Peer code');
    await expect(unlockedCard).toContainText('EVAC POINT BRAVO 774');
    // This send is text-only (text and photo are never sent together), so no image is expected.
    await expect(unlockedCard.locator('.msg-image')).toHaveCount(0);

    // 7. 3rd device (masterPage) holding NO peer code unlocks via unified code input
    await injectAll(masterPage, capturedB64Frames);
    const masterLockedCard = masterPage.locator('.msg-card[data-locked="true"]');
    await expect(masterLockedCard).toBeVisible({
      timeout: 20_000,
    });
    expect(await masterLockedCard.innerText()).not.toMatch(/master|escrow/i);
    await expect(masterPage.getByRole('button', { name: /master/i })).toHaveCount(0);

    await masterPage.getByRole('button', { name: 'Keys' }).click();
    await masterPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill(masterSecret);
    await masterPage.getByRole('button', { name: 'Apply code' }).click();
    await expect(masterPage.locator('.code-readout').first()).toContainText('Status: Session key active', {
      timeout: 15_000,
    });
    await expect(masterPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]')).toHaveValue('');
    await masterPage.getByRole('button', { name: 'Done' }).click();

    const masterUnlockedCard = masterPage.locator('.msg-card[data-locked="false"]').first();
    await expect(masterUnlockedCard).toBeVisible({ timeout: 10_000 });
    await expect(masterUnlockedCard).toContainText('Unlocked: Peer code');
    await expect(masterUnlockedCard).toContainText('EVAC POINT BRAVO 774');
    await expect(masterUnlockedCard.locator('.msg-image')).toHaveCount(0);

    // 8. Over-the-Air KEYX_INIT -> KEYX_REPLY handshake between senderPage & receiverPage
    await senderPage.evaluate(() => {
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length = 0;
    });
    await receiverPage.evaluate(() => {
      const captured: Float32Array[] = [];
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm = captured;
      window.__radioLoopback!.setTxCaptureHook((pcm) => {
        captured.push(pcm);
      });
    });

    await senderPage.getByRole('button', { name: 'Keys' }).click();
    await senderPage.getByRole('button', { name: 'Broadcast key offer' }).click();
    await expect(senderPage.locator('dialog[open] .sheet-body')).toContainText('KEYX_INIT key offer transmitted');
    await senderPage.getByRole('button', { name: 'Done' }).click();

    const keyxInitCount = await senderPage.evaluate(
      () => (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length,
    );
    expect(keyxInitCount).toBeGreaterThan(0);
    const keyxInitB64: string[] = [];
    for (let i = 0; i < keyxInitCount; i++) {
      keyxInitB64.push(await readCapturedFrameB64(senderPage, i));
    }
    await injectAll(receiverPage, keyxInitB64);
    await expect(receiverPage.locator('[data-keyx-confirm-banner="true"]')).toBeVisible({
      timeout: 15_000,
    });
    const receiverSasText = await receiverPage.locator('[data-keyx-confirm-banner="true"]').innerText();
    await receiverPage.locator('[data-keyx-confirm="true"]').click();
    await expect(receiverPage.locator('.brand-status')).toContainText('Peer key synced:', {
      timeout: 15_000,
    });

    const keyxReplyCount = await receiverPage.evaluate(
      () => (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length,
    );
    expect(keyxReplyCount).toBeGreaterThan(0);
    const keyxReplyB64: string[] = [];
    for (let i = 0; i < keyxReplyCount; i++) {
      keyxReplyB64.push(await readCapturedFrameB64(receiverPage, i));
    }
    await injectAll(senderPage, keyxReplyB64);
    await expect(senderPage.locator('[data-keyx-confirm-banner="true"]')).toBeVisible({
      timeout: 15_000,
    });
    const senderSasText = await senderPage.locator('[data-keyx-confirm-banner="true"]').innerText();
    const rxSas = receiverSasText.match(/SAS\s+([A-Z0-9]{6})/)?.[1];
    const txSas = senderSasText.match(/SAS\s+([A-Z0-9]{6})/)?.[1];
    expect(rxSas).toBeTruthy();
    expect(txSas).toBe(rxSas);
    await senderPage.locator('[data-keyx-confirm="true"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('Key handshake complete:', {
      timeout: 15_000,
    });

    // Confirm both sides converged to the exact same derived SRC code
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    const senderSynced = await senderPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').inputValue();
    await senderPage.getByRole('button', { name: 'Done' }).click();

    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    const receiverSynced = await receiverPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').inputValue();
    expect(receiverSynced).toBe(senderSynced);
    expect(receiverSynced).not.toBe(senderCode);

    // 9. Zeroize session (2-tap confirmation) clears keys and feed
    const zeroizeBtn = receiverPage.locator('[data-zeroize-btn="true"]');
    await zeroizeBtn.click();
    await expect(zeroizeBtn).toHaveAttribute('data-zeroize-armed', 'true');
    await zeroizeBtn.click();
    await expect(receiverPage.locator('.code-readout').first()).toContainText('No peer code loaded');
    await receiverPage.getByRole('button', { name: 'Done' }).click();
    await expect(receiverPage.locator('.feed-empty')).toBeVisible();

    await senderGuard.assertClean();
    await receiverGuard.assertClean();
    await masterGuard.assertClean();

    await senderCtx.close();
    await receiverCtx.close();
    await masterCtx.close();
  });

  test('registers Service Worker and runs full encode/decode offline after context.setOffline(true)', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const guard = await attachGuardListeners(page);

    await page.goto('/', { waitUntil: 'networkidle' });

    // Wait for SW activation, reload online so prompt-mode SW controls the page, then verify CacheStorage
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    const initiallyControlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
    if (!initiallyControlled) {
      await page.reload({ waitUntil: 'networkidle' });
    }
    const swReadiness = await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      // Prime runtime media cache for keepawake-1x1.mp4 through the controlling SW before going offline
      const mediaPrime = await fetch('/media/keepawake-1x1.mp4');
      await mediaPrime.arrayBuffer();

      const cacheKeys = await caches.keys();
      const cachedUrls: string[] = [];
      for (const k of cacheKeys) {
        const c = await caches.open(k);
        const reqs = await c.keys();
        for (const r of reqs) {
          cachedUrls.push(new URL(r.url).pathname);
        }
      }
      return {
        hasController: Boolean(navigator.serviceWorker.controller),
        cacheKeys,
        cachedUrls,
      };
    });
    expect(swReadiness.hasController).toBe(true);
    expect(swReadiness.cacheKeys.some((k) => k.includes('precache'))).toBe(true);
    expect(swReadiness.cachedUrls).toContain('/wasm/robusto-encoder.wasm');
    expect(swReadiness.cachedUrls).toContain('/wasm/robusto-decoder.wasm');
    expect(swReadiness.cachedUrls).toContain('/media/keepawake-1x1.mp4');

    // Cut network completely and cold-reload
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1.brand-title')).toHaveText('Survival RadioChat');

    const offlineAssets = await page.evaluate(async () => {
      const encRes = await fetch('/wasm/robusto-encoder.wasm', { cache: 'no-store' });
      const decRes = await fetch('/wasm/robusto-decoder.wasm', { cache: 'no-store' });
      const manifestRes = await fetch('/manifest.webmanifest', { cache: 'no-store' });
      const rangeRes = await fetch('/media/keepawake-1x1.mp4', {
        cache: 'no-store',
        headers: { Range: 'bytes=0-1' },
      });
      return {
        hasController: Boolean(navigator.serviceWorker.controller),
        encStatus: encRes.status,
        encBytes: (await encRes.arrayBuffer()).byteLength,
        decStatus: decRes.status,
        decBytes: (await decRes.arrayBuffer()).byteLength,
        manifestStatus: manifestRes.status,
        rangeStatus: rangeRes.status,
        contentRange: rangeRes.headers.get('content-range') ?? '',
        rangeBytes: (await rangeRes.arrayBuffer()).byteLength,
      };
    });
    expect(offlineAssets.hasController).toBe(true);
    expect(offlineAssets.encStatus).toBe(200);
    expect(offlineAssets.encBytes).toBeGreaterThan(50_000);
    expect(offlineAssets.decStatus).toBe(200);
    expect(offlineAssets.decBytes).toBeGreaterThan(50_000);
    expect(offlineAssets.manifestStatus).toBe(200);
    expect(offlineAssets.rangeStatus).toBe(206);
    expect(offlineAssets.contentRange).toMatch(/^bytes 0-1\/\d+$/);
    expect(offlineAssets.rangeBytes).toBe(2);

    // Run real TX -> RX offline loopback via workers + ggwave.wasm
    await page.getByRole('button', { name: 'Keys' }).click();
    await page.getByRole('button', { name: 'Generate code' }).click();
    await expect(page.locator('.code-readout').first()).toContainText('Active code: SRC-');
    await page.getByRole('button', { name: 'Done' }).click();

    await page.evaluate(() => {
      const captured: number[][] = [];
      (window as unknown as { __offlinePcm: number[][] }).__offlinePcm = captured;
      window.__radioLoopback!.setTxCaptureHook((pcm) => {
        captured.push(Array.from(pcm));
      });
    });

    await page.locator('textarea').fill('OFFLINE GRID TEST 42');
    await page.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await page.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(page.locator('.brand-status')).toContainText('TX complete', {
      timeout: 20_000,
    });

    await page.evaluate(async () => {
      const blocks = (window as unknown as { __offlinePcm: number[][] }).__offlinePcm;
      for (const arr of blocks) {
        await window.__radioLoopback!.injectRxPcm(new Float32Array(arr));
      }
      await window.__radioLoopback!.flushRx();
    });

    await expect(page.locator('.feed-scroll')).toContainText('OFFLINE GRID TEST 42', {
      timeout: 15_000,
    });

    await guard.assertClean();
    await context.close();
  });

  test('verifies synchronous inert release, KEYX_WRAP PIN/Master unwrap, and UI CTRL_NACK chunk recovery', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const masterSecret = readMasterUnlockCodeFromDotEnv();
    const senderCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const receiverCtx = await browser.newContext();
    const masterCtx = await browser.newContext();

    const senderPage = await senderCtx.newPage();
    const receiverPage = await receiverCtx.newPage();
    const masterPage = await masterCtx.newPage();

    const senderGuard = await attachGuardListeners(senderPage);
    const receiverGuard = await attachGuardListeners(receiverPage);
    const masterGuard = await attachGuardListeners(masterPage);

    await Promise.all([
      senderPage.goto('/', { waitUntil: 'networkidle' }),
      receiverPage.goto('/', { waitUntil: 'networkidle' }),
      masterPage.goto('/', { waitUntil: 'networkidle' }),
    ]);

    const readCapturedB64 = async (srcPage: Page): Promise<string[]> => {
      const count = await srcPage.evaluate(
        () => (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length,
      );
      const out: string[] = [];
      for (let i = 0; i < count; i++) {
        out.push(
          await srcPage.evaluate((idx) => {
            const arr = (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm[idx]!;
            const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            let bin = '';
            const chunk = 0x8000;
            for (let off = 0; off < bytes.length; off += chunk) {
              bin += String.fromCharCode(...bytes.subarray(off, off + chunk));
            }
            return btoa(bin);
          }, i),
        );
      }
      return out;
    };

    const injectFrames = async (target: Page, b64Frames: string[]) => {
      for (const b64 of b64Frames) {
        await target.evaluate(async (encoded) => {
          const bin = atob(encoded);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
          }
          await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
        }, b64);
      }
      await target.evaluate(async () => {
        await window.__radioLoopback!.flushRx();
      });
    };

    await senderPage.evaluate(() => {
      const captured: Float32Array[] = [];
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm = captured;
      window.__radioLoopback!.setTxCaptureHook((pcm) => {
        captured.push(pcm);
      });
    });

    // 1. Open KeyVaultSheet on mobile: verify inert=true, Auto-rotate hint without Channel PIN, type custom code WITHOUT clicking Apply, send via PIN
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    expect(await senderPage.evaluate(() => (document.querySelector('.app-chrome') as HTMLElement).inert)).toBe(true);

    const rotateSwitch = senderPage.getByRole('switch', { name: 'Auto-rotate per TX' });
    await rotateSwitch.click();
    await expect(senderPage.locator('dialog[open] [role="status"]')).toContainText(
      'Auto-rotate enabled without Channel PIN',
    );
    await expect(senderPage.locator('.brand-status')).toContainText(
      'Auto-rotate on: set Channel PIN',
    );
    await rotateSwitch.click();
    await expect(senderPage.locator('.brand-status')).toContainText('Auto-rotate off');

    await senderPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill('field-op-99');
    await senderPage.locator('input[placeholder^="Channel PIN"]').fill('BRAVO-7');
    await senderPage.getByRole('button', { name: 'Send code via PIN' }).click();

    await expect(senderPage.locator('dialog[open] [role="status"]')).toContainText(
      'Dispatched code FIELD-OP-99 via PIN-wrapped KEYX_WRAP',
      { timeout: 15_000 },
    );
    await expect(senderPage.locator('.code-readout').first()).toContainText('Active code: FIELD-OP-99');

    await senderPage.getByRole('button', { name: 'Done' }).click();
    // Must clear inert synchronously without waiting for an async timeout
    expect(await senderPage.evaluate(() => (document.querySelector('.app-chrome') as HTMLElement).inert)).toBe(false);
    await expect(senderPage.locator('.key-indicator')).toContainText('Code: Active');

    const wrapFrames = await readCapturedB64(senderPage);
    expect(wrapFrames.length).toBeGreaterThan(0);

    // 2. Receiver gets KEYX_WRAP before entering PIN -> sees prompt -> enters PIN -> unwraps FIELD-OP-99
    await injectFrames(receiverPage, wrapFrames);
    await expect(receiverPage.locator('.brand-status')).toContainText('PIN-wrapped key received');
    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    await receiverPage.locator('input[placeholder^="Channel PIN"]').fill('BRAVO-7');
    await expect(receiverPage.locator('.code-readout').first()).toContainText('Active code: FIELD-OP-99', {
      timeout: 15_000,
    });
    await receiverPage.getByRole('button', { name: 'Done' }).click();
    expect(await receiverPage.evaluate(() => (document.querySelector('.app-chrome') as HTMLElement).inert)).toBe(false);

    // 3. Fallback device receives KEYX_WRAP and unwraps the dispatched code via unified input
    await injectFrames(masterPage, wrapFrames);
    await masterPage.getByRole('button', { name: 'Keys' }).click();
    await masterPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill(masterSecret);
    await masterPage.getByRole('button', { name: 'Apply code' }).click();
    await expect(masterPage.locator('.code-readout').first()).toContainText('Active code: FIELD-OP-99', {
      timeout: 15_000,
    });
    await expect(masterPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]')).toHaveValue('FIELD-OP-99');
    await masterPage.getByRole('button', { name: 'Done' }).click();

    // 4. UI-level CTRL_NACK recovery: send 3-chunk message, drop chunk 1, click Request missing (1)
    await senderPage.evaluate(() => {
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length = 0;
    });
    // High-entropy tactical string (~302 B raw -> ~237 B compressed + 68 B overhead = 305 B -> 3 chunks)
    const longText =
      'NACK-CHECKPOINT-77-' +
      Array.from(
        { length: 48 },
        (_, i) =>
          ((i * 73 + 19) % 256).toString(16).padStart(2, '0') +
          String.fromCharCode(65 + (i % 26)) +
          String.fromCharCode(97 + ((i * 5) % 26)) +
          ((i * 11) % 97),
      ).join('');
    await senderPage.locator('textarea').fill(longText);
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (3 ch)', {
      timeout: 25_000,
    });

    const msgFrames = await readCapturedB64(senderPage);
    // With 45s TOT Guard default: chunk 0 (31.8s) + chunk 1 (31.8s) triggers 1st anti-TOT break before chunk 1,
    // then chunk 1 (31.8s) + gap (0.2s) + chunk 2 (~9.7s) fits within 45s:
    // [0]=pilot, [1]=chunk0, [2]=cooldown, [3]=pilot, [4]=chunk1, [5]=gap, [6]=chunk2
    expect(msgFrames.length).toBe(7);
    const droppedFrames = [msgFrames[0]!, msgFrames[1]!, msgFrames[5]!, msgFrames[6]!];
    await injectFrames(receiverPage, droppedFrames);

    const rxProgress = receiverPage.locator('.rx-progress-card');
    await expect(rxProgress).toBeVisible({ timeout: 15_000 });
    await expect(rxProgress).toContainText('Chunk 2 of 3');
    await expect(rxProgress).toContainText('1 missing');

    // Capture CTRL_NACK PCM from receiver when clicking Request missing (1)
    await receiverPage.evaluate(() => {
      const captured: Float32Array[] = [];
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm = captured;
      window.__radioLoopback!.setTxCaptureHook((pcm) => {
        captured.push(pcm);
      });
    });
    await rxProgress.getByRole('button', { name: 'Request missing (1)' }).click();
    await expect(receiverPage.locator('.brand-status')).toContainText('TX complete (1 ch)', {
      timeout: 15_000,
    });
    const nackFrames = await readCapturedB64(receiverPage);

    // Sender receives CTRL_NACK and selectively retransmits chunk 1
    await senderPage.evaluate(() => {
      (window as unknown as { __capturedPcm: Float32Array[] }).__capturedPcm.length = 0;
    });
    await injectFrames(senderPage, nackFrames);
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (1 ch)', {
      timeout: 15_000,
    });
    const retransmitFrames = await readCapturedB64(senderPage);

    // Receiver ingests retransmitted chunk 1, completes reassembly, and decrypts
    await injectFrames(receiverPage, retransmitFrames);
    await expect(rxProgress).toHaveCount(0, { timeout: 15_000 });
    const recoveredCard = receiverPage.locator('.msg-card[data-locked="false"]').first();
    await expect(recoveredCard).toContainText('NACK-CHECKPOINT-77-', { timeout: 15_000 });

    await senderGuard.assertClean();
    await receiverGuard.assertClean();
    await masterGuard.assertClean();

    await senderCtx.close();
    await receiverCtx.close();
    await masterCtx.close();
  });

  test('exports transmitted message via Save .wav, imports it offline via Import .wav, and preserves TX/RX card coexistence', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const guard = await attachGuardListeners(page);

    await page.goto('/', { waitUntil: 'networkidle' });

    // Switch to Audible Fast (DT_FAST) for fast 1-chunk .wav export/import round-trip
    await page.getByRole('button', { name: 'Audible Fast' }).click();

    await page.getByRole('button', { name: 'Keys' }).click();
    await page.getByRole('button', { name: 'Generate code' }).click();
    await expect(page.locator('.code-readout').first()).toContainText('Active code: SRC-');
    await page.getByRole('button', { name: 'Done' }).click();

    await page.evaluate(() => {
      window.__radioLoopback!.setTxCaptureHook(() => {
        // Capture hook avoids AudioContext hardware playback in headless Chromium
      });
    });

    await page.locator('textarea').fill('WAV ROUNDTRIP CHECK 88');
    await page.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await page.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(page.locator('.brand-status')).toContainText('TX complete', {
      timeout: 20_000,
    });

    const txCard = page.locator('.msg-card[data-direction="tx"]');
    await expect(txCard).toHaveCount(1);
    await expect(txCard).toContainText('WAV ROUNDTRIP CHECK 88');
    const txEntryKey = await txCard.getAttribute('data-entry-key');
    expect(txEntryKey).toMatch(/^tx:\d+$/);

    // Export .wav via Save .wav button on TX card
    const downloadPromise = page.waitForEvent('download');
    await txCard.getByRole('button', { name: 'Save .wav' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^radiochat-0x[0-9A-F]{4}\.wav$/);
    const wavPath = await download.path();
    expect(wavPath).not.toBeNull();
    const wavBuf = fs.readFileSync(wavPath!);
    expect(wavBuf.byteLength).toBeGreaterThan(44);
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wavBuf.subarray(8, 12).toString('ascii')).toBe('WAVE');

    // Import that exact .wav file back on the same device via RadioSettingsSheet -> Import .wav
    await page.getByRole('button', { name: 'Radio' }).click();
    const wavInput = page.locator('dialog[open] input[type="file"]');
    await wavInput.setInputFiles(wavPath!);

    await expect(page.locator('dialog[open] [role="status"]')).toContainText('Decoded 1 frame(s)', {
      timeout: 20_000,
    });
    await page.getByRole('button', { name: 'Done' }).click();

    // Verify BOTH tx:msgId and rx:msgId cards coexist without overwriting each other!
    await expect(page.locator('.msg-card[data-direction="tx"]')).toHaveCount(1);
    const rxCard = page.locator('.msg-card[data-direction="rx"]');
    await expect(rxCard).toHaveCount(1);
    await expect(rxCard).toContainText('Unlocked: Peer code');
    await expect(rxCard).toContainText('WAV ROUNDTRIP CHECK 88');
    const rxEntryKey = await rxCard.getAttribute('data-entry-key');
    expect(rxEntryKey).toBe(txEntryKey!.replace(/^tx:/, 'rx:'));

    await guard.assertClean();
    await context.close();
  });

  test('verifies live-mic (txCaptureHook=null) 350ms post-TX mute, stop-RX flush order, 1.8s turnaround + Zeroize abort, decodeAudioData fallback, and open-sheet UX targets', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();

    await page.addInitScript(() => {
      const w = window as unknown as {
        __playedTxPcm: Float32Array[];
        __micStopped: boolean;
        __rxWorkletPort: {
          onmessage: ((ev: MessageEvent) => void) | null;
          postMessage: (msg: unknown) => void;
        } | null;
        __fallbackOggPcm: Float32Array | null;
        __liveWorkletPcm: Float32Array | null;
      };
      w.__playedTxPcm = [];
      w.__micStopped = false;
      w.__rxWorkletPort = null;
      w.__fallbackOggPcm = null;
      w.__liveWorkletPcm = null;

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => ({
            getTracks: () => [
              {
                stop: () => {
                  w.__micStopped = true;
                },
              },
            ],
          }),
        },
      });

      class MockAudioWorkletNode {
        port: {
          onmessage: ((ev: MessageEvent) => void) | null;
          postMessage: (msg: unknown) => void;
        };
        constructor() {
          this.port = {
            onmessage: null,
            postMessage: () => {},
          };
          w.__rxWorkletPort = this.port;
        }
        connect() {}
        disconnect() {}
      }
      (window as unknown as { AudioWorkletNode: unknown }).AudioWorkletNode = MockAudioWorkletNode;

      const OrigAudioContext = window.AudioContext;
      class MockAudioContext {
        sampleRate = 48_000;
        state: AudioContextState = 'running';
        currentTime = 0;
        destination = {};
        audioWorklet = {
          addModule: async () => {},
        };
        private listeners = new Map<string, Set<() => void>>();

        addEventListener(type: string, fn: () => void) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type)!.add(fn);
        }
        removeEventListener(type: string, fn: () => void) {
          this.listeners.get(type)?.delete(fn);
        }
        async resume() {
          this.state = 'running';
        }
        async close() {
          this.state = 'closed';
        }
        createBiquadFilter() {
          return {
            type: 'highshelf',
            frequency: { value: 1600, setValueAtTime: () => {} },
            gain: { value: 0, setValueAtTime: () => {} },
            connect() {},
            disconnect() {},
          };
        }
        createGain() {
          return {
            gain: { value: 1, setValueAtTime: () => {} },
            connect() {},
            disconnect() {},
          };
        }
        createAnalyser() {
          return {
            fftSize: 2048,
            smoothingTimeConstant: 0.25,
            getFloatFrequencyData: (arr: Float32Array) => arr.fill(-100),
            connect() {},
            disconnect() {},
          };
        }
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
        createBuffer(channels: number, length: number, sampleRate: number) {
          const bufs = Array.from({ length: channels }, () => new Float32Array(length));
          return {
            numberOfChannels: channels,
            length,
            sampleRate,
            getChannelData: (ch: number) => bufs[ch]!,
          };
        }
        createBufferSource() {
          const src = {
            buffer: null as { getChannelData: (ch: number) => Float32Array } | null,
            onended: null as (() => void) | null,
            connect() {},
            disconnect() {},
            stop() {},
            start() {
              if (src.buffer) {
                w.__playedTxPcm.push(src.buffer.getChannelData(0).slice());
              }
              setTimeout(() => {
                src.onended?.();
              }, 8);
            },
          };
          return src;
        }
        async decodeAudioData(buf: ArrayBuffer) {
          const header = new TextDecoder().decode(new Uint8Array(buf).subarray(0, 8));
          if (header === 'FAKE_OGG' && w.__fallbackOggPcm) {
            const pcm = w.__fallbackOggPcm;
            return {
              numberOfChannels: 1,
              length: pcm.length,
              sampleRate: 48_000,
              getChannelData: () => pcm,
            };
          }
          const real = new OrigAudioContext({ sampleRate: 48_000 });
          try {
            return await real.decodeAudioData(buf);
          } finally {
            await real.close();
          }
        }
      }
      (window as unknown as { AudioContext: unknown }).AudioContext = MockAudioContext;
    });

    const guard = await attachGuardListeners(page);
    await page.goto('/', { waitUntil: 'networkidle' });

    // Switch to Audible Fast (DT_FAST)
    await page.getByRole('button', { name: 'Audible Fast' }).click();

    // Generate peer code & verify open-sheet UX targets (Import .wav >= 48x48, select >= 16px)
    await page.getByRole('button', { name: 'Keys' }).click();
    await page.getByRole('button', { name: 'Generate code' }).click();
    await expect(page.locator('.code-readout').first()).toContainText('Active code: SRC-');
    await page.getByRole('button', { name: 'Done' }).click();

    // Open RadioSettingsSheet and assert mobile Fitts/Jakob bounds on Import .wav & selects
    await page.getByRole('button', { name: 'Radio' }).click();
    const sheetMetrics = await page.evaluate(() => {
      const importBtn = Array.from(document.querySelectorAll('dialog[open] button')).find(
        (b) => b.textContent?.trim() === 'Import .wav',
      )!;
      const ir = importBtn.getBoundingClientRect();
      const selects = Array.from(document.querySelectorAll('dialog[open] select')).map((s) => ({
        h: Math.round(s.getBoundingClientRect().height),
        fs: parseFloat(getComputedStyle(s).fontSize),
      }));
      return { importW: Math.round(ir.width), importH: Math.round(ir.height), selects };
    });
    expect(sheetMetrics.importW).toBeGreaterThanOrEqual(48);
    expect(sheetMetrics.importH).toBeGreaterThanOrEqual(48);
    for (const s of sheetMetrics.selects) {
      expect(s.h).toBeGreaterThanOrEqual(48);
      expect(s.fs).toBeGreaterThanOrEqual(16);
    }
    await page.getByRole('button', { name: 'Done' }).click();

    // Capture msg 1 (for decodeAudioData fallback) and msg 2 (for live worklet mute + stop-flush)
    await page.evaluate(() => {
      const cap1: Float32Array[] = [];
      (window as unknown as { __tempCap1: Float32Array[] }).__tempCap1 = cap1;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap1.push(pcm));
    });
    await page.locator('textarea').fill('LIVE RADIO TEST 1');
    await page.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await page.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(page.locator('.msg-card[data-direction="tx"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('[data-primary-cta="true"]')).toBeEnabled({ timeout: 15_000 });

    await page.evaluate(() => {
      const cap2: Float32Array[] = [];
      (window as unknown as { __tempCap2: Float32Array[] }).__tempCap2 = cap2;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap2.push(pcm));
    });
    await page.locator('textarea').fill('LIVE RADIO TEST 2');
    await page.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await page.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(page.locator('.msg-card[data-direction="tx"]')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('[data-primary-cta="true"]')).toBeEnabled({ timeout: 15_000 });

    // Check TX card button UX metrics (Retransmit & Save .wav >= 48x48, gap >= 8px)
    const txCardUx = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.msg-card[data-direction="tx"] button'));
      const rects = btns.map((b) => b.getBoundingClientRect());
      return {
        count: rects.length,
        widths: rects.map((r) => Math.round(r.width)),
        heights: rects.map((r) => Math.round(r.height)),
        gap: rects.length >= 2 ? Math.round(rects[1]!.left - rects[0]!.right) : 0,
      };
    });
    expect(txCardUx.count).toBe(4);
    for (const w of txCardUx.widths) expect(w).toBeGreaterThanOrEqual(48);
    for (const h of txCardUx.heights) expect(h).toBeGreaterThanOrEqual(48);
    expect(txCardUx.gap).toBeGreaterThanOrEqual(8);

    // Clear capture hook -> switch to real txCaptureHook === null mode!
    await page.evaluate(() => {
      window.__radioLoopback!.setTxCaptureHook(null);
      const flatten = (chunks: Float32Array[]) => {
        let total = 0;
        for (const c of chunks) total += c.length;
        const flat = new Float32Array(total + 14_400);
        let off = 0;
        for (const c of chunks) {
          flat.set(c, off);
          off += c.length;
        }
        return flat;
      };
      const w = window as unknown as {
        __tempCap1: Float32Array[];
        __tempCap2: Float32Array[];
        __fallbackOggPcm: Float32Array;
        __liveWorkletPcm: Float32Array;
      };
      w.__fallbackOggPcm = flatten(w.__tempCap1);
      w.__liveWorkletPcm = flatten(w.__tempCap2);
    });

    // 1. Test decodeAudioData fallback via non-RIFF FAKE_OGG upload in RadioSettingsSheet
    await page.getByRole('button', { name: 'Radio' }).click();
    await page.locator('dialog[open] input[type="file"]').setInputFiles({
      name: 'radio-capture.ogg',
      mimeType: 'audio/ogg',
      buffer: Buffer.from('FAKE_OGG_PAYLOAD'),
    });
    await expect(page.locator('dialog[open] [role="status"]')).toContainText('Decoded 1 frame(s)', {
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('.msg-card[data-direction="rx"]')).toHaveCount(1);

    // 2. Start live Listen (txCaptureHook === null)
    await page.getByRole('button', { name: 'Listen', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Listening', exact: true })).toBeVisible();

    // Transmit via real AudioEngine (txCaptureHook === null) -> sets postTxMuteUntilMs = now + 350ms
    await page.locator('textarea').fill('LIVE MUTE CHECK 2');
    await page.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await page.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(page.locator('.msg-card[data-direction="tx"]')).toHaveCount(3, { timeout: 15_000 });
    await expect(page.locator('[data-primary-cta="true"]')).toBeEnabled({ timeout: 15_000 });
    const playedBefore = await page.evaluate(
      () => (window as unknown as { __playedTxPcm: Float32Array[] }).__playedTxPcm.length,
    );
    expect(playedBefore).toBeGreaterThan(0);

    // Push full encoded PCM immediately (< 100ms, inside 350ms post-TX mute window) via worklet port -> MUST be ignored!
    await page.evaluate(async () => {
      const w = window as unknown as {
        __liveWorkletPcm: Float32Array;
        __rxWorkletPort: { onmessage: ((ev: MessageEvent) => void) | null };
      };
      const pcm = w.__liveWorkletPcm;
      for (let off = 0; off < pcm.length; off += 1024) {
        const block = new Float32Array(1024);
        block.set(pcm.subarray(off, Math.min(off + 1024, pcm.length)));
        w.__rxWorkletPort.onmessage?.({
          data: { type: 'pcm-block', samples: block, rmsDbfs: -20, peakDbfs: -10 },
        } as MessageEvent);
      }
    });
    await page.waitForTimeout(420);
    // Still only 1 RX card from earlier OGG import (the post-TX muted injection was dropped)
    await expect(page.locator('.msg-card[data-direction="rx"]')).toHaveCount(1);

    // Now outside 350ms mute window, push audio WITHOUT tail silence -> click Listening to stop RX -> verifies flushRxSafely(450) BEFORE stopRx()!
    await page.evaluate(() => {
      const w = window as unknown as {
        __liveWorkletPcm: Float32Array;
        __rxWorkletPort: { onmessage: ((ev: MessageEvent) => void) | null };
      };
      // Send the frame without the trailing 14,400 zero samples so only flushRxSafely(450) completes it
      const pcm = w.__liveWorkletPcm.subarray(0, w.__liveWorkletPcm.length - 14_400);
      for (let off = 0; off < pcm.length; off += 1024) {
        const block = new Float32Array(1024);
        block.set(pcm.subarray(off, Math.min(off + 1024, pcm.length)));
        w.__rxWorkletPort.onmessage?.({
          data: { type: 'pcm-block', samples: block, rmsDbfs: -20, peakDbfs: -10 },
        } as MessageEvent);
      }
    });
    // Wait briefly for blocks to enter rxDecodeQueue, then tap Listening to stop
    await page.waitForTimeout(100);
    await page.getByRole('button', { name: 'Listening', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Listen', exact: true })).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => (window as unknown as { __micStopped: boolean }).__micStopped)).toBe(
      true,
    );
    await expect(page.locator('.msg-card[data-direction="rx"]')).toHaveCount(2, { timeout: 10_000 });

    // 3. Test 1.8s half-duplex turnaround + Zeroize abort on live KEYX_INIT (txCaptureHook === null)
    // Generate a valid KEYX_INIT PCM buffer using a 2nd temporary page with txCaptureHook
    const helperPage = await context.newPage();
    await helperPage.goto('/', { waitUntil: 'networkidle' });
    await helperPage.getByRole('button', { name: 'Audible Fast' }).click();
    await helperPage.evaluate(() => {
      const cap: Float32Array[] = [];
      (window as unknown as { __keyxCap: Float32Array[] }).__keyxCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(pcm));
    });
    await helperPage.getByRole('button', { name: 'Keys' }).click();
    await helperPage.getByRole('button', { name: 'Broadcast key offer' }).click();
    await expect(helperPage.locator('dialog[open] .sheet-body')).toContainText(
      'KEYX_INIT key offer transmitted',
      { timeout: 15_000 },
    );
    const keyxInitPcm: number[] = await helperPage.evaluate(() => {
      const parts = (window as unknown as { __keyxCap: Float32Array[] }).__keyxCap;
      const out: number[] = [];
      for (const p of parts) {
        for (let i = 0; i < p.length; i++) out.push(p[i]!);
      }
      for (let i = 0; i < 19_200; i++) out.push(0);
      return out;
    });
    await helperPage.close();

    // Start Listen on main page and inject KEYX_INIT via live worklet port
    await page.getByRole('button', { name: 'Listen', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Listening', exact: true })).toBeVisible();
    const playedPreKeyx = await page.evaluate(
      () => (window as unknown as { __playedTxPcm: Float32Array[] }).__playedTxPcm.length,
    );

    await page.evaluate((arr) => {
      const w = window as unknown as {
        __rxWorkletPort: { onmessage: ((ev: MessageEvent) => void) | null };
      };
      const pcm = new Float32Array(arr);
      for (let off = 0; off < pcm.length; off += 1024) {
        const block = new Float32Array(1024);
        block.set(pcm.subarray(off, Math.min(off + 1024, pcm.length)));
        w.__rxWorkletPort.onmessage?.({
          data: { type: 'pcm-block', samples: block, rmsDbfs: -20, peakDbfs: -10 },
        } as MessageEvent);
      }
    }, keyxInitPcm);

    await expect(page.locator('.brand-status')).toContainText(/Waiting [12]\.\ds radio turnaround\.\.\./, {
      timeout: 10_000,
    });
    // Zeroize (2-tap) during the 1.6-2.5s turnaround wait MUST cancel the pending KEYX_REPLY!
    await page.getByRole('button', { name: 'Keys' }).click();
    const zeroBtn = page.locator('[data-zeroize-btn="true"]');
    await zeroBtn.click();
    await expect(zeroBtn).toHaveAttribute('data-zeroize-armed', 'true');
    await zeroBtn.click();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.waitForTimeout(2_600);
    const playedAfterZeroize = await page.evaluate(
      () => (window as unknown as { __playedTxPcm: Float32Array[] }).__playedTxPcm.length,
    );
    expect(playedAfterZeroize).toBe(playedPreKeyx);

    // Now inject KEYX_INIT again and let the 1.6-2.5s turnaround complete -> must transmit KEYX_REPLY!
    await page.evaluate((arr) => {
      const w = window as unknown as {
        __rxWorkletPort: { onmessage: ((ev: MessageEvent) => void) | null };
      };
      const pcm = new Float32Array(arr);
      for (let off = 0; off < pcm.length; off += 1024) {
        const block = new Float32Array(1024);
        block.set(pcm.subarray(off, Math.min(off + 1024, pcm.length)));
        w.__rxWorkletPort.onmessage?.({
          data: { type: 'pcm-block', samples: block, rmsDbfs: -20, peakDbfs: -10 },
        } as MessageEvent);
      }
    }, keyxInitPcm);

    await expect(page.locator('.brand-status')).toContainText(/Waiting [12]\.\ds radio turnaround\.\.\./, {
      timeout: 10_000,
    });
    await expect(page.locator('.brand-status')).toContainText('Peer key synced:', {
      timeout: 10_000,
    });
    const playedAfterReply = await page.evaluate(
      () => (window as unknown as { __playedTxPcm: Float32Array[] }).__playedTxPcm.length,
    );
    expect(playedAfterReply).toBeGreaterThan(playedPreKeyx);

    await guard.assertClean();
    await context.close();
  });

  test('verifies Wave B: Audible Fast -> AUDIBLE_FAST_BANDPASS, 4-slot auto-RX of DT_FASTEST without mode switch, FEC+NACK, 3s VOX tone, and open-sheet UX targets', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const senderPage = await context.newPage();
    const receiverPage = await context.newPage();
    const senderGuard = await attachGuardListeners(senderPage);
    const receiverGuard = await attachGuardListeners(receiverPage);

    await Promise.all([
      senderPage.goto('/', { waitUntil: 'networkidle' }),
      receiverPage.goto('/', { waitUntil: 'networkidle' }),
    ]);

    // 1. Primary modulation bar "Audible Fast" maps to AUDIBLE_FAST_BANDPASS
    await senderPage.getByRole('button', { name: 'Audible Fast', exact: true }).click();
    const senderStatus = await senderPage.evaluate(() => window.__radioLoopback!.getStatus());
    expect(senderStatus.activeProfileId).toBe('AUDIBLE_FAST_BANDPASS');

    // 2. Verify RadioSettingsSheet Wave B controls (3s VOX Calibration Tone, TOT Guard, FEC Parity, Auto-ACK) & UX bounds
    await senderPage.getByRole('button', { name: 'Radio' }).click();
    const sheetBounds = await senderPage.evaluate(() => {
      const voxBtn = Array.from(document.querySelectorAll('dialog[open] button')).find((b) =>
        b.textContent?.includes('3s VOX Calibration Tone'),
      )!;
      const vr = voxBtn.getBoundingClientRect();
      const selects = Array.from(document.querySelectorAll('dialog[open] select')).map((s) => ({
        h: Math.round(s.getBoundingClientRect().height),
        fs: parseFloat(getComputedStyle(s).fontSize),
      }));
      return { voxW: Math.round(vr.width), voxH: Math.round(vr.height), selects };
    });
    expect(sheetBounds.voxW).toBeGreaterThanOrEqual(48);
    expect(sheetBounds.voxH).toBeGreaterThanOrEqual(48);
    expect(sheetBounds.selects.length).toBeGreaterThanOrEqual(5);
    for (const s of sheetBounds.selects) {
      expect(s.h).toBeGreaterThanOrEqual(48);
      expect(s.fs).toBeGreaterThanOrEqual(16);
    }

    // Switch sender to DT_FASTEST + FEC Parity = +1 + TOT Guard = 75s
    await senderPage.getByLabel(/TX modulation profile/i).selectOption('DT_FASTEST');
    await senderPage.getByLabel(/TOT Guard/i).selectOption('75s');
    await senderPage.getByLabel(/FEC Parity/i).selectOption('plus1');

    // Test 3s VOX Calibration Tone via txCaptureHook
    await senderPage.evaluate(() => {
      const cap: Float32Array[] = [];
      (window as unknown as { __voxCap: Float32Array[] }).__voxCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(pcm));
    });
    await senderPage.getByRole('button', { name: '3s VOX Calibration Tone' }).click();
    await expect(senderPage.locator('.brand-status')).toContainText('VOX calibration tone complete', {
      timeout: 10_000,
    });
    const voxLen = await senderPage.evaluate(
      () => (window as unknown as { __voxCap: Float32Array[] }).__voxCap[0]?.length ?? 0,
    );
    expect(voxLen).toBeGreaterThanOrEqual(44_100 * 3);
    await senderPage.getByRole('button', { name: 'Done' }).click();

    // 3. Receiver stays on default AUDIBLE_NORMAL_BANDPASS (NO manual profile switch!)
    const receiverStatus = await receiverPage.evaluate(() => window.__radioLoopback!.getStatus());
    expect(receiverStatus.activeProfileId).toBe('AUDIBLE_NORMAL_BANDPASS');

    // Sync shared code
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    await senderPage.getByRole('button', { name: 'Generate code' }).click();
    await expect(senderPage.locator('.code-readout').first()).toContainText('Active code: SRC-');
    const sharedCode = await senderPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').inputValue();
    await senderPage.getByRole('button', { name: 'Done' }).click();

    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    await receiverPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill(sharedCode);
    await receiverPage.getByRole('button', { name: 'Apply code' }).click();
    await expect(receiverPage.locator('.code-readout').first()).toContainText('Active code: SRC-');
    await receiverPage.getByRole('button', { name: 'Done' }).click();

    // Composer estimate shows (+1 FEC)
    await senderPage.locator('textarea').fill('WAVE B AUTO-RX DT_FASTEST + FEC');
    await expect(senderPage.locator('.tx-estimate')).toContainText('(+1 FEC)');

    await senderPage.evaluate(() => {
      const cap: number[][] = [];
      (window as unknown as { __waveBCap: number[][] }).__waveBCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(Array.from(pcm)));
    });
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (2 ch)', {
      timeout: 20_000,
    });

    // Inject ONLY [pilot, gap, parity] (drop data chunk 0!) into receiverPage (still on AUDIBLE_NORMAL_BANDPASS!)
    // Proves 4-slot DT_FASTEST auto-RX + GF(256) RS parity reconstruction without manual mode switch
    const capB64 = await senderPage.evaluate(() => {
      const arr = (window as unknown as { __waveBCap: number[][] }).__waveBCap;
      return arr.map((nums) => {
        const f32 = new Float32Array(nums);
        const bytes = new Uint8Array(f32.buffer);
        let bin = '';
        for (let off = 0; off < bytes.length; off += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(off, off + 0x8000));
        }
        return btoa(bin);
      });
    });
    expect(capB64.length).toBe(4);
    for (const b64 of [capB64[0]!, capB64[2]!, capB64[3]!]) {
      await receiverPage.evaluate(async (encoded) => {
        const bin = atob(encoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
      }, b64);
    }
    await receiverPage.evaluate(async () => {
      await window.__radioLoopback!.flushRx();
    });

    await expect(receiverPage.locator('.feed-scroll')).toContainText('WAVE B AUTO-RX DT_FASTEST + FEC', {
      timeout: 15_000,
    });

    // 4. Verify selective CTRL_NACK alongside FEC Parity = +1 (K=2 data + M=1 parity = 3 frames)
    await senderPage.evaluate(() => {
      (window as unknown as { __waveBCap: number[][] }).__waveBCap.length = 0;
    });
    const fecNackPayload =
      'FEC-NACK-' +
      Array.from(
        { length: 36 },
        (_, i) =>
          ((i * 73 + 19) % 256).toString(16).padStart(2, '0') +
          String.fromCharCode(65 + (i % 26)) +
          String.fromCharCode(97 + ((i * 5) % 26)),
      ).join('');
    await senderPage.locator('textarea').fill(fecNackPayload);
    await expect(senderPage.locator('.tx-estimate')).toContainText('(+1 FEC)');
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (3 ch)', {
      timeout: 20_000,
    });

    const fecNackCapB64 = await senderPage.evaluate(() => {
      const arr = (window as unknown as { __waveBCap: number[][] }).__waveBCap;
      return arr.map((nums) => {
        const f32 = new Float32Array(nums);
        const bytes = new Uint8Array(f32.buffer);
        let bin = '';
        for (let off = 0; off < bytes.length; off += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(off, off + 0x8000));
        }
        return btoa(bin);
      });
    });
    expect(fecNackCapB64.length).toBe(6); // pilot, data0, gap, data1, gap, parity0

    // Drop data1 ([3]) and parity0 ([5]) -> receiver gets data0 only -> issues CTRL_NACK (totalChunks=2 <= frames.length=3)
    for (const b64 of [fecNackCapB64[0]!, fecNackCapB64[1]!]) {
      await receiverPage.evaluate(async (encoded) => {
        const bin = atob(encoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
      }, b64);
    }
    await receiverPage.evaluate(async () => {
      await window.__radioLoopback!.flushRx();
    });

    const rxProgress = receiverPage.locator('.rx-progress-card');
    await expect(rxProgress).toBeVisible({ timeout: 15_000 });
    await expect(rxProgress).toContainText('Chunk 1 of 2');
    await expect(rxProgress).toContainText('1 missing');

    await receiverPage.evaluate(() => {
      const cap: number[][] = [];
      (window as unknown as { __rxNackCap: number[][] }).__rxNackCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(Array.from(pcm)));
    });
    await rxProgress.getByRole('button', { name: 'Request missing (1)' }).click();
    await expect(receiverPage.locator('.brand-status')).toContainText('TX complete (1 ch)', {
      timeout: 15_000,
    });
    const rxNackB64 = await receiverPage.evaluate(() => {
      const arr = (window as unknown as { __rxNackCap: number[][] }).__rxNackCap;
      return arr.map((nums) => {
        const f32 = new Float32Array(nums);
        const bytes = new Uint8Array(f32.buffer);
        let bin = '';
        for (let off = 0; off < bytes.length; off += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(off, off + 0x8000));
        }
        return btoa(bin);
      });
    });

    await senderPage.evaluate(() => {
      (window as unknown as { __waveBCap: number[][] }).__waveBCap.length = 0;
    });
    for (const b64 of rxNackB64) {
      await senderPage.evaluate(async (encoded) => {
        const bin = atob(encoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
      }, b64);
    }
    await senderPage.evaluate(async () => {
      await window.__radioLoopback!.flushRx();
    });
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (1 ch)', {
      timeout: 15_000,
    });

    const retxB64 = await senderPage.evaluate(() => {
      const arr = (window as unknown as { __waveBCap: number[][] }).__waveBCap;
      return arr.map((nums) => {
        const f32 = new Float32Array(nums);
        const bytes = new Uint8Array(f32.buffer);
        let bin = '';
        for (let off = 0; off < bytes.length; off += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(off, off + 0x8000));
        }
        return btoa(bin);
      });
    });
    for (const b64 of retxB64) {
      await receiverPage.evaluate(async (encoded) => {
        const bin = atob(encoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
      }, b64);
    }
    await receiverPage.evaluate(async () => {
      await window.__radioLoopback!.flushRx();
    });
    await expect(receiverPage.locator('.feed-scroll')).toContainText('FEC-NACK-', {
      timeout: 15_000,
    });

    await senderGuard.assertClean();
    await receiverGuard.assertClean();
    await context.close();
  });

  test('verifies Wave C: Turbo OFDM E2EE loopback with High-Res <= 10 KB photo, Turbo K1 Save/Import .wav, Dual-Engine Auto-RX without mode switch, and offline WASM precache', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      acceptDownloads: true,
    });
    const senderPage = await context.newPage();
    const receiverPage = await context.newPage();
    const senderGuard = await attachGuardListeners(senderPage);
    const receiverGuard = await attachGuardListeners(receiverPage);

    await Promise.all([
      senderPage.goto('/', { waitUntil: 'networkidle' }),
      receiverPage.goto('/', { waitUntil: 'networkidle' }),
    ]);

    // 1. Verify ROBUSTO .wasm binaries are served with application/wasm MIME type
    const wasmHeaders = await senderPage.evaluate(async () => {
      const encRes = await fetch('/wasm/robusto-encoder.wasm');
      const decRes = await fetch('/wasm/robusto-decoder.wasm');
      return {
        encStatus: encRes.status,
        encType: encRes.headers.get('content-type') ?? '',
        decStatus: decRes.status,
        decType: decRes.headers.get('content-type') ?? '',
      };
    });
    expect(wasmHeaders.encStatus).toBe(200);
    expect(wasmHeaders.encType).toContain('application/wasm');
    expect(wasmHeaders.decStatus).toBe(200);
    expect(wasmHeaders.decType).toContain('application/wasm');

    // 2. Select Turbo OFDM in primary modulation bar & verify Turbo K1 in Radio sheet
    await senderPage.getByRole('button', { name: 'Turbo OFDM', exact: true }).click();
    const senderStatus = await senderPage.evaluate(() => window.__radioLoopback!.getStatus());
    expect(senderStatus.activeProfileId).toBe('TURBO_OFDM');

    await senderPage.getByRole('button', { name: 'Radio' }).click();
    await expect(senderPage.getByLabel(/TX modulation profile/i)).toContainText('Turbo K1');
    await senderPage.getByRole('button', { name: 'Done' }).click();

    // 3. Receiver stays on default AUDIBLE_NORMAL_BANDPASS (zero mode switches!)
    const receiverStatus = await receiverPage.evaluate(() => window.__radioLoopback!.getStatus());
    expect(receiverStatus.activeProfileId).toBe('AUDIBLE_NORMAL_BANDPASS');

    // 4. Generate shared peer code on sender (apply on receiver after RX to test lock+unlock)
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    await senderPage.getByRole('button', { name: 'Generate code' }).click();
    await expect(senderPage.locator('.code-readout').first()).toContainText('Active code: SRC-');
    const sharedCode = await senderPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').inputValue();
    await senderPage.getByRole('button', { name: 'Done' }).click();

    // 5. Attach a noisy 320x240 procedural PNG (> 3 KB WebP), then pick the Original <= 32 KB tier.
    // The tier row appears only once a photo is attached.
    const pngBase64 = await senderPage.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d')!;
      const imgData = ctx.createImageData(320, 240);
      let seed = 0x13579bdf;
      for (let i = 0; i < imgData.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const x = ((i >> 2) % 320);
        const y = Math.floor((i >> 2) / 320);
        imgData.data[i] = ((x * 3 + (seed >>> 24)) & 0xff);
        imgData.data[i + 1] = ((y * 5 + ((seed >>> 16) & 0xff)) & 0xff);
        imgData.data[i + 2] = (((x ^ y) * 7 + ((seed >>> 8) & 0xff)) & 0xff);
        imgData.data[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await senderPage.locator('input[type="file"][accept*="image"]').setInputFiles({
      name: 'sector-survey.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngBase64, 'base64'),
    });
    await senderPage.getByRole('button', { name: /^Original/i }).click();
    await expect(senderPage.locator('.attachment-meta')).toContainText('Original | ', { timeout: 15_000 });
    await expect(senderPage.locator('.tx-estimate')).toContainText(/\d+ B \| \d+ ch \| ~\d+\.\d+s/, {
      timeout: 15_000,
    });
    const estText = (await senderPage.locator('.tx-estimate').textContent()) ?? '';
    const estBytesMatch = estText.match(/(\d+)\s+B\s+\|/);
    expect(Number(estBytesMatch?.[1] ?? 0)).toBeGreaterThan(3_000);
    expect(Number(estBytesMatch?.[1] ?? 99_999)).toBeLessThanOrEqual(32_500);

    // 6. Transmit High-Res photo over Turbo OFDM WASM and capture PCM
    await senderPage.evaluate(() => {
      const cap: number[][] = [];
      (window as unknown as { __waveCCap: number[][] }).__waveCCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(Array.from(pcm)));
    });
    // Photo only: text and photo cannot be sent together.
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete', { timeout: 30_000 });

    const waveCCapB64 = await senderPage.evaluate(() => {
      const arr = (window as unknown as { __waveCCap: number[][] }).__waveCCap;
      return arr.map((nums) => {
        const f32 = new Float32Array(nums);
        const bytes = new Uint8Array(f32.buffer);
        let bin = '';
        for (let off = 0; off < bytes.length; off += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(off, off + 0x8000));
        }
        return btoa(bin);
      });
    });
    expect(waveCCapB64.length).toBeGreaterThanOrEqual(2);

    // 7. Inject Turbo OFDM PCM into receiver (still on AUDIBLE_NORMAL_BANDPASS) -> Dual-Engine Auto-RX
    for (const b64 of waveCCapB64) {
      await receiverPage.evaluate(async (encoded) => {
        const bin = atob(encoded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.__radioLoopback!.injectRxPcm(new Float32Array(bytes.buffer));
      }, b64);
    }
    await receiverPage.evaluate(async () => {
      await window.__radioLoopback!.flushRx();
    });

    await expect(receiverPage.locator('.msg-card[data-direction="rx"]')).toHaveCount(1, {
      timeout: 20_000,
    });

    // 8. Unlock received Turbo OFDM message with shared peer code & verify text + High-Res image
    await receiverPage.getByRole('button', { name: 'Keys' }).click();
    await receiverPage.locator('input[placeholder="SRC-XXXX-XXXX-XXXX"]').fill(sharedCode);
    await receiverPage.getByRole('button', { name: 'Apply code' }).click();
    await receiverPage.getByRole('button', { name: 'Done' }).click();

    const rxCard = receiverPage.locator('.msg-card[data-direction="rx"]').first();
    await expect(rxCard).toBeVisible({ timeout: 15_000 });
    const rxImg = rxCard.locator('img');
    await expect(rxImg).toBeVisible({ timeout: 10_000 });
    expect(await rxImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

    // 8b. Select Turbo K1 (QAM16) in RadioSettingsSheet -> TX -> Save .wav -> Import .wav on receiver (still on AUDIBLE_NORMAL_BANDPASS!)
    await senderPage.getByRole('button', { name: 'Radio' }).click();
    await senderPage.getByLabel(/TX modulation profile/i).selectOption('TURBO_K1');
    await senderPage.getByRole('button', { name: 'Done' }).click();
    const k1Status = await senderPage.evaluate(() => window.__radioLoopback!.getStatus());
    expect(k1Status.activeProfileId).toBe('TURBO_K1');

    await senderPage.locator('textarea').fill('TURBO K1 WAV ROUNDTRIP');
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete (1 ch)', {
      timeout: 20_000,
    });

    const k1TxCard = senderPage.locator('.msg-card[data-direction="tx"]').last();
    const k1DownloadPromise = senderPage.waitForEvent('download');
    await k1TxCard.getByRole('button', { name: 'Save .wav' }).click();
    const k1Download = await k1DownloadPromise;
    const k1WavPath = await k1Download.path();
    expect(k1WavPath).not.toBeNull();

    await receiverPage.getByRole('button', { name: 'Radio' }).click();
    await receiverPage.locator('dialog[open] input[type="file"]').setInputFiles(k1WavPath!);
    await expect(receiverPage.locator('dialog[open] [role="status"]')).toContainText('Decoded 1 frame(s)', {
      timeout: 20_000,
    });
    await receiverPage.getByRole('button', { name: 'Done' }).click();
    await expect(receiverPage.locator('.feed-scroll')).toContainText('TURBO K1 WAV ROUNDTRIP', {
      timeout: 15_000,
    });

    // 9. Verify cold-offline reload + { cache: 'no-store' } WASM fetch + offline Turbo OFDM TX->RX
    await senderPage.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    if (!(await senderPage.evaluate(() => Boolean(navigator.serviceWorker.controller)))) {
      await senderPage.reload({ waitUntil: 'networkidle' });
    }
    expect(await senderPage.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await context.setOffline(true);
    await senderPage.reload({ waitUntil: 'domcontentloaded' });
    const offlineWasm = await senderPage.evaluate(async () => {
      const encRes = await fetch('/wasm/robusto-encoder.wasm', { cache: 'no-store' });
      const decRes = await fetch('/wasm/robusto-decoder.wasm', { cache: 'no-store' });
      return {
        hasController: Boolean(navigator.serviceWorker.controller),
        encOk: encRes.ok,
        encBytes: (await encRes.arrayBuffer()).byteLength,
        decOk: decRes.ok,
        decBytes: (await decRes.arrayBuffer()).byteLength,
      };
    });
    expect(offlineWasm.hasController).toBe(true);
    expect(offlineWasm.encOk).toBe(true);
    expect(offlineWasm.encBytes).toBeGreaterThan(50_000);
    expect(offlineWasm.decOk).toBe(true);
    expect(offlineWasm.decBytes).toBeGreaterThan(50_000);

    // Execute cold-offline TURBO_OFDM TX->RX loopback after offline reload
    await senderPage.getByRole('button', { name: 'Keys' }).click();
    await senderPage.getByRole('button', { name: 'Generate code' }).click();
    await expect(senderPage.locator('.code-readout').first()).toContainText('Active code: SRC-');
    await senderPage.getByRole('button', { name: 'Done' }).click();

    await senderPage.getByRole('button', { name: 'Turbo OFDM', exact: true }).click();
    await senderPage.evaluate(() => {
      const cap: number[][] = [];
      (window as unknown as { __coldOfdmCap: number[][] }).__coldOfdmCap = cap;
      window.__radioLoopback!.setTxCaptureHook((pcm) => cap.push(Array.from(pcm)));
    });
    await senderPage.locator('textarea').fill('COLD OFFLINE ROBUSTO OK');
    await senderPage.locator('[data-primary-cta="true"]').click();
    // Choose how to send (encrypted is the default in the transmit sheet)
    await senderPage.locator('dialog[open] [data-mode="encrypted"]').click();
    await expect(senderPage.locator('.brand-status')).toContainText('TX complete', { timeout: 25_000 });

    await senderPage.evaluate(async () => {
      const blocks = (window as unknown as { __coldOfdmCap: number[][] }).__coldOfdmCap;
      for (const arr of blocks) {
        await window.__radioLoopback!.injectRxPcm(new Float32Array(arr));
      }
      await window.__radioLoopback!.flushRx();
    });
    await expect(senderPage.locator('.msg-card[data-direction="rx"]').first()).toContainText(
      'COLD OFFLINE ROBUSTO OK',
      { timeout: 15_000 },
    );

    await senderGuard.assertClean();
    await receiverGuard.assertClean();
    await context.close();
  });

  test('Photo button opens Extreme/Normal/Original compression chooser and triggers native file picker cleanly', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageGuard = await attachGuardListeners(page);

    await page.goto('/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(window.__radioLoopback));

    // Build a textured 320x240 PNG payload in memory
    const pngBase64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d')!;
      const imgData = ctx.createImageData(320, 240);
      let seed = 0x2468ace1;
      for (let i = 0; i < imgData.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const x = ((i >> 2) % 320);
        const y = Math.floor((i >> 2) / 320);
        imgData.data[i] = (x * 7 + (seed >>> 24)) & 0xff;
        imgData.data[i + 1] = (y * 11 + ((seed >>> 16) & 0xff)) & 0xff;
        imgData.data[i + 2] = ((x ^ y) * 13 + ((seed >>> 8) & 0xff)) & 0xff;
        imgData.data[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    const pngBuffer = Buffer.from(pngBase64, 'base64');

    // 1. Clicking Photo opens the modal chooser with all 3 compression options and sets .app-chrome inert
    await page.getByRole('button', { name: 'Choose photo and compression mode' }).click();
    const dialog = page.locator('dialog.tactical-sheet[open]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#photo-mode-title')).toHaveText('Photo compression');
    await expect(dialog.locator('[data-photo-picker-tier="micro"]')).toBeVisible();
    await expect(dialog.locator('[data-photo-picker-tier="detail"]')).toBeVisible();
    await expect(dialog.locator('[data-photo-picker-tier="original"]')).toBeVisible();
    expect(await page.locator('.app-chrome').evaluate((el) => (el as HTMLElement).inert)).toBe(true);

    // 2. Clicking Extreme closes modal, clears inert, and synchronously opens file chooser
    const [extremeChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      dialog.locator('[data-photo-picker-tier="micro"]').click(),
    ]);
    await expect(page.locator('dialog.tactical-sheet[open]')).toHaveCount(0);
    expect(await page.locator('.app-chrome').evaluate((el) => (el as HTMLElement).inert)).toBe(false);
    await extremeChooser.setFiles({
      name: 'patrol-map.png',
      mimeType: 'image/png',
      buffer: pngBuffer,
    });
    await expect(page.locator('.attachment-preview')).toBeVisible();
    await expect(page.locator('[data-budget-tier="micro"]')).toHaveAttribute('aria-pressed', 'true');
    const extremeMeta = (await page.locator('.attachment-meta').textContent()) ?? '';
    expect(extremeMeta).toContain('Extreme | ');
    const extremeBytes = Number(/(\d+)\s+B$/.exec(extremeMeta.trim())?.[1] ?? 9999);
    expect(extremeBytes).toBeLessThanOrEqual(1000);

    // 3. Clicking Photo -> Original triggers file chooser and preserves native 320x240 dimensions
    await page.getByRole('button', { name: 'Choose photo and compression mode' }).click();
    const [originalChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('dialog.tactical-sheet[open] [data-photo-picker-tier="original"]').click(),
    ]);
    await originalChooser.setFiles({
      name: 'patrol-map-full.png',
      mimeType: 'image/png',
      buffer: pngBuffer,
    });
    await expect(page.locator('[data-budget-tier="original"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.attachment-meta')).toContainText('Original | 320x240 ');
    await expect(page.locator('.brand-status')).toContainText('Photo ready (');

    // 4. Inline tier switching works smoothly across Extreme, Normal, Original
    await page.locator('[data-budget-tier="detail"]').click();
    await expect(page.locator('[data-budget-tier="detail"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.attachment-meta')).toContainText('Normal | ');

    await pageGuard.assertClean();
    await context.close();
  });
});
