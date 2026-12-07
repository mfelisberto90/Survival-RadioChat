import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIO_GAIN_VALUES, AudioGainProfile } from '../../src/audio/audio-engine.js';
import {
  GgwaveCodec,
  generateSilence,
  getDefaultSoundMarkerThreshold,
  resamplePcmWindowedSinc,
  synthesizeWakePilot,
} from '../../src/audio/ggwave-codec.js';
import { RadioScheduler, type RadioTxBackend } from '../../src/audio/radio-scheduler.js';
import { WavFileError, encodeWavPcm16, parseWavPcm } from '../../src/audio/wav-file.js';
import { deriveMasterKeyPair } from '../../src/crypto/p256-math.js';
import {
  acceptKeyxInitAndCreateReply,
  completeKeyxReply,
  createKeyxInit,
  decryptWithMasterCode,
  decryptWithPeerCode,
  encryptMessage,
  generatePeerEncryptionCode,
} from '../../src/crypto/webcrypto-e2ee.js';
import {
  buildKeyxPacket,
  chunkPayload,
  parseChunk,
  parseKeyxPacket,
} from '../../src/protocol/chunker.js';
import { RadioProfileId } from '../../src/protocol/constants.js';
import { ImageFormat, decodeEnvelope, encodeEnvelope } from '../../src/protocol/envelope.js';
import { ReassemblyManager } from '../../src/protocol/reassembler.js';

let cachedFallbackEnvPromise: Promise<{ masterCode: string; masterPublicKeyHex: string }> | null =
  null;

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
  if (!cachedFallbackEnvPromise) {
    const syntheticCode = ['SRC-UNIT-TEST-', 'DETERMINISTIC-KEY-', '2026'].join('');
    cachedFallbackEnvPromise = deriveMasterKeyPair(syntheticCode).then((kp) => ({
      masterCode: syntheticCode,
      masterPublicKeyHex: kp.publicKeyHex,
    }));
  }
  return cachedFallbackEnvPromise;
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
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const riffSize = bytes.length - 8;
  bytes[4] = riffSize & 0xff;
  bytes[5] = (riffSize >> 8) & 0xff;
  bytes[6] = (riffSize >> 16) & 0xff;
  bytes[7] = (riffSize >> 24) & 0xff;
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
  const chunkSize = bytes.length - 20;
  bytes[16] = chunkSize & 0xff;
  bytes[17] = (chunkSize >> 8) & 0xff;
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  bytes[26] = 128;
  bytes[28] = 96;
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

/**
 * Harsh two-radio analog FM walkie-talkie simulation:
 * - 180 ms initial VOX / squelch attack chop
 * - FM pre-emphasis + tanh deviation soft limiter + de-emphasis
 * - 4th-order 320-2,850 Hz Butterworth bandpass (cascaded biquads)
 * - 18 ms + 43 ms acoustic room multipath echo
 * - +80 ppm crystal clock drift
 * - Deterministic AWGN (default sigma = 0.05)
 */
