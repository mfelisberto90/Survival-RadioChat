import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  base64UrlDecode,
  compressPoint,
  decompressPoint,
  deriveMasterKeyPair,
  isOnCurve,
  P256_GX,
  P256_GY,
  P256_N,
  P256_P,
  P256Error,
  parseCompressedPublicKeyHex,
  scalarMult,
  scalarMultBase,
} from '../../src/crypto/p256-math.js';
import {
  CryptoError,
  KeyxOpcode,
  acceptKeyxInitAndCreateReply,
  completeKeyxReply,
  completeKeyxReplyWithSas,
  createKeyxInit,
  createKeyxWrap,
  decryptWithMasterCode,
  decryptWithPeerCode,
  derivePeerIkmKey,
  encryptMessage,
  generatePeerEncryptionCode,
  unwrapKeyxWithMasterCode,
  unwrapKeyxWithPin,
} from '../../src/crypto/webcrypto-e2ee.js';
import { createCryptoWorkerSession } from '../../src/crypto/crypto.worker.js';
import {
  CRYPTO_OVERHEAD_BYTES,
  CRYPTO_V0_OVERHEAD_BYTES,
  CRYPTO_V1_OVERHEAD_BYTES,
  MAX_GGWAVE_FRAME,
  MAX_PLAINTEXT_ENVELOPE_SIZE,
} from '../../src/protocol/constants.js';
import { buildKeyxPacket, chunkPayload, parseChunk, parseKeyxPacket } from '../../src/protocol/chunker.js';
import { decodeEnvelope, encodeEnvelope } from '../../src/protocol/envelope.js';
import { ReassemblyManager } from '../../src/protocol/reassembler.js';

let cachedTestMasterPromise: Promise<{ masterCode: string; masterPublicKeyHex: string }> | null = null;

function stripEnvQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function loadTestMasterKey(): Promise<{ masterCode: string; masterPublicKeyHex: string }> {
  if (cachedTestMasterPromise) return cachedTestMasterPromise;
  cachedTestMasterPromise = (async () => {
    const envPath = path.resolve(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      const raw = fs.readFileSync(envPath, 'utf8');
      let masterCode = '';
      let masterPublicKeyHex = '';
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('MASTER_UNLOCK_CODE=')) {
          masterCode = stripEnvQuotes(trimmed.slice('MASTER_UNLOCK_CODE='.length));
        } else if (trimmed.startsWith('VITE_MASTER_PUBLIC_KEY=')) {
          masterPublicKeyHex = stripEnvQuotes(trimmed.slice('VITE_MASTER_PUBLIC_KEY='.length));
        }
      }
      if (
        masterCode.length >= 16 &&
        !masterCode.startsWith('replace-with-') &&
        /^[0-9a-f]{66}$/i.test(masterPublicKeyHex)
      ) {
        return { masterCode, masterPublicKeyHex: masterPublicKeyHex.toLowerCase() };
      }
    }
    // Clean checkout / CI fallback without .env
    const syntheticMasterCode = 'synthetic-test-master-unlock-code-' + '2026';
    const pair = await deriveMasterKeyPair(syntheticMasterCode);
    return {
      masterCode: syntheticMasterCode,
      masterPublicKeyHex: pair.publicKeyHex,
    };
  })();
  return cachedTestMasterPromise;
}

function makeTestWebP(): Uint8Array {
  const chunkLen = 1500;
  const totalLen = 12 + 8 + chunkLen;
  const bytes = new Uint8Array(totalLen);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const riffSize = totalLen - 8;
  bytes[4] = riffSize & 0xff;
  bytes[5] = (riffSize >> 8) & 0xff;
  bytes[6] = (riffSize >> 16) & 0xff;
  bytes[7] = (riffSize >> 24) & 0xff;
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
  bytes[16] = chunkLen & 0xff;
  bytes[17] = (chunkLen >> 8) & 0xff;
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  bytes[26] = 128; // width 128
  bytes[28] = 96; // height 96
  for (let i = 30; i < bytes.length; i++) {
    bytes[i] = (i * 53) & 0xff;
  }
  return bytes;
}

