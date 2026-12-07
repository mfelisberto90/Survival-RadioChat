import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AudioGainProfile, applyTxConditioning } from '../../src/audio/audio-engine.js';
import {
  RX_BANDPASS_HIGH_HZ,
  RX_BANDPASS_LOW_HZ,
  ROBUSTO_RX_BANDPASS_HIGH_HZ,
  ROBUSTO_RX_BANDPASS_LOW_HZ,
  RxBandpassFilter,
  createDspWorkerSession,
} from '../../src/audio/dsp.worker.js';
import {
  generateSilence,
  resamplePcmWindowedSinc,
  synthesizeWakePilot,
} from '../../src/audio/ggwave-codec.js';
import {
  ROBUSTO_DECODER_MAX_LINEAR_MEM_BYTES,
  RobustoCodec,
  detectWasmSimd128,
  getRobustoWasmModule,
  resetRobustoWasmCachesForTests,
  resolveRobustoWasmUrl,
} from '../../src/audio/robusto-codec.js';
import { deriveMasterKeyPair } from '../../src/crypto/p256-math.js';
import {
  computeParityChunkCount,
  estimateBlobTransmissionDuration,
  estimateFrameDuration,
  pickRobustoModeForFrame,
} from '../../src/audio/tx-time-estimator.js';
import { encodeWavPcm16, parseWavPcm } from '../../src/audio/wav-file.js';
import {
  decryptWithMasterCode,
  decryptWithPeerCode,
  encryptMessage,
  generatePeerEncryptionCode,
} from '../../src/crypto/webcrypto-e2ee.js';
import {
  PHOTO_BUDGET_BYTES,
  PhotoBudgetTier,
  compressImageForRadio,
  computeDimensionTiers,
  type ImageCompressionBackend,
} from '../../src/media/image-compressor.js';
import {
  CHUNK_HEADER_SIZE,
  CRYPTO_V1_OVERHEAD_BYTES,
  PacketType,
  ROBUSTO_K1_CHUNK_DATA,
  ROBUSTO_MAX_FRAME,
  ROBUSTO_OFDM_CHUNK_DATA,
  RadioProfileId,
} from '../../src/protocol/constants.js';
import {
  buildAckPacket,
  buildKeyxPacket,
  buildNackPacket,
  chunkPayload,
  parseAckPacket,
  parseChunk,
  parseKeyxPacket,
  parseNackPacket,
} from '../../src/protocol/chunker.js';
import { ImageFormat, decodeEnvelope, encodeEnvelope } from '../../src/protocol/envelope.js';
import { ReassemblyManager } from '../../src/protocol/reassembler.js';
import {
  ROBUSTO_L2_HEADER_SIZE,
  ROBUSTO_L2_MAX_PAYLOAD,
  RobustoFramingError,
  packRobustoL2Frame,
  unpackRobustoL2Frame,
} from '../../src/protocol/robusto-framing.js';

async function loadEnvFromRepo(): Promise<{ masterCode: string; masterPublicKeyHex: string }> {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    let masterCode = '';
    let masterPublicKeyHex = '';
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('MASTER_UNLOCK_CODE=')) {
        masterCode = trimmed.slice('MASTER_UNLOCK_CODE='.length).trim();
      } else if (trimmed.startsWith('VITE_MASTER_PUBLIC_KEY=')) {
        masterPublicKeyHex = trimmed.slice('VITE_MASTER_PUBLIC_KEY='.length).trim();
      }
    }
    if (masterCode && masterPublicKeyHex) {
      return { masterCode, masterPublicKeyHex };
    }
  }
  const syntheticMaster = 'SYNTHETIC-TEST-MASTER-CODE-01';
  const derived = await deriveMasterKeyPair(syntheticMaster);
  return {
    masterCode: syntheticMaster,
    masterPublicKeyHex: derived.publicKeyHex,
  };
}

function shiftAudioFrequencyHz(
  input: Float32Array,
  sampleRate: number,
  shiftHz: number,
): Float32Array {
  const half = 64;
  const tapCount = half * 2 + 1;
  const h = new Float32Array(tapCount);
  for (let i = 0; i < tapCount; i++) {
    const k = i - half;
    if (k !== 0 && Math.abs(k) % 2 === 1) {
      const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (tapCount - 1));
      h[i] = (2 / (Math.PI * k)) * window;
    }
  }
  const out = new Float32Array(input.length);
  const wShift = (2 * Math.PI * shiftHz) / sampleRate;
  for (let n = 0; n < input.length; n++) {
    const reIdx = n - half;
    const zRe = reIdx >= 0 && reIdx < input.length ? input[reIdx]! : 0;
    let zIm = 0;
    for (let j = 1; j < tapCount; j += 2) {
      const idx = n - j;
      if (idx >= 0 && idx < input.length) {
        zIm += h[j]! * input[idx]!;
      }
    }
    const phase = wShift * n;
    out[n] = zRe * Math.cos(phase) - zIm * Math.sin(phase);
  }
  return out;
}

function concatPcm(parts: readonly Float32Array[]): Float32Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Float32Array(len);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function makeFakeWebPBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(Math.max(32, size));
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  const riffSize = bytes.length - 8;
  bytes[4] = riffSize & 0xff;
  bytes[5] = (riffSize >> 8) & 0xff;
  bytes[6] = (riffSize >> 16) & 0xff;
  bytes[7] = (riffSize >> 24) & 0xff;
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x20], 12);
  const chunkSize = bytes.length - 20;
  bytes[16] = chunkSize & 0xff;
  bytes[17] = (chunkSize >> 8) & 0xff;
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  bytes[26] = 64;
  bytes[27] = 1; // 320 px
  bytes[28] = 240;
  bytes[29] = 0; // 240 px
  for (let i = 30; i < bytes.length; i++) {
    bytes[i] = (i * 37 + 11) & 0xff;
  }
  return bytes;
}