function simulateHarshWalkieChannel(
  input: Float32Array,
  sampleRate = 48_000,
  noiseSigma = 0.05,
  seedInit = 0x9e3779b9,
): Float32Array {
  // 1. 180 ms initial VOX/squelch chop
  const gated = input.slice();
  const chopSamples = Math.min(gated.length, Math.round(0.18 * sampleRate));
  for (let i = 0; i < chopSamples; i++) {
    gated[i] = 0;
  }

  // 2. Pre-emphasis -> tanh FM limiter -> de-emphasis
  const preAlpha = 0.85;
  const pre = new Float32Array(gated.length);
  let prevX = 0;
  for (let i = 0; i < gated.length; i++) {
    const x = gated[i]!;
    pre[i] = x - preAlpha * prevX;
    prevX = x;
  }

  const drive = 1.6;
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

  // 3. 4th-order Butterworth 320-2,850 Hz bandpass (2 cascaded 2nd-order sections each)
  let bp = applyBiquad(deemph, 'hpf', 320, sampleRate, 0.5412);
  bp = applyBiquad(bp, 'hpf', 320, sampleRate, 1.3066);
  bp = applyBiquad(bp, 'lpf', 2_850, sampleRate, 0.5412);
  bp = applyBiquad(bp, 'lpf', 2_850, sampleRate, 1.3066);

  // 4. 18 ms + 43 ms room multipath echo
  const d18 = Math.round(0.018 * sampleRate);
  const d43 = Math.round(0.043 * sampleRate);
  const echoed = new Float32Array(bp.length);
  for (let i = 0; i < bp.length; i++) {
    const e1 = i >= d18 ? 0.22 * bp[i - d18]! : 0;
    const e2 = i >= d43 ? 0.12 * bp[i - d43]! : 0;
    echoed[i] = bp[i]! + e1 + e2;
  }

  // 5. +80 ppm crystal clock drift
  const driftedRate = sampleRate * (1 + 80e-6);
  const drifted = resamplePcmWindowedSinc(echoed, sampleRate, driftedRate);

  // 6. Deterministic Box-Muller AWGN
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

describe('Harsh two-radio analog stress tests, USE_DSS thresholds, gain fixes, and WAV I/O', () => {
  const codecsToDispose: GgwaveCodec[] = [];

  afterEach(() => {
    while (codecsToDispose.length > 0) {
      codecsToDispose.pop()?.dispose();
    }
  });

  it('configures per-profile sound marker thresholds and -28 dB DIRECT_CABLE gain', async () => {
    expect(AUDIO_GAIN_VALUES[AudioGainProfile.DIRECT_CABLE]).toBe(0.04);
    expect(AUDIO_GAIN_VALUES[AudioGainProfile.DIRECT_CABLE]).toBeLessThan(
      AUDIO_GAIN_VALUES[AudioGainProfile.K1_ATTENUATED],
    );

    expect(getDefaultSoundMarkerThreshold(RadioProfileId.DT_NORMAL)).toBe(4.5);
    expect(getDefaultSoundMarkerThreshold(RadioProfileId.DT_FAST)).toBe(4.5);
    expect(getDefaultSoundMarkerThreshold(RadioProfileId.DT_FASTEST)).toBe(4.5);
    expect(getDefaultSoundMarkerThreshold(RadioProfileId.AUDIBLE_NORMAL_BANDPASS)).toBe(9.0);
    expect(getDefaultSoundMarkerThreshold(RadioProfileId.AUDIBLE_FAST_BANDPASS)).toBe(9.0);

    const codec = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
    });
    codecsToDispose.push(codec);
    expect(codec.activeSoundMarkerThreshold).toBe(4.5);

    codec.reconfigure(RadioProfileId.AUDIBLE_NORMAL_BANDPASS, 48_000);
    expect(codec.activeSoundMarkerThreshold).toBe(9.0);
  });

  it('survives harsh 320-2850 Hz FM + VOX chop + multipath + +80ppm + 0.05 AWGN on both DT_FAST and AUDIBLE_NORMAL_BANDPASS', async () => {
    const { masterCode, masterPublicKeyHex } = await loadEnvFromRepo();
    const peerCode = generatePeerEncryptionCode();

    for (const profileId of [
      RadioProfileId.DT_FAST,
      RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    ]) {
      const msgId = profileId === RadioProfileId.DT_FAST ? 0x62a1 : 0x62a2;
      const envelope = await encodeEnvelope({
        text: `HARSH RF CHECK ${profileId}`,
        unixTimeSec: 1_764_510_000,
        imageFormat: ImageFormat.WEBP,
        imageBytes: makeFakeWebPBytes(240),
      });

      const { blob, totalChunks } = await encryptMessage({
        plaintext: envelope,
        msgId,
        peerCode,
        masterPublicKeyHex,
      });
      const txFrames = chunkPayload(blob, msgId);
      expect(txFrames.length).toBe(3);

      const txCodec = await GgwaveCodec.create({
        profileId,
        hardwareSampleRate: 48_000,
        mode: 'tx-only',
      });
      const rxCodec = await GgwaveCodec.create({
        profileId,
        hardwareSampleRate: 48_000,
        mode: 'rx-only',
      });
      codecsToDispose.push(txCodec, rxCodec);

      const emitted: Float32Array[] = [];
      const backend: RadioTxBackend = {
        sampleRate: 48_000,
        encodeChunk: (frame) => txCodec.encodeChunk(frame, { tailSilenceMs: 100 }).pcm,
        synthesizePilot: (durationMs, guardMs) =>
          synthesizeWakePilot(48_000, durationMs, { guardMs }),
        playPcm: async (pcm) => {
          emitted.push(pcm);
        },
        sleep: async (ms) => {
          emitted.push(generateSilence(48_000, ms));
        },
      };

      const scheduler = new RadioScheduler(backend, profileId);
      const txRes = await scheduler.transmitAll(txFrames, { interChunkGapMs: 200 });
      expect(txRes.status).toBe('completed');

      const rxAudio = simulateHarshWalkieChannel(concatPcm(emitted), 48_000, 0.05);
      const reassembler = new ReassemblyManager();

      for (let off = 0; off < rxAudio.length; off += 1024) {
        const block = rxAudio.subarray(off, Math.min(off + 1024, rxAudio.length));
        for (const raw of rxCodec.decodeSamples(block)) {
          reassembler.ingestChunk(parseChunk(raw));
        }
      }
      for (const trailing of rxCodec.flushRxSilence(450)) {
        reassembler.ingestChunk(parseChunk(trailing));
      }

      const progress = reassembler.getProgress(msgId);
      expect(progress?.complete, `Incomplete reassembly on ${profileId}`).toBe(true);

      const assembled = reassembler.assemblePrimary(msgId)!;
      const peerRestored = await decodeEnvelope(
        await decryptWithPeerCode(assembled, { msgId, totalChunks, peerCode, masterPublicKeyHex }),
      );
      expect(peerRestored.text).toBe(`HARSH RF CHECK ${profileId}`);
      expect(peerRestored.imageBytes.length).toBe(240);

      const masterRestored = await decodeEnvelope(
        await decryptWithMasterCode(assembled, {
          msgId,
          totalChunks,
          masterCode,
          expectedMasterPubHex: masterPublicKeyHex,
        }),
      );
      expect(masterRestored.text).toBe(peerRestored.text);
      expect(masterRestored.imageBytes).toEqual(peerRestored.imageBytes);

      txCodec.dispose();
      rxCodec.dispose();
    }
  }, 60_000);

  it('completes KEYX_INIT -> KEYX_REPLY ECDH handshake over the harsh analog radio channel', async () => {
    const aliceTx = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
      mode: 'tx-only',
    });
    const bobRx = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(aliceTx, bobRx);

    const aliceState = await createKeyxInit();
    const initFrame = buildKeyxPacket(0x1101, aliceState.packet);

    const initAir = concatPcm([
      synthesizeWakePilot(48_000, 550, { guardMs: 35 }),
      aliceTx.encodeChunk(initFrame, { tailSilenceMs: 100 }).pcm,
      generateSilence(48_000, 250),
    ]);
    const bobRxAudio = simulateHarshWalkieChannel(initAir, 48_000, 0.05, 0x12345678);

    const initDecoded = [
      ...bobRx.decodeSamples(bobRxAudio),
      ...bobRx.flushRxSilence(450),
    ];
    expect(initDecoded.length).toBe(1);
    const parsedInit = parseKeyxPacket(parseChunk(initDecoded[0]!));

    const accepted = await acceptKeyxInitAndCreateReply(parsedInit.keyxPayload);
    const replyFrame = buildKeyxPacket(parsedInit.msgId, accepted.packet);

    // Reverse direction (Bob -> Alice) over harsh channel
    bobRx.dispose();
    aliceTx.dispose();
    const bobTx = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
      mode: 'tx-only',
    });
    const aliceRx = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(bobTx, aliceRx);

    const replyAir = concatPcm([
      synthesizeWakePilot(48_000, 550, { guardMs: 35 }),
      bobTx.encodeChunk(replyFrame, { tailSilenceMs: 100 }).pcm,
      generateSilence(48_000, 250),
    ]);
    const aliceRxAudio = simulateHarshWalkieChannel(replyAir, 48_000, 0.05, 0x87654321);
    const replyDecoded = [
      ...aliceRx.decodeSamples(aliceRxAudio),
      ...aliceRx.flushRxSilence(450),
    ];
    expect(replyDecoded.length).toBe(1);
    const parsedReply = parseKeyxPacket(parseChunk(replyDecoded[0]!));
    const aliceCode = await completeKeyxReply(parsedReply.keyxPayload, aliceState);

    expect(aliceCode).toBe(accepted.peerCode);
    expect(aliceCode).toMatch(/^SRC-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  }, 30_000);

  it('round-trips encodeWavPcm16 -> parseWavPcm for PCM16, IEEE float32, stereo downmix, resampling, and rejects corrupt WAVs', () => {
    const sr = 48_000;
    const mono = new Float32Array(4800);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = 0.6 * Math.sin((2 * Math.PI * 1000 * i) / sr);
    }

    // 1. PCM16 mono round-trip
    const wavBytes = encodeWavPcm16(mono, sr, 1);
    const parsed16 = parseWavPcm(wavBytes);
    expect(parsed16.sampleRate).toBe(sr);
    expect(parsed16.channels).toBe(1);
    expect(parsed16.bitsPerSample).toBe(16);
    expect(parsed16.samples.length).toBe(mono.length);
    for (let i = 0; i < mono.length; i++) {
      expect(Math.abs(parsed16.samples[i]! - mono[i]!)).toBeLessThan(0.0002);
    }

    // 2. IEEE Float32 stereo + JUNK extra chunk + resample 44,100 -> 48,000 Hz
    const sr44 = 44_100;
    const frames44 = 4410;
    const junkLen = 10;
    const dataBytes = frames44 * 2 * 4;
    const buf = new Uint8Array(44 + 8 + junkLen + dataBytes);
    const dv = new DataView(buf.buffer);
    buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    dv.setUint32(4, buf.byteLength - 8, true);
    buf.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    buf.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 3, true); // IEEE float
    dv.setUint16(22, 2, true); // stereo
    dv.setUint32(24, sr44, true);
    dv.setUint32(28, sr44 * 8, true);
    dv.setUint16(32, 8, true);
    dv.setUint16(34, 32, true);
    buf.set([0x4a, 0x55, 0x4e, 0x4b], 36); // JUNK
    dv.setUint32(40, junkLen, true);
    const dataHeaderOff = 44 + junkLen;
    buf.set([0x64, 0x61, 0x74, 0x61], dataHeaderOff); // data
    dv.setUint32(dataHeaderOff + 4, dataBytes, true);
    for (let i = 0; i < frames44; i++) {
      const s = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / sr44);
      dv.setFloat32(dataHeaderOff + 8 + i * 8, s, true);
      dv.setFloat32(dataHeaderOff + 8 + i * 8 + 4, s, true);
    }

    const parsedFloat = parseWavPcm(buf, 48_000);
    expect(parsedFloat.sourceSampleRate).toBe(44_100);
    expect(parsedFloat.sampleRate).toBe(48_000);
    expect(parsedFloat.channels).toBe(2);
    expect(parsedFloat.bitsPerSample).toBe(32);
    expect(parsedFloat.samples.length).toBe(Math.ceil((frames44 * 48_000) / 44_100));

    // 3. Out-of-order data chunk BEFORE fmt chunk + 24-bit PCM mono
    const frames24 = 240;
    const data24Bytes = frames24 * 3;
    const oooBuf = new Uint8Array(12 + 8 + data24Bytes + 8 + 16);
    const oooDv = new DataView(oooBuf.buffer);
    oooBuf.set([0x52, 0x49, 0x46, 0x46], 0);
    oooDv.setUint32(4, oooBuf.byteLength - 8, true);
    oooBuf.set([0x57, 0x41, 0x56, 0x45], 8);
    oooBuf.set([0x64, 0x61, 0x74, 0x61], 12); // data first
    oooDv.setUint32(16, data24Bytes, true);
    for (let i = 0; i < frames24; i++) {
      const sample24 = Math.round(0.25 * Math.sin((2 * Math.PI * 1000 * i) / 48_000) * 8_388_607);
      const v = sample24 < 0 ? sample24 + 0x1000000 : sample24;
      const off = 20 + i * 3;
      oooBuf[off] = v & 0xff;
      oooBuf[off + 1] = (v >> 8) & 0xff;
      oooBuf[off + 2] = (v >> 16) & 0xff;
    }
    const fmtOff = 20 + data24Bytes;
    oooBuf.set([0x66, 0x6d, 0x74, 0x20], fmtOff); // fmt second
    oooDv.setUint32(fmtOff + 4, 16, true);
    oooDv.setUint16(fmtOff + 8, 1, true); // PCM
    oooDv.setUint16(fmtOff + 10, 1, true); // mono
    oooDv.setUint32(fmtOff + 12, 48_000, true);
    oooDv.setUint32(fmtOff + 16, 48_000 * 3, true);
    oooDv.setUint16(fmtOff + 20, 3, true);
    oooDv.setUint16(fmtOff + 22, 24, true);

    const parsedOoo = parseWavPcm(oooBuf);
    expect(parsedOoo.bitsPerSample).toBe(24);
    expect(parsedOoo.sampleRate).toBe(48_000);
    expect(parsedOoo.samples.length).toBe(frames24);
    expect(Math.abs(parsedOoo.samples[12]! - 0.25)).toBeLessThan(0.001);

    // 4. Reject malformed inputs cleanly
    expect(() => parseWavPcm(new Uint8Array(12))).toThrow(WavFileError);
    expect(() => parseWavPcm(new Uint8Array(64))).toThrow(WavFileError);
  });

  it('survives harsh analog walkie channel on DT_FASTEST multi-chunk payload', async () => {
    const { masterCode, masterPublicKeyHex } = await loadEnvFromRepo();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x62a3;
    const envelope = await encodeEnvelope({
      text: 'DT_FASTEST HARSH RF CHECK',
      unixTimeSec: 1_764_510_500,
      imageFormat: ImageFormat.WEBP,
      imageBytes: makeFakeWebPBytes(200),
    });
    const { blob, totalChunks } = await encryptMessage({
      plaintext: envelope,
      msgId,
      peerCode,
      masterPublicKeyHex,
    });
    const txFrames = chunkPayload(blob, msgId);
    expect(txFrames.length).toBe(3);

    const txCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FASTEST,
      hardwareSampleRate: 48_000,
      mode: 'tx-only',
    });
    const rxCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FASTEST,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(txCodec, rxCodec);

    const emitted: Float32Array[] = [];
    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: (frame) => txCodec.encodeChunk(frame, { tailSilenceMs: 100 }).pcm,
        synthesizePilot: (durationMs, guardMs) =>
          synthesizeWakePilot(48_000, durationMs, { guardMs }),
        playPcm: async (pcm) => {
          emitted.push(pcm);
        },
        sleep: async (ms) => {
          emitted.push(generateSilence(48_000, ms));
        },
      },
      RadioProfileId.DT_FASTEST,
    );
    const txRes = await scheduler.transmitAll(txFrames, { interChunkGapMs: 200 });
    expect(txRes.status).toBe('completed');

    const rxAudio = simulateHarshWalkieChannel(concatPcm(emitted), 48_000, 0.05, 0xabcdef01);
    const reassembler = new ReassemblyManager();
    for (let off = 0; off < rxAudio.length; off += 1024) {
      const block = rxAudio.subarray(off, Math.min(off + 1024, rxAudio.length));
      for (const raw of rxCodec.decodeSamples(block)) {
        reassembler.ingestChunk(parseChunk(raw));
      }
    }
    for (const trailing of rxCodec.flushRxSilence(450)) {
      reassembler.ingestChunk(parseChunk(trailing));
    }

    expect(reassembler.getProgress(msgId)?.complete).toBe(true);
    const assembled = reassembler.assemblePrimary(msgId)!;
    const peerRestored = await decodeEnvelope(
      await decryptWithPeerCode(assembled, { msgId, totalChunks, peerCode, masterPublicKeyHex }),
    );
    expect(peerRestored.text).toBe('DT_FASTEST HARSH RF CHECK');
    const masterRestored = await decodeEnvelope(
      await decryptWithMasterCode(assembled, {
        msgId,
        totalChunks,
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
      }),
    );
    expect(masterRestored.imageBytes.length).toBe(200);
  }, 60_000);
});