describe('NIST P-256 pure BigInt math', () => {
  it('validates generator point G, scalar multiplication, and point compression/decompression', () => {
    const g = { x: P256_GX, y: P256_GY };
    expect(isOnCurve(g)).toBe(true);

    for (const k of [1n, 2n, 3n, 42n, P256_N - 1n]) {
      const pt = scalarMultBase(k);
      expect(isOnCurve(pt)).toBe(true);
      const compressed = compressPoint(pt);
      expect(compressed.length).toBe(33);
      expect(compressed[0] === 0x02 || compressed[0] === 0x03).toBe(true);
      const restored = decompressPoint(compressed);
      expect(restored).toEqual(pt);
    }
  });

  it('rejects off-curve points, invalid prefixes, and out-of-range coordinates', () => {
    expect(isOnCurve({ x: 0n, y: 0n })).toBe(false);
    expect(() => decompressPoint(new Uint8Array(32))).toThrow(P256Error);

    const validCompressed = compressPoint(scalarMultBase(7n));
    const badPrefix = validCompressed.slice();
    badPrefix[0] = 0x04;
    expect(() => decompressPoint(badPrefix)).toThrow(P256Error);

    const outOfRangeX = new Uint8Array(33);
    outOfRangeX[0] = 0x02;
    outOfRangeX.fill(0xff, 1);
    expect(() => decompressPoint(outOfRangeX)).toThrow(P256Error);

    // Find an x that is NOT a quadratic residue on P-256
    let rejected = false;
    for (let candidate = 1n; candidate < 50n; candidate++) {
      const testBytes = new Uint8Array(33);
      testBytes[0] = 0x02;
      testBytes[32] = Number(candidate);
      try {
        decompressPoint(testBytes);
      } catch (err) {
        if (err instanceof P256Error) {
          rejected = true;
          break;
        }
      }
    }
    expect(rejected).toBe(true);
    expect(P256_P > P256_N).toBe(true);

    // Degenerate x=0 placeholder key (0200...00) happens to lie on P-256 and MUST be rejected
    expect(() => parseCompressedPublicKeyHex('02' + '00'.repeat(32))).toThrow(P256Error);
    expect(() => parseCompressedPublicKeyHex('03' + '00'.repeat(32))).toThrow(P256Error);
  });

  it('matches .env MASTER_UNLOCK_CODE -> VITE_MASTER_PUBLIC_KEY and OpenSSL prime256v1', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const pair = await deriveMasterKeyPair(masterCode);
    expect(pair.publicKeyHex).toBe(masterPublicKeyHex);

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(pair.d.toString(16).padStart(64, '0'), 'hex'));
    expect(ecdh.getPublicKey('hex', 'compressed')).toBe(masterPublicKeyHex);
  });
});