function applyBiquad(
  buf: Float32Array,
  type: 'hpf' | 'lpf',
  freqHz: number,
  sampleRate: number,
  q: number,
): Float32Array {
  const w0 = (2 * Math.PI * freqHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0: number;
  let b1: number;
  let b2: number;
  if (type === 'hpf') {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
  } else {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
  }
  const a0 = 1 + alpha;
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = (-2 * cosW0) / a0;
  const na2 = (1 - alpha) / a0;

  const out = new Float32Array(buf.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x0 = buf[i]!;
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

function simulateHarshAnalogVhf(
  input: Float32Array,
  sampleRate = 48_000,
  noiseSigma = 0.04,
  seedInit = 0x51a7b3c1,
  voxChopMs = 180,
): Float32Array {
  const gated = input.slice();
  const chopSamples = Math.min(gated.length, Math.round((voxChopMs / 1000) * sampleRate));
  for (let i = 0; i < chopSamples; i++) {
    gated[i] = 0;
  }

  // FM pre-emphasis -> soft limiter -> de-emphasis
  const preAlpha = 0.85;
  const pre = new Float32Array(gated.length);
  let prevX = 0;
  for (let i = 0; i < gated.length; i++) {
    const x = gated[i]!;
    pre[i] = x - preAlpha * prevX;
    prevX = x;
  }
  const drive = 1.5;
  const limited = new Float32Array(pre.length);
  for (let i = 0; i < pre.length; i++) {
    limited[i] = Math.tanh(drive * pre[i]!) / drive;
  }
  const deemph = new Float32Array(limited.length);
  let prevY = 0;
  for (let i = 0; i < limited.length; i++) {
    const y = limited[i]! + preAlpha * prevY;
    deemph[i] = y;
    prevY = y;
  }

  // 300-3,000 Hz 4th-order Butterworth FM bandpass
  let bp = applyBiquad(deemph, 'hpf', 300, sampleRate, 0.5412);
  bp = applyBiquad(bp, 'hpf', 300, sampleRate, 1.3066);
  bp = applyBiquad(bp, 'lpf', 3_000, sampleRate, 0.5412);
  bp = applyBiquad(bp, 'lpf', 3_000, sampleRate, 1.3066);

  // Multipath echoes (15 ms + 38 ms)
  const d15 = Math.round(0.015 * sampleRate);
  const d38 = Math.round(0.038 * sampleRate);
  const echoed = new Float32Array(bp.length);
  for (let i = 0; i < bp.length; i++) {
    const e1 = i >= d15 ? 0.2 * bp[i - d15]! : 0;
    const e2 = i >= d38 ? 0.1 * bp[i - d38]! : 0;
    echoed[i] = bp[i]! + e1 + e2;
  }

  // +95 ppm crystal clock drift
  const drifted = resamplePcmWindowedSinc(echoed, sampleRate, sampleRate * (1 + 95e-6));

  // Deterministic AWGN
  let seed = seedInit >>> 0;
  const nextUniform = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 1) / 4294967297;
  };
  for (let i = 0; i < drifted.length; i += 2) {
    const u1 = nextUniform();
    const u2 = nextUniform();
    const mag = noiseSigma * Math.sqrt(-2 * Math.log(u1));
    drifted[i] = drifted[i]! + mag * Math.cos(2 * Math.PI * u2);
    if (i + 1 < drifted.length) {
      drifted[i + 1] = drifted[i + 1]! + mag * Math.sin(2 * Math.PI * u2);
    }
  }
  return drifted;
}

describe('Wave C: Freestanding 0BSD ROBUSTO COFDM WASM, 8B L2 Framing, Dual-Engine Auto-RX & High-Res 10 KB', () => {
  const disposables: Array<{ dispose(): void | Promise<void> }> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.dispose();
    }
  });

  it('verifies compiled .wasm binaries, stripped decoder linear memory < 10 MB, 0BSD license, and zero new Function', async () => {
    const encPath = path.resolve(process.cwd(), 'public', 'wasm', 'robusto-encoder.wasm');
    const decPath = path.resolve(process.cwd(), 'public', 'wasm', 'robusto-decoder.wasm');
    const licPath = path.resolve(process.cwd(), 'public', 'wasm', 'LICENSE-aicodix-0BSD.txt');
    const codecSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'audio', 'robusto-codec.ts'),
      'utf8',
    );

    expect(fs.existsSync(encPath)).toBe(true);
    expect(fs.existsSync(decPath)).toBe(true);
    expect(fs.existsSync(licPath)).toBe(true);
    expect(fs.readFileSync(licPath, 'utf8')).toContain('Permission to use, copy, modify');
    expect(codecSrc).not.toContain('new Function');

    const encBytes = fs.readFileSync(encPath);
    const decBytes = fs.readFileSync(decPath);
    expect(Array.from(encBytes.subarray(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);
    expect(Array.from(decBytes.subarray(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);

    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_OFDM });
    disposables.push(codec);

    expect(codec.encoderLinearMemoryBytes).toBeGreaterThan(0);
    expect(codec.encoderLinearMemoryBytes).toBeLessThan(2 * 1024 * 1024);
    expect(codec.decoderLinearMemoryBytes).toBeGreaterThan(0);
    expect(codec.decoderLinearMemoryBytes).toBeLessThan(ROBUSTO_DECODER_MAX_LINEAR_MEM_BYTES);
  });

  it('enforces 8-byte Layer-2 exact-length framing, strips trailing 0x00 ROBUSTO padding, and preserves payload trailing zeros', async () => {
    // 1. Unit framing & corruption checks
    const payloadWithZeros = new Uint8Array([0x12, 0x34, 0x00, 0x01, 0xab, 0x00, 0x00, 0x00]);
    const packed = packRobustoL2Frame(payloadWithZeros, 0x1234, PacketType.DATA_CHUNK);
    expect(packed.length).toBe(ROBUSTO_L2_HEADER_SIZE + payloadWithZeros.length);
    expect(packed[0]).toBe(0x53);
    expect(packed[1]).toBe(0x52);

    // Simulate ROBUSTO COFDM trailing 0x00 padding to 256 B
    const padded = new Uint8Array(256);
    padded.set(packed, 0);
    const unpacked = unpackRobustoL2Frame(padded);
    expect(unpacked.msgId).toBe(0x1234);
    expect(unpacked.pktType).toBe(PacketType.DATA_CHUNK);
    expect(unpacked.exactByteLen).toBe(payloadWithZeros.length);
    expect(unpacked.payload).toEqual(payloadWithZeros);

    // Tampered CRC8, magic, version, or truncated length must throw RobustoFramingError
    const badCrc = padded.slice();
    badCrc[7] = badCrc[7]! ^ 0xff;
    expect(() => unpackRobustoL2Frame(badCrc)).toThrow(RobustoFramingError);

    const badMagic = padded.slice();
    badMagic[0] = 0x00;
    expect(() => unpackRobustoL2Frame(badMagic)).toThrow(RobustoFramingError);

    const badVer = padded.slice();
    badVer[2] = 0x70;
    expect(() => unpackRobustoL2Frame(badVer)).toThrow(RobustoFramingError);

    const badLen = padded.slice();
    badLen[5] = 0x7f;
    expect(() => unpackRobustoL2Frame(badLen)).toThrow(RobustoFramingError);

    // 2. End-to-end WASM test with payload ending in 0x00 bytes (padded by ROBUSTO to mode capacity)
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_OFDM });
    disposables.push(codec);

    const rawMsg = new Uint8Array(50).map((_, i) => (i < 42 ? i + 1 : 0)); // ends with 8 zero bytes!
    const frames = chunkPayload(rawMsg, 0x4567, PacketType.DATA_CHUNK, 0, ROBUSTO_OFDM_CHUNK_DATA);
    expect(frames.length).toBe(1);

    const enc = codec.encodeChunk(frames[0]!, { tailSilenceMs: 120 });
    expect(enc.frameSamples).toBe(enc.estimate.internalSamples);

    const rxAudio = concatPcm([generateSilence(48_000, 80), enc.pcm, generateSilence(48_000, 350)]);
    const decoded = [
      ...codec.decodeSamples(rxAudio),
      ...codec.flushRxSilence(400),
    ];
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(frames[0]);
    const parsed = parseChunk(decoded[0]!, ROBUSTO_MAX_FRAME);
    expect(parsed.payload).toEqual(rawMsg);

    // 3. Large TURBO_K1 (3,576 B) immediately followed by tiny TURBO_OFDM (18 B) on same codec instance (no stale payload tail leak)
    const maxK1Frame = chunkPayload(
      new Uint8Array(ROBUSTO_K1_CHUNK_DATA).map((_, i) => (i * 53 + 17) & 0xff),
      0xaa01,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_K1_CHUNK_DATA,
    )[0]!;
    const tinyOfdmFrame = chunkPayload(
      new Uint8Array([0xde, 0xad, 0x00, 0xbe, 0xef, 0x00, 0x00]),
      0xaa02,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_OFDM_CHUNK_DATA,
    )[0]!;
    codec.reconfigure(RadioProfileId.TURBO_K1, 48_000);
    const encLarge = codec.encodeChunk(maxK1Frame, { tailSilenceMs: 150 });
    codec.reconfigure(RadioProfileId.TURBO_OFDM, 48_000);
    const encTiny = codec.encodeChunk(tinyOfdmFrame, { tailSilenceMs: 150 });

    codec.resetRxBuffer();
    const seqAudio = concatPcm([
      generateSilence(48_000, 80),
      encLarge.pcm,
      generateSilence(48_000, 200),
      encTiny.pcm,
      generateSilence(48_000, 350),
    ]);
    const seqDecoded = [
      ...codec.decodeSamples(seqAudio),
      ...codec.flushRxSilence(400),
    ];
    expect(seqDecoded.length).toBe(2);
    expect(seqDecoded[0]).toEqual(maxK1Frame);
    expect(seqDecoded[1]).toEqual(tinyOfdmFrame);
  });

  it('verifies exact TX estimator parity with ROBUSTO WASM across Turbo OFDM & Turbo K1 payload sizes', async () => {
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_OFDM });
    disposables.push(codec);

    for (const [profile, len] of [
      [RadioProfileId.TURBO_OFDM, 20],
      [RadioProfileId.TURBO_OFDM, 180],
      [RadioProfileId.TURBO_OFDM, ROBUSTO_OFDM_CHUNK_DATA + CHUNK_HEADER_SIZE],
      [RadioProfileId.TURBO_K1, 180],
      [RadioProfileId.TURBO_K1, 1_500],
      [RadioProfileId.TURBO_K1, ROBUSTO_K1_CHUNK_DATA + CHUNK_HEADER_SIZE],
    ] as const) {
      codec.reconfigure(profile, 48_000);
      const dummyFrame = new Uint8Array(len);
      dummyFrame[0] = 0x11;
      dummyFrame[1] = 0x22;
      dummyFrame[2] = 0;
      dummyFrame[3] = 1;
      dummyFrame[4] = 0;

      const modeSel = pickRobustoModeForFrame(len, profile);
      const est = estimateFrameDuration(len, profile);
      const enc = codec.encodeChunk(dummyFrame, { tailSilenceMs: 0 });
      expect(enc.frameSamples).toBe(est.internalSamples);
      expect(modeSel.capacityBytes).toBeGreaterThanOrEqual(len + ROBUSTO_L2_HEADER_SIZE);
    }
  });

  it('empirically proves 220-3,200 Hz ROBUSTO BPF beats 650-2,900 Hz ggwave BPF on 300-2,700 Hz COFDM subcarriers under heavy noise', async () => {
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_K1 });
    disposables.push(codec);

    const frame = chunkPayload(
      new Uint8Array(3_400).map((_, i) => (i * 41 + 7) & 0xff),
      0x9922,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_K1_CHUNK_DATA,
    )[0]!;
    const enc = codec.encodeChunk(frame, { tailSilenceMs: 120 });
    const txAir = concatPcm([generateSilence(48_000, 100), enc.pcm, generateSilence(48_000, 350)]);

    // Heavy noise + 120 Hz hum after 300-3,000 Hz FM bandpass + multipath + 95 ppm drift (sigma = 0.12)
    const noisyFm = simulateHarshAnalogVhf(txAir, 48_000, 0.12, 0x2468ace0, 40);
    for (let i = 0; i < noisyFm.length; i++) {
      noisyFm[i] = noisyFm[i]! + 0.2 * Math.sin((2 * Math.PI * 120 * i) / 48_000);
    }

    const narrowFilter = new RxBandpassFilter(48_000, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ);
    const wideFilter = new RxBandpassFilter(
      48_000,
      ROBUSTO_RX_BANDPASS_LOW_HZ,
      ROBUSTO_RX_BANDPASS_HIGH_HZ,
    );

    codec.resetRxBuffer();
    const narrowDecoded = [
      ...codec.decodeSamples(narrowFilter.process(noisyFm)),
      ...codec.flushRxSilence(400),
    ];

    codec.resetRxBuffer();
    const wideDecoded = [
      ...codec.decodeSamples(wideFilter.process(noisyFm)),
      ...codec.flushRxSilence(400),
    ];

    // 650-2,900 Hz clips lower 300-650 Hz OFDM tones and fails at high noise; 220-3,200 Hz decodes cleanly
    expect(narrowDecoded.length).toBe(0);
    expect(wideDecoded.length).toBe(1);
    expect(wideDecoded[0]).toEqual(frame);
  });

  it('transmits High-Res <= 10 KB encrypted photo over Turbo OFDM + Turbo K1 through harsh analog VHF + FEC parity + Dual-Engine Auto-RX @ 48 kHz & 44.1 kHz', async () => {
    const { masterCode, masterPublicKeyHex } = await loadEnvFromRepo();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x7a91;

    // Simulate High-Res (<= 10 KB) WebP payload (9,400 B) + text
    const highResWebp = makeFakeWebPBytes(9_400);
    const plaintext = await encodeEnvelope({
      text: 'SECTOR 4 HIGH-RES SURVEY',
      imageBytes: highResWebp,
      imageFormat: ImageFormat.WEBP,
      unixTimeSec: 1_764_550_000,
    });

    for (const [profile, hwRate] of [
      [RadioProfileId.TURBO_OFDM, 48_000],
      [RadioProfileId.TURBO_K1, 44_100],
    ] as const) {
      const maxChunkData =
        profile === RadioProfileId.TURBO_OFDM ? ROBUSTO_OFDM_CHUNK_DATA : ROBUSTO_K1_CHUNK_DATA;
      const rsDataSize = maxChunkData - 2;
      const expectedBlobLen = plaintext.length + CRYPTO_V1_OVERHEAD_BYTES;
      const parityCount = computeParityChunkCount(expectedBlobLen, 'plus1', maxChunkData);
      const dataCount = Math.ceil(expectedBlobLen / rsDataSize);
      expect(parityCount).toBe(1);

      const encRes = await encryptMessage({
        plaintext,
        msgId: msgId + (profile === RadioProfileId.TURBO_K1 ? 1 : 0),
        peerCode,
        masterPublicKeyHex,
        totalChunksOverride: dataCount,
      });
      const activeMsgId = msgId + (profile === RadioProfileId.TURBO_K1 ? 1 : 0);
      const frames = chunkPayload(
        encRes.blob,
        activeMsgId,
        PacketType.DATA_CHUNK,
        parityCount,
        maxChunkData,
      );
      expect(frames.length).toBe(dataCount + parityCount);

      const session = createDspWorkerSession();
      disposables.push(session);
      const initRes = await session.handleRequest({
        id: `init-${profile}`,
        op: 'init',
        profileId: profile,
        hardwareSampleRate: hwRate,
      });
      expect(initRes.ok).toBe(true);

      // Encode TX burst stream with wake pilot + gaps, drop chunk 0 to exercise RS parity recovery!
      const pilot = (
        await session.handleRequest({
          id: `pilot-${profile}`,
          op: 'synthesizePilot',
          durationMs: 550,
          sampleRate: hwRate,
          guardMs: 35,
        })
      ) as { ok: true; result: { pcm: Float32Array } };

      const pcmParts: Float32Array[] = [pilot.result.pcm];
      for (let i = 1; i < frames.length; i++) {
        const encChunk = (
          await session.handleRequest({
            id: `enc-${profile}-${i}`,
            op: 'encodeChunk',
            chunkBytes: frames[i]!,
            tailSilenceMs: 100,
          })
        ) as { ok: true; result: { pcm: Float32Array } };
        pcmParts.push(encChunk.result.pcm, generateSilence(hwRate, 180));
      }
      pcmParts.push(generateSilence(hwRate, 350));

      const rawTx = concatPcm(pcmParts);
      // Apply DIRECT_CABLE (0.04) / K1_ATTENUATED (0.22) + pre-emphasis + harsh analog VHF channel
      const conditioned = applyTxConditioning(rawTx, hwRate, {
        gainProfile:
          profile === RadioProfileId.TURBO_K1
            ? AudioGainProfile.DIRECT_CABLE
            : AudioGainProfile.K1_ATTENUATED,
        preEmphasisCompensation: true,
      });
      const harshRx = simulateHarshAnalogVhf(conditioned, hwRate, 0.0025, 0x13572468, 180);

      // Reconfigure TX side to AUDIBLE_NORMAL_BANDPASS to prove RX auto-decodes ROBUSTO without matching TX profile!
      await session.handleRequest({
        id: `sw-${profile}`,
        op: 'reconfigure',
        profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      });
      await session.handleRequest({ id: `rst-${profile}`, op: 'resetRx' });

      const decodedFrames: Uint8Array[] = [];
      const decodedProfiles: RadioProfileId[] = [];
      let sawSyncStatus = false;

      for (let off = 0; off < harshRx.length; off += 2048) {
        const dec = (await session.handleRequest({
          id: `dec-${profile}-${off}`,
          op: 'decodeSamples',
          samples: harshRx.subarray(off, Math.min(off + 2048, harshRx.length)),
          computeSpectrum: off === 0,
        })) as {
          ok: true;
          result: {
            frames: Uint8Array[];
            decodedProfiles: RadioProfileId[];
            rxStatus: { syncing: boolean; statusMessage: string | null };
          };
        };
        if (dec.result.rxStatus.syncing) {
          expect(dec.result.rxStatus.statusMessage).toBe('Syncing incoming RF frame...');
          sawSyncStatus = true;
        }
        decodedFrames.push(...dec.result.frames);
        decodedProfiles.push(...dec.result.decodedProfiles);
      }

      const fl = (await session.handleRequest({
        id: `fl-${profile}`,
        op: 'flushRx',
        durationMs: 450,
      })) as {
        ok: true;
        result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] };
      };
      decodedFrames.push(...fl.result.frames);
      decodedProfiles.push(...fl.result.decodedProfiles);

      expect(sawSyncStatus).toBe(true);
      expect(decodedFrames.length).toBe(frames.length - 1);
      for (const p of decodedProfiles) {
        expect(p).toBe(profile);
      }

      const mgr = new ReassemblyManager();
      for (const raw of decodedFrames) {
        mgr.ingestChunk(parseChunk(raw, ROBUSTO_MAX_FRAME));
      }
      const assembled = mgr.assemblePrimary(activeMsgId);
      expect(assembled).toEqual(encRes.blob);

      const peerPlain = await decryptWithPeerCode(assembled!, {
        msgId: activeMsgId,
        totalChunks: dataCount,
        peerCode,
        masterPublicKeyHex,
      });
      const masterPlain = await decryptWithMasterCode(assembled!, {
        msgId: activeMsgId,
        totalChunks: dataCount,
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
      });
      expect(peerPlain).toEqual(plaintext);
      expect(masterPlain).toEqual(plaintext);
      const envDecoded = await decodeEnvelope(peerPlain);
      expect(envDecoded.text).toBe('SECTOR 4 HIGH-RES SURVEY');
      expect(envDecoded.imageBytes).toEqual(highResWebp);

      await session.handleRequest({ id: `disp-${profile}`, op: 'dispose' });
    }
  }, 60_000);

  it('decodes mixed stream AUDIBLE_FAST_BANDPASS + DT_FAST + TURBO_OFDM + TURBO_K1 sequentially on one Dual-Engine Auto-RX session with zero mode switches', async () => {
    const hwRate = 48_000;
    const session = createDspWorkerSession();
    disposables.push(session);

    await session.handleRequest({
      id: 'init-mixed',
      op: 'init',
      profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: hwRate,
    });

    const testVectors = [
      { profile: RadioProfileId.AUDIBLE_FAST_BANDPASS, frame: buildAckPacket(0x1001, 2) },
      { profile: RadioProfileId.DT_FAST, frame: buildNackPacket(0x1002, 5, [1, 3]) },
      {
        profile: RadioProfileId.TURBO_OFDM,
        frame: buildKeyxPacket(0x1003, new Uint8Array(40).map((_, i) => (i + 5) & 0xff)),
      },
      {
        profile: RadioProfileId.TURBO_K1,
        frame: chunkPayload(
          new Uint8Array(600).map((_, i) => (i * 13) & 0xff),
          0x1004,
          PacketType.DATA_CHUNK,
          0,
          ROBUSTO_K1_CHUNK_DATA,
        )[0]!,
      },
    ] as const;

    const segments: Float32Array[] = [generateSilence(hwRate, 100)];
    for (const vec of testVectors) {
      await session.handleRequest({
        id: `tx-sw-${vec.profile}`,
        op: 'reconfigure',
        profileId: vec.profile,
      });
      const enc = (await session.handleRequest({
        id: `tx-enc-${vec.profile}`,
        op: 'encodeChunk',
        chunkBytes: vec.frame,
        tailSilenceMs: 250,
      })) as { ok: true; result: { pcm: Float32Array } };
      segments.push(enc.result.pcm, generateSilence(hwRate, 250));
    }

    // Export to WAV and re-parse to test WAV round-trip across mixed engines too!
    const wavBytes = encodeWavPcm16(concatPcm(segments), hwRate, 1);
    const parsedWav = parseWavPcm(wavBytes, hwRate);

    // Leave TX profile on AUDIBLE_NORMAL_BANDPASS; do NOT switch RX modes between bursts!
    await session.handleRequest({
      id: 'rx-stay-normal',
      op: 'reconfigure',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    });
    await session.handleRequest({ id: 'rx-reset', op: 'resetRx' });

    const decodedFrames: Uint8Array[] = [];
    const decodedProfiles: RadioProfileId[] = [];
    for (let off = 0; off < parsedWav.samples.length; off += 2048) {
      const dec = (await session.handleRequest({
        id: `mixed-dec-${off}`,
        op: 'decodeSamples',
        samples: parsedWav.samples.subarray(off, Math.min(off + 2048, parsedWav.samples.length)),
      })) as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } };
      decodedFrames.push(...dec.result.frames);
      decodedProfiles.push(...dec.result.decodedProfiles);
    }
    const fl = (await session.handleRequest({
      id: 'mixed-flush',
      op: 'flushRx',
      durationMs: 500,
    })) as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } };
    decodedFrames.push(...fl.result.frames);
    decodedProfiles.push(...fl.result.decodedProfiles);

    expect(decodedFrames.length).toBe(4);
    expect(decodedProfiles).toEqual([
      RadioProfileId.AUDIBLE_FAST_BANDPASS,
      RadioProfileId.DT_FAST,
      RadioProfileId.TURBO_OFDM,
      RadioProfileId.TURBO_K1,
    ]);
    expect(parseAckPacket(parseChunk(decodedFrames[0]!))).toEqual({
      msgId: 0x1001,
      totalChunksAcked: 2,
    });
    expect(parseNackPacket(parseChunk(decodedFrames[1]!))).toEqual({
      msgId: 0x1002,
      totalChunks: 5,
      missingIndices: [1, 3],
    });
    expect(parseKeyxPacket(parseChunk(decodedFrames[2]!, ROBUSTO_MAX_FRAME)).msgId).toBe(0x1003);
    expect(decodedFrames[3]).toEqual(testVectors[3].frame);

    const estSchedule = estimateBlobTransmissionDuration(9_500, RadioProfileId.TURBO_K1);
    expect(estSchedule.chunkCount).toBe(3);
    expect(estSchedule.totalDurationMs).toBeLessThan(20_000);
  }, 45_000);

  it('supports High-Res <= 10 KB photo budget tier with 320x240 / 256x192 scaling in image-compressor', async () => {
    expect(PHOTO_BUDGET_BYTES[PhotoBudgetTier.HIGH_RES]).toBe(10_000);
    expect(computeDimensionTiers(4032, 3024, 10_000)[0]).toEqual({ width: 320, height: 240 });

    const mockBackend: ImageCompressionBackend = {
      async getSourceDimensions() {
        return { width: 1600, height: 1200 };
      },
      async rasterizeStepDown(_source, stepSizes) {
        const last = stepSizes[stepSizes.length - 1]!;
        return {
          data: new Uint8ClampedArray(last.width * last.height * 4).fill(128),
          width: last.width,
          height: last.height,
        };
      },
      async encodeCanvasWebp(imageData, quality) {
        const len = Math.round(imageData.width * imageData.height * (0.04 + quality * 0.12));
        return { type: 'image/webp', bytes: makeFakeWebPBytes(len) };
      },
      async encodeWasmWebp(imageData, quality) {
        return makeFakeWebPBytes(Math.round(imageData.width * imageData.height * quality * 0.1));
      },
      async encodeCanvasJpeg() {
        return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      },
    };

    const res = await compressImageForRadio(
      { data: new Uint8ClampedArray(16), width: 2, height: 2 },
      { backend: mockBackend, maxTargetBytes: PHOTO_BUDGET_BYTES[PhotoBudgetTier.HIGH_RES] },
    );
    expect(res.width).toBe(320);
    expect(res.height).toBe(240);
    expect(res.byteLength).toBeLessThanOrEqual(10_000);
    expect(res.byteLength).toBeGreaterThan(3_500);
  });

  it('rejects feed(0x7fffffff, 10) === -1, sanitizes NaN/Inf, and zeroes all decoder metadata + payload[] on reset_decoder()', async () => {
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_OFDM });
    disposables.push(codec);

    const frame = chunkPayload(
      new Uint8Array(40).map((_, i) => (i + 1) & 0xff),
      0x2244,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_OFDM_CHUNK_DATA,
    )[0]!;
    const enc = codec.encodeChunk(frame, { tailSilenceMs: 120 });

    const dec = (codec as unknown as {
      decoder: {
        feed: (o: number, c: number) => number;
        reset_decoder: () => void;
        payload_length: () => number;
        oper_mode: () => number;
        mod_bits: () => number;
        symbol_count: () => number;
        code_rate: () => number;
        events: () => number;
        busy: () => number;
        payload: WebAssembly.Global;
        call_sign: WebAssembly.Global;
        stats: WebAssembly.Global;
        tracking: WebAssembly.Global;
        memory: WebAssembly.Memory;
      };
      encoder: {
        begin: (len: number, cs: bigint) => number;
        next: () => number;
        stop: () => number;
        payload: WebAssembly.Global;
        memory: WebAssembly.Memory;
      };
    }).decoder;

    const encExports = (codec as unknown as {
      encoder: {
        begin: (len: number, cs: bigint) => number;
        next: () => number;
        stop: () => number;
        payload: WebAssembly.Global;
        memory: WebAssembly.Memory;
      };
    }).encoder;

    // Pre-start encoder calls must fail cleanly without reading uninitialized state
    expect(encExports.begin(10, 12345n)).toBe(-1);
    expect(encExports.next()).toBe(-1);
    expect(encExports.stop()).toBe(-1);
    // Encoder payload[] must be zeroed after encodeChunk / stop()
    const encPayloadMem = new Uint8Array(
      encExports.memory.buffer,
      encExports.payload.value,
      64,
    );
    expect(encPayloadMem.every((b) => b === 0)).toBe(true);

    // Signed integer overflow UB check + negative bounds checks
    expect(dec.feed(0x7fffffff, 10)).toBe(-1);
    expect(dec.feed(-1, 10)).toBe(-1);
    expect(dec.feed(0, -1)).toBe(-1);

    // Decode a real frame (with injected NaN / Inf samples before it to verify sanitization)
    const poisoned = new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
    const rxWithPoison = concatPcm([
      poisoned,
      generateSilence(48_000, 80),
      enc.pcm,
      generateSilence(48_000, 350),
    ]);
    const decoded = [
      ...codec.decodeSamples(rxWithPoison),
      ...codec.flushRxSilence(400),
    ];
    expect(decoded).toEqual([frame]);
    expect(dec.payload_length()).toBeGreaterThan(0);
    expect(dec.oper_mode()).toBeGreaterThan(0);
    expect(dec.mod_bits()).toBeGreaterThan(0);
    expect(codec.lastSnrDb).not.toBeNull();

    // reset_decoder() must zero metadata, payload[], call_sign[], stats[], tracking[], and lastSnrDb
    codec.resetRxBuffer();
    expect(codec.lastSnrDb).toBeNull();
    expect(dec.payload_length()).toBe(0);
    expect(dec.oper_mode()).toBe(0);
    expect(dec.mod_bits()).toBe(0);
    expect(dec.symbol_count()).toBe(0);
    expect(dec.code_rate()).toBe(0);
    expect(dec.events()).toBe(0);
    expect(dec.busy()).toBe(0);

    const payloadTail = new Uint8Array(dec.memory.buffer, dec.payload.value, 128);
    expect(payloadTail.every((b) => b === 0)).toBe(true);
    const callSignBuf = new Uint8Array(dec.memory.buffer, dec.call_sign.value, 10);
    expect(callSignBuf.every((b) => b === 0)).toBe(true);
    const statsBuf = new Float32Array(dec.memory.buffer, dec.stats.value, 9);
    expect(Array.from(statsBuf).every((v) => v === 0)).toBe(true);
    const trackingBuf = new Float32Array(dec.memory.buffer, dec.tracking.value, 2);
    expect(Array.from(trackingBuf).every((v) => v === 0)).toBe(true);
  });

  it('drains truncated 4.373s TURBO_K1 frame cleanly via 5,000 ms flushRxSilenceWithMeta and recovers following TURBO_OFDM frame', async () => {
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_K1 });
    disposables.push(codec);

    const k1Frame = chunkPayload(
      new Uint8Array(ROBUSTO_K1_CHUNK_DATA).map((_, i) => (i * 19 + 3) & 0xff),
      0x55aa,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_K1_CHUNK_DATA,
    )[0]!;
    const k1Enc = codec.encodeChunk(k1Frame, { tailSilenceMs: 0 });
    // Truncate after ~1.5 s (well into the 4.373 s payload, leaving decoder busy())
    const truncatedK1 = k1Enc.pcm.subarray(0, Math.round(48_000 * 1.5));

    const preDecode = codec.decodeSamplesWithMeta(
      concatPcm([generateSilence(48_000, 80), truncatedK1]),
    );
    expect(preDecode.frames.length).toBe(0);
    expect(codec.isBusy).toBe(true);

    const flushed = codec.flushRxSilenceWithMeta(500);
    expect(codec.isBusy).toBe(false);
    expect(flushed.frames.length).toBe(0);
    expect(flushed.rxStatus.failedWithoutDecode).toBe(true);

    // Next TURBO_OFDM frame must decode immediately without manual resetRxBuffer()
    const ofdmFrame = chunkPayload(
      new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x01]),
      0x55ab,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_OFDM_CHUNK_DATA,
    )[0]!;
    const ofdmEnc = codec.encodeChunk(ofdmFrame, {
      profileId: RadioProfileId.TURBO_OFDM,
      tailSilenceMs: 120,
    });
    const ofdmAudio = concatPcm([generateSilence(48_000, 80), ofdmEnc.pcm, generateSilence(48_000, 350)]);
    const recovered = [
      ...codec.decodeSamples(ofdmAudio),
      ...codec.flushRxSilence(400),
    ];
    expect(recovered).toEqual([ofdmFrame]);
  });

  it('supports scalar (-mno-simd128) .wasm round-trip decode, runtime SIMD128 fallback, BASE_URL resolution, and L2 framing guards', async () => {
    const encScalarPath = path.resolve(process.cwd(), 'public', 'wasm', 'robusto-encoder-scalar.wasm');
    const decScalarPath = path.resolve(process.cwd(), 'public', 'wasm', 'robusto-decoder-scalar.wasm');
    expect(fs.existsSync(encScalarPath)).toBe(true);
    expect(fs.existsSync(decScalarPath)).toBe(true);

    // Scalar round-trip across TURBO_OFDM and TURBO_K1
    const scalarCodec = await RobustoCodec.create({
      profileId: RadioProfileId.TURBO_OFDM,
      useSimd: false,
    });
    disposables.push(scalarCodec);
    expect(scalarCodec.decoderLinearMemoryBytes).toBeLessThan(ROBUSTO_DECODER_MAX_LINEAR_MEM_BYTES);

    const ofdmFrame = chunkPayload(
      new Uint8Array(120).map((_, i) => (i * 7 + 5) & 0xff),
      0x6601,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_OFDM_CHUNK_DATA,
    )[0]!;
    const k1Frame = chunkPayload(
      new Uint8Array(2_000).map((_, i) => (i * 29 + 9) & 0xff),
      0x6602,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_K1_CHUNK_DATA,
    )[0]!;

    const encOfdm = scalarCodec.encodeChunk(ofdmFrame, { tailSilenceMs: 120 });
    scalarCodec.reconfigure(RadioProfileId.TURBO_K1, 48_000);
    const encK1 = scalarCodec.encodeChunk(k1Frame, { tailSilenceMs: 120 });

    const rxPcm = concatPcm([
      generateSilence(48_000, 80),
      encOfdm.pcm,
      generateSilence(48_000, 150),
      encK1.pcm,
      generateSilence(48_000, 350),
    ]);
    const scalarDecoded = [
      ...scalarCodec.decodeSamples(rxPcm),
      ...scalarCodec.flushRxSilence(400),
    ];
    expect(scalarDecoded).toEqual([ofdmFrame, k1Frame]);

    // Verify BASE_URL subpath resolution
    expect(
      resolveRobustoWasmUrl(
        'robusto-decoder-scalar.wasm',
        '/radiochat/',
        'https://example.com/radiochat/assets/dsp.worker.js',
      ),
    ).toBe('https://example.com/radiochat/wasm/robusto-decoder-scalar.wasm');

    // Verify SIMD probe + non-cached failure recovery + CompileError fallback
    resetRobustoWasmCachesForTests();
    const origValidate = WebAssembly.validate;
    try {
      WebAssembly.validate = () => false;
      expect(await detectWasmSimd128({ forceRefresh: true })).toBe(false);
      const fallbackMod = await getRobustoWasmModule('decoder');
      expect(fallbackMod).toBeInstanceOf(WebAssembly.Module);
    } finally {
      WebAssembly.validate = origValidate;
      resetRobustoWasmCachesForTests();
    }

    // Verify rejected module promises are NOT permanently cached
    const origCompile = WebAssembly.compile;
    let calls = 0;
    try {
      WebAssembly.compile = async () => {
        calls++;
        throw new Error('transient compile failure');
      };
      await expect(getRobustoWasmModule('encoder', { simd: false })).rejects.toThrow(
        'transient compile failure',
      );
      await expect(getRobustoWasmModule('encoder', { simd: false })).rejects.toThrow(
        'transient compile failure',
      );
      expect(calls).toBe(2);
    } finally {
      WebAssembly.compile = origCompile;
      resetRobustoWasmCachesForTests();
    }

    // Verify robusto-framing bounds and pktType 0..3 enforcement
    expect(ROBUSTO_L2_MAX_PAYLOAD).toBeLessThanOrEqual(ROBUSTO_MAX_FRAME);
    expect(() =>
      packRobustoL2Frame(new Uint8Array([1, 2, 3, 4, 5]), 0x1234, 4 as PacketType),
    ).toThrow(RobustoFramingError);

    // Verify inner 5B header vs L2 header mismatch is rejected cleanly by RobustoCodec
    const mismatchedInner = chunkPayload(
      new Uint8Array([1, 2, 3, 4]),
      0x7777,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_OFDM_CHUNK_DATA,
    )[0]!;
    // Pack valid L2 with wrong msgId (0x8888 != 0x7777) using low-level encoder
    const badL2 = packRobustoL2Frame(mismatchedInner, 0x8888, PacketType.DATA_CHUNK);
    const encExports = (scalarCodec as unknown as {
      encoder: {
        start: (m: number) => number;
        begin: (l: number, cs: bigint) => number;
        next: () => number;
        stop: () => number;
        audio: WebAssembly.Global;
        payload: WebAssembly.Global;
        memory: WebAssembly.Memory;
      };
    }).encoder;
    const modeSel = pickRobustoModeForFrame(mismatchedInner.length, RadioProfileId.TURBO_OFDM);
    const badChunks: Float32Array[] = [];
    const s0 = encExports.start(modeSel.operMode);
    if (s0 > 0) badChunks.push(new Float32Array(encExports.memory.buffer, encExports.audio.value, s0).slice());
    new Uint8Array(encExports.memory.buffer, encExports.payload.value, badL2.length).set(badL2);
    expect(encExports.begin(badL2.length, 12345n)).toBe(0);
    let sn: number;
    while ((sn = encExports.next()) > 0) {
      badChunks.push(new Float32Array(encExports.memory.buffer, encExports.audio.value, sn).slice());
    }
    const sf = encExports.stop();
    if (sf > 0) badChunks.push(new Float32Array(encExports.memory.buffer, encExports.audio.value, sf).slice());
    const badRes = scalarCodec.decodeSamplesWithMeta(
      concatPcm([generateSilence(48_000, 80), ...badChunks, generateSilence(48_000, 350)]),
    );
    const badFlush = scalarCodec.flushRxSilenceWithMeta(400);
    expect(badRes.frames.length + badFlush.frames.length).toBe(0);
    expect(badFlush.rxStatus.failedWithoutDecode).toBe(true);
  });

  it('decodes ROBUSTO COFDM frame cleanly under -180 Hz carrier frequency offset (CFO)', async () => {
    const codec = await RobustoCodec.create({ profileId: RadioProfileId.TURBO_K1 });
    disposables.push(codec);

    const frame = chunkPayload(
      new Uint8Array(640).map((_, i) => (i * 31 + 13) & 0xff),
      0x9933,
      PacketType.DATA_CHUNK,
      0,
      ROBUSTO_K1_CHUNK_DATA,
    )[0]!;
    const enc = codec.encodeChunk(frame, { tailSilenceMs: 120 });
    const rawTx = concatPcm([generateSilence(48_000, 80), enc.pcm, generateSilence(48_000, 350)]);
    const shiftedMinus180 = shiftAudioFrequencyHz(rawTx, 48_000, -180);
    const wideFilter = new RxBandpassFilter(
      48_000,
      ROBUSTO_RX_BANDPASS_LOW_HZ,
      ROBUSTO_RX_BANDPASS_HIGH_HZ,
    );

    const decoded = [
      ...codec.decodeSamples(wideFilter.process(shiftedMinus180)),
      ...codec.flushRxSilence(400),
    ];
    expect(decoded).toEqual([frame]);
    expect(codec.lastSnrDb).not.toBeNull();

    // Reconfiguring sample rate resets totalRxSamples48k, syncStartedSample48k, decoder, and lastSnrDb
    codec.reconfigure(RadioProfileId.TURBO_K1, 44_100);
    expect(codec.lastSnrDb).toBeNull();
    expect(codec.isBusy).toBe(false);
  });
});