describe('Dual-Slot Hybrid E2EE & Master Override', () => {
  it('encrypts text + compressed WebP image under v1 (63B overhead) and allows stateless peer decryption + .env Master unlock', async () => {
    expect(CRYPTO_OVERHEAD_BYTES).toBe(63);
    expect(CRYPTO_V1_OVERHEAD_BYTES).toBe(63);
    expect(CRYPTO_V0_OVERHEAD_BYTES).toBe(95);

    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const webp = makeTestWebP();
    const plaintext = await encodeEnvelope({
      text: 'Sector 4 bridge clear. Send medkit.',
      imageBytes: webp,
      unixTimeSec: 1_764_510_000,
    });

    const randomPeerCode = generatePeerEncryptionCode();
    expect(randomPeerCode).toMatch(/^SRC-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const msgId = 0x2026;
    const encrypted = await encryptMessage({
      plaintext,
      msgId,
      masterPublicKeyHex,
      peerCode: randomPeerCode,
    });

    expect(encrypted.blob.length).toBe(plaintext.length + 63);

    // Chunk -> Reassemble round-trip (simulating analog walkie-talkie transmission)
    const frames = chunkPayload(encrypted.blob, msgId);
    const reassembler = new ReassemblyManager();
    for (let i = frames.length - 1; i >= 0; i--) {
      reassembler.ingestChunk(parseChunk(frames[i]!));
    }
    const reassembledBlob = reassembler.assemblePrimary(msgId);
    expect(reassembledBlob).not.toBeNull();

    // 1. Peer with matching code (even lowercase with spaces) decrypts cleanly
    const peerPlain = await decryptWithPeerCode(reassembledBlob!, {
      msgId,
      totalChunks: encrypted.totalChunks,
      peerCode: `  ${randomPeerCode.toLowerCase()}  `,
      masterPublicKeyHex,
    });
    const peerMsg = await decodeEnvelope(peerPlain);
    expect(peerMsg.text).toBe('Sector 4 bridge clear. Send medkit.');
    expect(peerMsg.imageBytes).toEqual(webp);

    // 2. Master holder using ONLY .env MASTER_UNLOCK_CODE unlocks without knowing randomPeerCode
    const masterPlain = await decryptWithMasterCode(reassembledBlob!, {
      msgId,
      totalChunks: encrypted.totalChunks,
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    const masterMsg = await decodeEnvelope(masterPlain);
    expect(masterMsg.text).toBe('Sector 4 bridge clear. Send medkit.');
    expect(masterMsg.imageBytes).toEqual(webp);
  });

  it('rejects legacy v0 (95B overhead) peer blobs by default and decrypts only when allowLegacyV0 is true', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x1990;
    const v0Plaintext = await encodeEnvelope({
      text: 'Legacy v0 payload compatibility',
      unixTimeSec: 1_764_515_000,
      version: 0,
    });

    const v0Encrypted = await encryptMessage({
      plaintext: v0Plaintext,
      msgId,
      masterPublicKeyHex,
      peerCode,
      version: 0,
    });
    expect(v0Encrypted.blob.length).toBe(v0Plaintext.length + CRYPTO_V0_OVERHEAD_BYTES);

    // Default v1-only policy MUST reject legacy v0 peer blobs
    await expect(
      decryptWithPeerCode(v0Encrypted.blob, {
        msgId,
        totalChunks: v0Encrypted.totalChunks,
        peerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    // Explicit opt-in allowLegacyV0: true succeeds even without masterPublicKeyHex
    const peerOut = await decryptWithPeerCode(v0Encrypted.blob, {
      msgId,
      totalChunks: v0Encrypted.totalChunks,
      peerCode,
      allowLegacyV0: true,
    });
    expect((await decodeEnvelope(peerOut)).text).toBe('Legacy v0 payload compatibility');

    // v0 master decryption succeeds via auto-detection
    const masterOut = await decryptWithMasterCode(v0Encrypted.blob, {
      msgId,
      totalChunks: v0Encrypted.totalChunks,
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    expect((await decodeEnvelope(masterOut)).text).toBe('Legacy v0 payload compatibility');

    // Also verify v0 KEYX_WRAP rejects by default and succeeds with allowLegacyV0: true
    const v0Wrap = await createKeyxWrap({
      dispatchedPeerCode: peerCode,
      channelPin: 'OLD-PIN-1',
      masterPublicKeyHex,
      msgId: 404,
      version: 0,
    });
    await expect(
      unwrapKeyxWithPin(v0Wrap, { channelPin: 'OLD-PIN-1', msgId: 404 }),
    ).rejects.toThrow(CryptoError);
    expect(
      await unwrapKeyxWithPin(v0Wrap, {
        channelPin: 'OLD-PIN-1',
        msgId: 404,
        allowLegacyV0: true,
      }),
    ).toBe(peerCode);
    expect(
      await unwrapKeyxWithMasterCode(v0Wrap, {
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
        msgId: 404,
      }),
    ).toBe(peerCode);
  });

  it('unlocks arbitrary messages from multiple users using .env Master Code', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const messages = [
      { code: generatePeerEncryptionCode(), msgId: 101, text: 'Alpha team check-in' },
      { code: generatePeerEncryptionCode(), msgId: 202, text: 'Bravo fuel depot empty' },
      { code: 'custom-field-pass-99', msgId: 303, text: 'Charlie water filter ready' },
    ];

    for (const item of messages) {
      const env = await encodeEnvelope({ text: item.text, unixTimeSec: 1_764_520_000 });
      const enc = await encryptMessage({
        plaintext: env,
        msgId: item.msgId,
        masterPublicKeyHex,
        peerCode: item.code,
      });

      const masterDecrypted = await decryptWithMasterCode(enc.blob, {
        msgId: item.msgId,
        totalChunks: enc.totalChunks,
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
      });
      expect((await decodeEnvelope(masterDecrypted)).text).toBe(item.text);
    }
  });

  it('rejects wrong peer code, wrong master code, and AAD/blob bit-flips cleanly', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const plaintext = await encodeEnvelope({ text: 'Confidential coordinates', unixTimeSec: 1_764_530_000 });
    const peerCode = generatePeerEncryptionCode();
    const wrongPeerCode = generatePeerEncryptionCode();
    const msgId = 777;

    const enc = await encryptMessage({
      plaintext,
      msgId,
      masterPublicKeyHex,
      peerCode,
    });

    await expect(
      decryptWithPeerCode(enc.blob, {
        msgId,
        totalChunks: enc.totalChunks,
        peerCode: wrongPeerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    await expect(
      decryptWithMasterCode(enc.blob, {
        msgId,
        totalChunks: enc.totalChunks,
        masterCode: 'wrong-master-code-that-must-fail-curve-check',
        expectedMasterPubHex: masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    // Wrong AAD (msgId or totalChunks tampered, or out-of-range uint16/uint8 truncation attempt)
    await expect(
      decryptWithPeerCode(enc.blob, {
        msgId: msgId + 1,
        totalChunks: enc.totalChunks,
        peerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    await expect(
      decryptWithPeerCode(enc.blob, {
        msgId: msgId + 65536,
        totalChunks: enc.totalChunks,
        peerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    await expect(
      decryptWithPeerCode(enc.blob, {
        msgId,
        totalChunks: enc.totalChunks + 256,
        peerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    await expect(
      decryptWithMasterCode(enc.blob, {
        msgId,
        totalChunks: enc.totalChunks + 1,
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    // Flip 1 bit in IV, EPH_PUB, CODE_TAG, ciphertext, and GCM_TAG
    for (const byteOffset of [0, 13, 45, 48, enc.blob.length - 1]) {
      const tampered = enc.blob.slice();
      tampered[byteOffset] = tampered[byteOffset]! ^ 0x01;
      await expect(
        decryptWithPeerCode(tampered, {
          msgId,
          totalChunks: enc.totalChunks,
          peerCode,
          masterPublicKeyHex,
        }),
      ).rejects.toThrow(CryptoError);

      await expect(
        decryptWithMasterCode(tampered, {
          msgId,
          totalChunks: enc.totalChunks,
          masterCode,
          expectedMasterPubHex: masterPublicKeyHex,
        }),
      ).rejects.toThrow(CryptoError);
    }
  });
});

describe('Over-the-Air Encryption Code Exchange (KEYX_INIT / KEYX_REPLY / KEYX_WRAP)', () => {
  it('performs ephemeral ECDH handshake over <= 78B frames and agrees on identical SRC code', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();

    // Radio A initiates
    const init = await createKeyxInit();
    const initFrame = buildKeyxPacket(10, init.packet);
    expect(initFrame.length).toBeLessThanOrEqual(78);

    // Radio B receives CTRL_KEYX frame, derives code & replies
    const parsedInit = parseKeyxPacket(parseChunk(initFrame));
    const reply = await acceptKeyxInitAndCreateReply(parsedInit.keyxPayload);
    const replyFrame = buildKeyxPacket(11, reply.packet);
    expect(replyFrame.length).toBeLessThanOrEqual(78);

    // Radio A receives CTRL_KEYX reply and derives identical code
    const parsedReply = parseKeyxPacket(parseChunk(replyFrame));
    const codeA = await completeKeyxReply(parsedReply.keyxPayload, init);
    expect(codeA).toBe(reply.peerCode);
    expect(codeA).toMatch(/^SRC-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    // Tampered confirmation MAC must fail
    const badReply = parsedReply.keyxPayload.slice();
    badReply[badReply.length - 1] = badReply[badReply.length - 1]! ^ 0xff;
    await expect(completeKeyxReply(badReply, init)).rejects.toThrow(CryptoError);

    // Encrypt with negotiated code -> Radio B & Master Code both decrypt
    const env = await encodeEnvelope({ text: 'Negotiated over audio', unixTimeSec: 1_764_540_000 });
    const enc = await encryptMessage({
      plaintext: env,
      msgId: 12,
      masterPublicKeyHex,
      peerCode: codeA,
    });
    const peerDec = await decryptWithPeerCode(enc.blob, {
      msgId: 12,
      totalChunks: enc.totalChunks,
      peerCode: reply.peerCode,
      masterPublicKeyHex,
    });
    expect((await decodeEnvelope(peerDec)).text).toBe('Negotiated over audio');

    const masterDec = await decryptWithMasterCode(enc.blob, {
      msgId: 12,
      totalChunks: enc.totalChunks,
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    expect((await decodeEnvelope(masterDec)).text).toBe('Negotiated over audio');
  });

  it('dispatches a per-message encryption code in a single <= 140B KEYX_WRAP frame with Master escrow', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const dispatchedCode = generatePeerEncryptionCode();
    const channelPin = 'CHANNEL-7-ALPHA';
    const keyxMsgId = 9001;

    const wrapPacket = await createKeyxWrap({
      dispatchedPeerCode: dispatchedCode,
      channelPin,
      masterPublicKeyHex,
      msgId: keyxMsgId,
    });
    const wrapFrame = buildKeyxPacket(keyxMsgId, wrapPacket);
    expect(wrapFrame.length).toBeLessThanOrEqual(MAX_GGWAVE_FRAME);

    const parsed = parseKeyxPacket(parseChunk(wrapFrame));
    const recoveredByPin = await unwrapKeyxWithPin(parsed.keyxPayload, {
      channelPin,
      msgId: keyxMsgId,
      masterPublicKeyHex,
    });
    expect(recoveredByPin).toBe(dispatchedCode);

    const recoveredByMaster = await unwrapKeyxWithMasterCode(parsed.keyxPayload, {
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
      msgId: keyxMsgId,
    });
    expect(recoveredByMaster).toBe(dispatchedCode);

    await expect(
      unwrapKeyxWithPin(parsed.keyxPayload, {
        channelPin: 'WRONG-PIN',
        msgId: keyxMsgId,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);
  });
});

describe('Crypto Worker volatile RAM session & zeroize', () => {
  it('caches non-extractable keys in RAM, encrypts/decrypts, and wipes all access on zeroize()', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const workerA = createCryptoWorkerSession();
    const workerB = createCryptoWorkerSession();

    // Handshake via workers
    const initRes = await workerA.handleRequest({ id: '1', op: 'keyxInit' });
    expect(initRes.ok).toBe(true);
    const initPacket = (initRes as { ok: true; result: { packet: Uint8Array } }).result.packet;

    const acceptRes = await workerB.handleRequest({ id: '2', op: 'keyxAccept', initPacket });
    expect(acceptRes.ok).toBe(true);
    const acceptResult = (acceptRes as {
      ok: true;
      result: { packet: Uint8Array; peerCode: string };
    }).result;

    const completeRes = await workerA.handleRequest({
      id: '3',
      op: 'keyxComplete',
      replyPacket: acceptResult.packet,
    });
    expect(completeRes.ok).toBe(true);
    expect((completeRes as { ok: true; result: { peerCode: string } }).result.peerCode).toBe(
      acceptResult.peerCode,
    );

    // Worker A encrypts with volatile cached peer key
    const env = await encodeEnvelope({ text: 'Worker RAM session test', unixTimeSec: 1_764_550_000 });
    const encRes = await workerA.handleRequest({
      id: '4',
      op: 'encrypt',
      plaintext: env,
      msgId: 55,
      masterPublicKeyHex,
    });
    expect(encRes.ok).toBe(true);
    const encData = (encRes as {
      ok: true;
      result: { blob: Uint8Array; msgId: number; totalChunks: number };
    }).result;

    // Worker B decrypts with volatile cached peer key
    const decRes = await workerB.handleRequest({
      id: '5',
      op: 'decryptPeer',
      blob: encData.blob,
      msgId: 55,
      totalChunks: encData.totalChunks,
      masterPublicKeyHex,
    });
    expect(decRes.ok).toBe(true);
    const decPlain = (decRes as { ok: true; result: { plaintext: Uint8Array } }).result.plaintext;
    expect((await decodeEnvelope(decPlain)).text).toBe('Worker RAM session test');

    // Unlock Master on workerC & decrypt
    const workerC = createCryptoWorkerSession();
    const unlockRes = await workerC.handleRequest({
      id: '6',
      op: 'unlockMasterCode',
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    expect(unlockRes.ok).toBe(true);

    const masterDecRes = await workerC.handleRequest({
      id: '7',
      op: 'decryptMaster',
      blob: encData.blob,
      msgId: 55,
      totalChunks: encData.totalChunks,
    });
    expect(masterDecRes.ok).toBe(true);

    // Zeroize wipes volatile keys
    await workerC.handleRequest({ id: '8', op: 'zeroize' });
    const afterWipe = await workerC.handleRequest({
      id: '9',
      op: 'decryptMaster',
      blob: encData.blob,
      msgId: 55,
      totalChunks: encData.totalChunks,
    });
    expect(afterWipe.ok).toBe(false);
    expect((afterWipe as { ok: false; code?: string }).code).toBe('MASTER_LOCKED');

    const statusRes = await workerC.handleRequest({ id: '10', op: 'status' });
    expect(statusRes.ok).toBe(true);
    expect((statusRes as { ok: true; result: unknown }).result).toEqual({
      peerCodeLoaded: false,
      masterUnlocked: false,
      pendingKeyx: false,
    });

    // Worker KEYX_WRAP dispatch + PIN unwrap + Master RAM-key unwrap
    const dispatchedCode = generatePeerEncryptionCode();
    const wrapRes = await workerA.handleRequest({
      id: '11',
      op: 'keyxWrap',
      dispatchedPeerCode: dispatchedCode,
      channelPin: 'PIN-88-CHARLIE',
      masterPublicKeyHex,
      msgId: 91,
    });
    expect(wrapRes.ok).toBe(true);
    const wrapPacket = (wrapRes as { ok: true; result: { packet: Uint8Array } }).result.packet;

    const pinUnwrapRes = await workerB.handleRequest({
      id: '12',
      op: 'keyxUnwrapPin',
      wrapPacket,
      channelPin: 'PIN-88-CHARLIE',
      msgId: 91,
      setAsActivePeerCode: true,
      masterPublicKeyHex,
    });
    expect(pinUnwrapRes.ok).toBe(true);
    expect((pinUnwrapRes as { ok: true; result: { peerCode: string } }).result.peerCode).toBe(
      dispatchedCode,
    );

    // Re-unlock workerC Master & unwrap KEYX_WRAP without knowing channelPin
    await workerC.handleRequest({
      id: '13',
      op: 'unlockMasterCode',
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    const masterUnwrapRes = await workerC.handleRequest({
      id: '14',
      op: 'keyxUnwrapMaster',
      wrapPacket,
      msgId: 91,
    });
    expect(masterUnwrapRes.ok).toBe(true);
    expect((masterUnwrapRes as { ok: true; result: { peerCode: string } }).result.peerCode).toBe(
      dispatchedCode,
    );
  });

  it('prevents Zeroize-vs-PBKDF2 and Zeroize-vs-KEYX async races via sessionEpoch & FIFO queue', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const worker = createCryptoWorkerSession();

    // Launch slow 600k PBKDF2 calls without awaiting, then immediately zeroize
    const unlockPromise = worker.handleRequest({
      id: 'race-unlock',
      op: 'unlockMasterCode',
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    const peerPromise = worker.handleRequest({
      id: 'race-peer',
      op: 'setPeerCode',
      peerCode: 'SRC-ABCD-EFGH-JKLM',
      masterPublicKeyHex,
    });
    const zeroizeRes = await worker.handleRequest({ id: 'race-zero', op: 'zeroize' });
    expect(zeroizeRes.ok).toBe(true);

    const [unlockRes, peerRes] = await Promise.all([unlockPromise, peerPromise]);
    expect(unlockRes.ok).toBe(false);
    expect((unlockRes as { ok: false; code?: string }).code).toBe('SESSION_ZEROIZED');
    expect(peerRes.ok).toBe(false);
    expect((peerRes as { ok: false; code?: string }).code).toBe('SESSION_ZEROIZED');

    const statusAfterRace = await worker.handleRequest({ id: 'race-status', op: 'status' });
    expect((statusAfterRace as { ok: true; result: unknown }).result).toEqual({
      peerCodeLoaded: false,
      masterUnlocked: false,
      pendingKeyx: false,
    });

    // Zeroize mid-flight during keyxComplete must not throw TypeError or re-hydrate activePeerIkmKey
    const responder = createCryptoWorkerSession();
    const initRes = await worker.handleRequest({ id: 'k-init', op: 'keyxInit' });
    expect(initRes.ok).toBe(true);
    const initPacket = (initRes as { ok: true; result: { packet: Uint8Array } }).result.packet;
    const acceptRes = await responder.handleRequest({ id: 'k-accept', op: 'keyxAccept', initPacket });
    expect(acceptRes.ok).toBe(true);
    const replyPacket = (acceptRes as { ok: true; result: { packet: Uint8Array } }).result.packet;

    const completePromise = worker.handleRequest({ id: 'k-complete', op: 'keyxComplete', replyPacket });
    await worker.handleRequest({ id: 'k-zero', op: 'zeroize' });
    const completeAfterZero = await completePromise;
    expect(completeAfterZero.ok).toBe(false);
    expect((completeAfterZero as { ok: false; code?: string }).code).toBe('SESSION_ZEROIZED');

    const statusAfterKeyxZero = await worker.handleRequest({ id: 'k-status', op: 'status' });
    expect((statusAfterKeyxZero as { ok: true; result: unknown }).result).toEqual({
      peerCodeLoaded: false,
      masterUnlocked: false,
      pendingKeyx: false,
    });
  });

  it('validates masterPublicKeyHex before caching and supports setPeerCode with optional masterPublicKeyHex', async () => {
    const { masterPublicKeyHex } = await loadTestMasterKey();
    const worker = createCryptoWorkerSession();
    const code = generatePeerEncryptionCode();

    await worker.handleRequest({
      id: 'sp-1',
      op: 'setPeerCode',
      peerCode: code,
      masterPublicKeyHex,
    });

    const env = await encodeEnvelope({ text: 'Receiver-only cached master pub', unixTimeSec: 1_764_560_000 });
    const enc = await encryptMessage({
      plaintext: env,
      msgId: 314,
      masterPublicKeyHex,
      peerCode: code,
    });

    // Invalid masterPublicKeyHex on encrypt MUST fail without poisoning cached masterPublicKeyHex
    const badEnc = await worker.handleRequest({
      id: 'bad-enc',
      op: 'encrypt',
      plaintext: env,
      msgId: 315,
      masterPublicKeyHex: '02' + '00'.repeat(32),
    });
    expect(badEnc.ok).toBe(false);

    // decryptPeer without repeating masterPublicKeyHex still uses valid cached masterPublicKeyHex
    const decRes = await worker.handleRequest({
      id: 'rx-1',
      op: 'decryptPeer',
      blob: enc.blob,
      msgId: 314,
      totalChunks: enc.totalChunks,
    });
    expect(decRes.ok).toBe(true);
    const plain = (decRes as { ok: true; result: { plaintext: Uint8Array } }).result.plaintext;
    expect((await decodeEnvelope(plain)).text).toBe('Receiver-only cached master pub');
  });

  it('rejects rogue unescrowed v0 Master Escrow downgrade by default in webcrypto and worker', async () => {
    const { masterPublicKeyHex } = await loadTestMasterKey();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x4242;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const roguePoint = compressPoint(scalarMultBase(1234567n));

    // Craft a rogue v0 blob with dummy ephPub and random CEK XOR kPeer (cannot be decrypted by Master)
    const peerIkmKey = await derivePeerIkmKey(peerCode);
    const kPeerBits = await globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: iv,
        info: new Uint8Array([
          ...new TextEncoder().encode('SRCv1-PEER'),
          (msgId >> 8) & 0xff,
          msgId & 0xff,
        ]),
      },
      peerIkmKey,
      256,
    );
    const tagBits = await globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: iv,
        info: new Uint8Array([
          ...new TextEncoder().encode('SRCv1-TAG'),
          (msgId >> 8) & 0xff,
          msgId & 0xff,
        ]),
      },
      peerIkmKey,
      16,
    );
    const kPeer = new Uint8Array(kPeerBits);
    const codeTag = new Uint8Array(tagBits);
    const rogueCek = crypto.getRandomValues(new Uint8Array(32));
    const wPeer = new Uint8Array(32);
    for (let i = 0; i < 32; i++) wPeer[i] = rogueCek[i]! ^ kPeer[i]!;

    const aad = new Uint8Array(82);
    new DataView(aad.buffer).setUint16(0, msgId, false);
    aad[2] = 1;
    aad.set(iv, 3);
    aad.set(roguePoint, 3 + 12);
    aad.set(wPeer, 3 + 12 + 33);
    aad.set(codeTag, 3 + 12 + 33 + 32);

    const aesKey = await globalThis.crypto.subtle.importKey(
      'raw',
      rogueCek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const roguePlain = await encodeEnvelope({ text: 'Escrow bypass attempt', unixTimeSec: 1_764_570_000, version: 0 });
    const ctBuf = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      aesKey,
      new Uint8Array(roguePlain),
    );
    const rogueBlob = new Uint8Array(79 + ctBuf.byteLength);
    rogueBlob.set(iv, 0);
    rogueBlob.set(roguePoint, 12);
    rogueBlob.set(wPeer, 45);
    rogueBlob.set(codeTag, 77);
    rogueBlob.set(new Uint8Array(ctBuf), 79);

    await expect(
      decryptWithPeerCode(rogueBlob, {
        msgId,
        totalChunks: 1,
        peerCode,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    const worker = createCryptoWorkerSession();
    await worker.handleRequest({ id: 'v0-1', op: 'setPeerCode', peerCode, masterPublicKeyHex });
    const blocked = await worker.handleRequest({
      id: 'v0-2',
      op: 'decryptPeer',
      blob: rogueBlob,
      msgId,
      totalChunks: 1,
    });
    expect(blocked.ok).toBe(false);

    const optedIn = await worker.handleRequest({
      id: 'v0-3',
      op: 'decryptPeer',
      blob: rogueBlob,
      msgId,
      totalChunks: 1,
      allowLegacyV0: true,
    });
    expect(optedIn.ok).toBe(true);
    expect((await decodeEnvelope((optedIn as { ok: true; result: { plaintext: Uint8Array } }).result.plaintext)).text).toBe(
      'Escrow bypass attempt',
    );
  });

  it('enforces KEYX_WRAP domain separation, worker LRU replay rejection, SAS codes, and overwrite guards', async () => {
    const { masterCode, masterPublicKeyHex } = await loadTestMasterKey();
    const channelPin = 'CHANNEL-PIN-99';
    const dispatchedCode = generatePeerEncryptionCode();
    const msgId = 707;

    // 1. Cross-context domain separation: normal 1-chunk DATA_CHUNK cannot be unwrapped as KEYX_WRAP
    const fakeWrapPlain = new TextEncoder().encode(dispatchedCode);
    const normalEnc = await encryptMessage({
      plaintext: fakeWrapPlain,
      msgId,
      masterPublicKeyHex,
      peerCode: channelPin,
      totalChunksOverride: 1,
    });
    const confusedWrap = new Uint8Array(1 + normalEnc.blob.length);
    confusedWrap[0] = KeyxOpcode.KEYX_WRAP;
    confusedWrap.set(normalEnc.blob, 1);

    await expect(
      unwrapKeyxWithPin(confusedWrap, { channelPin, msgId, masterPublicKeyHex }),
    ).rejects.toThrow(CryptoError);
    await expect(
      unwrapKeyxWithMasterCode(confusedWrap, {
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
        msgId,
      }),
    ).rejects.toThrow(CryptoError);

    // Conversely, KEYX_WRAP inner blob cannot be decrypted as a DATA_CHUNK message
    const realWrap = await createKeyxWrap({
      dispatchedPeerCode: dispatchedCode,
      channelPin,
      masterPublicKeyHex,
      msgId,
    });
    await expect(
      decryptWithPeerCode(realWrap.subarray(1), {
        msgId,
        totalChunks: 1,
        peerCode: channelPin,
        masterPublicKeyHex,
      }),
    ).rejects.toThrow(CryptoError);

    // 2. Worker replay cache: failed wrong-PIN attempt must NOT poison replay cache; replay after success MUST fail
    const workerB = createCryptoWorkerSession();
    const badPinRes = await workerB.handleRequest({
      id: 'w-bad',
      op: 'keyxUnwrapPin',
      wrapPacket: realWrap,
      channelPin: 'WRONG-PIN',
      msgId,
      masterPublicKeyHex,
    });
    expect(badPinRes.ok).toBe(false);

    const firstUnwrap = await workerB.handleRequest({
      id: 'w-ok',
      op: 'keyxUnwrapPin',
      wrapPacket: realWrap,
      channelPin,
      msgId,
      setAsActivePeerCode: true,
      masterPublicKeyHex,
    });
    expect(firstUnwrap.ok).toBe(true);

    const replayedUnwrap = await workerB.handleRequest({
      id: 'w-replay',
      op: 'keyxUnwrapPin',
      wrapPacket: realWrap,
      channelPin,
      msgId,
      setAsActivePeerCode: true,
      masterPublicKeyHex,
    });
    expect(replayedUnwrap.ok).toBe(false);
    expect((replayedUnwrap as { ok: false; code?: string }).code).toBe('INVALID_KEYX');

    // 3. KEYX SAS verification code + allowOverwrite / requireConfirm guards
    const workerA = createCryptoWorkerSession();
    await workerA.handleRequest({
      id: 's-a',
      op: 'setPeerCode',
      peerCode: generatePeerEncryptionCode(),
    });
    const initA = await workerA.handleRequest({ id: 'ka-1', op: 'keyxInit' });
    const initPkt = (initA as { ok: true; result: { packet: Uint8Array } }).result.packet;

    // workerB already has activePeerIkmKey from firstUnwrap; silent overwrite MUST be rejected
    const hijackBlocked = await workerB.handleRequest({
      id: 'kb-block',
      op: 'keyxAccept',
      initPacket: initPkt,
    });
    expect(hijackBlocked.ok).toBe(false);
    expect((hijackBlocked as { ok: false; code?: string }).code).toBe('INVALID_KEYX');

    // With requireConfirm: true, workerB stages key and returns 6-char SAS without overwriting active key yet
    const stagedAccept = await workerB.handleRequest({
      id: 'kb-stage',
      op: 'keyxAccept',
      initPacket: initPkt,
      requireConfirm: true,
    });
    expect(stagedAccept.ok).toBe(true);
    const stagedResult = (stagedAccept as {
      ok: true;
      result: { packet: Uint8Array; peerCode: string; sasCode: string; pendingConfirm?: boolean };
    }).result;
    expect(stagedResult.sasCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(stagedResult.pendingConfirm).toBe(true);

    // Direct function check for completeKeyxReplyWithSas
    const directInit = await createKeyxInit();
    const directReply = await acceptKeyxInitAndCreateReply(directInit.packet);
    const directCompleted = await completeKeyxReplyWithSas(directReply.packet, directInit);
    expect(directCompleted.sasCode).toBe(directReply.sasCode);
    expect(directCompleted.sasCode).toMatch(/^[A-Z2-9]{6}$/);

    // workerA completes with allowOverwrite: true and gets identical SAS
    const completeA = await workerA.handleRequest({
      id: 'ka-2',
      op: 'keyxComplete',
      replyPacket: stagedResult.packet,
      allowOverwrite: true,
    });
    expect(completeA.ok).toBe(true);
    const completeResult = (completeA as {
      ok: true;
      result: { peerCode: string; sasCode: string };
    }).result;
    expect(completeResult.sasCode).toBe(stagedResult.sasCode);

    // Wrong SAS in keyxConfirm fails; matching SAS confirms and activates
    const wrongConfirm = await workerB.handleRequest({
      id: 'kb-bad-sas',
      op: 'keyxConfirm',
      sasCode: 'AAAAAA',
    });
    expect(wrongConfirm.ok).toBe(false);

    const goodConfirm = await workerB.handleRequest({
      id: 'kb-ok-sas',
      op: 'keyxConfirm',
      sasCode: stagedResult.sasCode,
    });
    expect(goodConfirm.ok).toBe(true);
  });

  it('enforces scalarMult blinding invariants, scalar range checks, and MAX_PLAINTEXT_ENVELOPE_SIZE cap', async () => {
    const { masterPublicKeyHex } = await loadTestMasterKey();
    const g = { x: P256_GX, y: P256_GY };

    // Out-of-range scalars must throw P256Error
    expect(() => scalarMult(0n, g)).toThrow(P256Error);
    expect(() => scalarMult(-1n, g)).toThrow(P256Error);
    expect(() => scalarMult(P256_N, g)).toThrow(P256Error);
    expect(() => scalarMult(P256_N + 1n, g)).toThrow(P256Error);
    expect(() => base64UrlDecode('***invalid***')).toThrow(P256Error);

    // Repeated calls with 128-bit random blinding must match OpenSSL prime256v1 identically
    const testScalars = [1n, 2n, 42n, P256_N - 1n, 0x7f123456789abcdef0123456789abcdefn];
    for (const k of testScalars) {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.setPrivateKey(Buffer.from(k.toString(16).padStart(64, '0'), 'hex'));
      const expectedHex = ecdh.getPublicKey('hex', 'compressed');
      for (let trial = 0; trial < 5; trial++) {
        const pt = scalarMult(k, g);
        expect(Buffer.from(compressPoint(pt)).toString('hex')).toBe(expectedHex);
      }
    }

    // totalChunksOverride must NOT bypass MAX_PLAINTEXT_ENVELOPE_SIZE validation
    const oversized = new Uint8Array(MAX_PLAINTEXT_ENVELOPE_SIZE + 1);
    await expect(
      encryptMessage({
        plaintext: oversized,
        msgId: 1,
        masterPublicKeyHex,
        peerCode: 'SRC-ABCD-EFGH-JKLM',
        totalChunksOverride: 1,
      }),
    ).rejects.toThrow(CryptoError);
  });
});
