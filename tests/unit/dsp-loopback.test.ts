import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIO_GAIN_VALUES,
  AudioGainProfile,
  BAND_HIGH_HZ,
  BAND_LOW_HZ,
  buildRadioMicConstraints,
  extractBandSpectrumBins,
} from '../../src/audio/audio-engine.js';
import { computeSpectrumAnalysis, createDspWorkerSession } from '../../src/audio/dsp.worker.js';
import {
  GGWAVE_MAX_INSTANCES,
  GgwaveCodec,
  GgwaveCodecError,
  WAKE_PILOT_FREQUENCY_HZ,
  generateSilence,
  getActiveGgwaveInstanceCount,
  synthesizeWakePilot,
} from '../../src/audio/ggwave-codec.js';
import { ModemRxAccumulator, WORKLET_BLOCK_SAMPLES } from '../../src/audio/modem-rx.worklet.js';
import { RadioScheduler, type RadioTxBackend } from '../../src/audio/radio-scheduler.js';
import { deriveMasterKeyPair } from '../../src/crypto/p256-math.js';
import {
  decryptWithMasterCode,
  decryptWithPeerCode,
  encryptMessage,
  generatePeerEncryptionCode,
} from '../../src/crypto/webcrypto-e2ee.js';
import { buildNackPacket, chunkPayload, parseChunk, parseNackPacket } from '../../src/protocol/chunker.js';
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

/**
 * Simulates an analog Baofeng UV-5R / BF-888S 300-3,000 Hz voice bandpass channel
 * (2nd-order Butterworth HPF @ 300 Hz + LPF @ 3,000 Hz) plus mild deterministic AWGN noise.
 */
function simulateBaofengChannel(
  input: Float32Array,
  sampleRate = 48_000,
  noiseAmplitude = 0.004,
): Float32Array {
  // Biquad high-pass @ 300 Hz, Q = 0.7071
  const applyBiquad = (
    buf: Float32Array,
    type: 'hpf' | 'lpf',
    freqHz: number,
    q = Math.SQRT1_2,
  ): Float32Array => {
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
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha;

    const nb0 = b0 / a0;
    const nb1 = b1 / a0;
    const nb2 = b2 / a0;
    const na1 = a1 / a0;
    const na2 = a2 / a0;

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
  };

  const hp = applyBiquad(input, 'hpf', 300);
  const bp = applyBiquad(hp, 'lpf', 3_000);

  // Deterministic LCG + Box-Muller mild AWGN
  let seed = 0x517cc1b7;
  const nextUniform = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 1) / 4294967297;
  };
  for (let i = 0; i < bp.length; i += 2) {
    const u1 = nextUniform();
    const u2 = nextUniform();
    const mag = noiseAmplitude * Math.sqrt(-2 * Math.log(u1));
    const z0 = mag * Math.cos(2 * Math.PI * u2);
    const z1 = mag * Math.sin(2 * Math.PI * u2);
    bp[i] = bp[i]! + z0;
    if (i + 1 < bp.length) {
      bp[i + 1] = bp[i + 1]! + z1;
    }
  }
  return bp;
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
    bytes[i] = (i * 43 + 7) & 0xff;
  }
  return bytes;
}

describe('Real ggwave WASM DSP loopback, Baofeng bandpass channel, and E2EE integration', () => {
  const codecsToDispose: GgwaveCodec[] = [];

  afterEach(() => {
    while (codecsToDispose.length > 0) {
      codecsToDispose.pop()?.dispose();
    }
  });

  it('synthesizes pure 1,000 Hz wake pilot outside 1,125-2,578 Hz DT band with 35 ms clean guard', () => {
    const sr = 48_000;
    const pilot = synthesizeWakePilot(sr, 550, { guardMs: 35 });
    expect(pilot.length).toBe(Math.round(((550 + 35) / 1000) * sr));

    // Verify 35 ms tail guard is pure zero silence
    const guardStart = Math.round((550 / 1000) * sr);
    let maxGuardSample = 0;
    for (let i = guardStart; i < pilot.length; i++) {
      const abs = Math.abs(pilot[i]!);
      if (abs > maxGuardSample) maxGuardSample = abs;
    }
    expect(maxGuardSample).toBe(0);

    // FFT of steady-state pilot segment peaks near 1,000 Hz (bin ~21 @ 1024-pt 48kHz)
    const fftSlice = pilot.subarray(4096, 4096 + 1024);
    const spec = computeSpectrumAnalysis(fftSlice, sr, 1024);
    expect(spec.peakFrequencyHz).toBeGreaterThan(950);
    expect(spec.peakFrequencyHz).toBeLessThan(1_050);
    expect(WAKE_PILOT_FREQUENCY_HZ).toBe(1_000);
    expect(spec.bandEnergyRatio300To3000).toBeGreaterThan(0.99);
  });

  it('enforces GGWAVE_MAX_INSTANCES = 4 and recycles slots cleanly on dispose()', async () => {
    const baseCount = getActiveGgwaveInstanceCount();
    const c1 = await GgwaveCodec.create({ profileId: RadioProfileId.DT_FAST, mode: 'tx-and-rx' });
    codecsToDispose.push(c1);
    const c2 = await GgwaveCodec.create({ profileId: RadioProfileId.DT_FAST, mode: 'tx-and-rx' });
    codecsToDispose.push(c2);

    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + 4);
    await expect(
      GgwaveCodec.create({ profileId: RadioProfileId.DT_FAST, mode: 'tx-only' }),
    ).rejects.toThrow(GgwaveCodecError);
    expect(GGWAVE_MAX_INSTANCES).toBe(4);

    c2.dispose();
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + 2);
    const c3 = await GgwaveCodec.create({ profileId: RadioProfileId.DT_FASTEST, mode: 'tx-and-rx' });
    codecsToDispose.push(c3);
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + 4);
  });

  it('runs real ggwave.wasm multi-chunk TX -> 300-3,000 Hz Baofeng bandpass + AWGN -> RX -> ReassemblyManager -> Peer & Master decrypt', async () => {
    const { masterCode, masterPublicKeyHex } = await loadEnvFromRepo();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x4b21;

    const plaintextEnvelope = await encodeEnvelope({
      text: 'GRID 55.95N 03.18W - WATER CACHE SECURED',
      unixTimeSec: 1_764_500_123,
      imageFormat: ImageFormat.WEBP,
      imageBytes: makeFakeWebPBytes(260), // Produces 3 chunks
    });

    const { blob, totalChunks } = await encryptMessage({
      plaintext: plaintextEnvelope,
      msgId,
      peerCode,
      masterPublicKeyHex,
    });
    expect(totalChunks).toBe(3);

    const txFrames = chunkPayload(blob, msgId);
    expect(txFrames.length).toBe(3);

    // Use AUDIBLE_FAST_BANDPASS (sampleRate = 20,480 Hz -> 800-2,700 Hz tones inside 300-3,000 Hz Baofeng passband!)
    const txCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: 48_000,
      volume: 25,
      mode: 'tx-only',
    });
    codecsToDispose.push(txCodec);

    const rxCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(rxCodec);

    // Verify TX waveform spectrum sits inside 300-3,000 Hz Baofeng passband
    const firstChunkEncoded = txCodec.encodeChunk(txFrames[0]!, { tailSilenceMs: 100 });
    const midStart = Math.min(24_000, Math.max(0, firstChunkEncoded.frameSamples - 2048));
    const txSpectrum = computeSpectrumAnalysis(
      firstChunkEncoded.pcm.subarray(midStart, midStart + 1024),
      48_000,
      1024,
    );
    expect(txSpectrum.bandEnergyRatio300To3000).toBeGreaterThan(0.95);
    expect(txSpectrum.peakFrequencyHz).toBeGreaterThanOrEqual(750);
    expect(txSpectrum.peakFrequencyHz).toBeLessThanOrEqual(2_800);

    // Schedule full multi-chunk TX with wake pilot + 200 ms inter-chunk gaps
    const emittedSegments: Float32Array[] = [];
    const backend: RadioTxBackend = {
      sampleRate: 48_000,
      encodeChunk: (frame) => txCodec.encodeChunk(frame, { tailSilenceMs: 100 }).pcm,
      synthesizePilot: (durationMs, guardMs) =>
        synthesizeWakePilot(48_000, durationMs, { guardMs }),
      playPcm: async (pcm) => {
        emittedSegments.push(pcm);
      },
      sleep: async (ms) => {
        emittedSegments.push(generateSilence(48_000, ms));
      },
    };

    const scheduler = new RadioScheduler(backend, RadioProfileId.AUDIBLE_FAST_BANDPASS);
    const txResult = await scheduler.transmitAll(txFrames, { interChunkGapMs: 200 });
    expect(txResult.status).toBe('completed');
    expect(txResult.transmittedChunkIndices).toEqual([0, 1, 2]);

    const fullAirSignal = concatPcm(emittedSegments);
    const baofengReceivedAudio = simulateBaofengChannel(fullAirSignal, 48_000, 0.0035);

    // Feed through AudioWorklet 1024-sample accumulator -> GgwaveCodec RX -> ReassemblyManager
    const accumulator = new ModemRxAccumulator(32);
    const reassembler = new ReassemblyManager();

    for (let i = 0; i < baofengReceivedAudio.length; i += 128) {
      const quantum = baofengReceivedAudio.subarray(
        i,
        Math.min(i + 128, baofengReceivedAudio.length),
      );
      accumulator.pushSamples(quantum, (block) => {
        const decodedFrames = rxCodec.decodeSamples(block);
        accumulator.recycleBuffer(block.buffer);
        for (const rawFrame of decodedFrames) {
          const parsed = parseChunk(rawFrame);
          reassembler.ingestChunk(parsed);
        }
      });
    }

    for (const trailing of rxCodec.flushRxSilence(400)) {
      reassembler.ingestChunk(parseChunk(trailing));
    }

    const progress = reassembler.getProgress(msgId);
    expect(progress?.complete).toBe(true);
    expect(progress?.received).toBe(3);

    const reassembledBlob = reassembler.assemblePrimary(msgId);
    expect(reassembledBlob).not.toBeNull();

    // Decrypt using Peer Encryption Code
    const peerPlaintext = await decryptWithPeerCode(reassembledBlob!, {
      msgId,
      totalChunks,
      peerCode,
      masterPublicKeyHex,
    });
    const peerMsg = await decodeEnvelope(peerPlaintext);
    expect(peerMsg.text).toBe('GRID 55.95N 03.18W - WATER CACHE SECURED');
    expect(peerMsg.imageFormat).toBe(ImageFormat.WEBP);
    expect(peerMsg.imageBytes.length).toBe(260);

    // Decrypt the exact same RF-captured blob using .env MASTER_UNLOCK_CODE (no peer code!)
    const masterPlaintext = await decryptWithMasterCode(reassembledBlob!, {
      msgId,
      totalChunks,
      masterCode,
      expectedMasterPubHex: masterPublicKeyHex,
    });
    const masterMsg = await decodeEnvelope(masterPlaintext);
    expect(masterMsg.text).toBe(peerMsg.text);
    expect(masterMsg.imageBytes).toEqual(peerMsg.imageBytes);
  }, 30_000);

  it('recovers a dropped chunk over real ggwave.wasm via CTRL_NACK and selective transmitChunks(indices)', async () => {
    const peerCode = generatePeerEncryptionCode();
    const { masterPublicKeyHex } = await loadEnvFromRepo();
    const msgId = 0x7712;

    const envelope = await encodeEnvelope({
      text: 'RESUPPLY ETA 0430Z',
      unixTimeSec: 1_764_500_456,
      imageFormat: ImageFormat.WEBP,
      imageBytes: makeFakeWebPBytes(250),
    });
    const { blob, totalChunks } = await encryptMessage({
      plaintext: envelope,
      msgId,
      peerCode,
      masterPublicKeyHex,
    });
    const allFrames = chunkPayload(blob, msgId);
    expect(totalChunks).toBe(3);

    const txCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: 48_000,
      mode: 'tx-only',
    });
    codecsToDispose.push(txCodec);

    const rxCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(rxCodec);

    const reassembler = new ReassemblyManager();

    // Initial pass intentionally drops chunk index 1 (simulating FM squelch fade)
    const initialAirParts: Float32Array[] = [
      synthesizeWakePilot(48_000, 550, { guardMs: 35 }),
      txCodec.encodeChunk(allFrames[0]!, { tailSilenceMs: 100 }).pcm,
      generateSilence(48_000, 200),
      txCodec.encodeChunk(allFrames[2]!, { tailSilenceMs: 100 }).pcm,
      generateSilence(48_000, 300),
    ];
    const initialRxAudio = simulateBaofengChannel(concatPcm(initialAirParts), 48_000, 0.002);
    for (const f of rxCodec.decodeSamples(initialRxAudio)) {
      reassembler.ingestChunk(parseChunk(f));
    }
    for (const f of rxCodec.flushRxSilence(300)) {
      reassembler.ingestChunk(parseChunk(f));
    }

    const partialProgress = reassembler.getProgress(msgId);
    expect(partialProgress?.complete).toBe(false);
    expect(partialProgress?.missingIndices).toEqual([1]);

    // Receiver builds CTRL_NACK frame requesting missing index [1]
    const nackFrame = buildNackPacket(msgId, totalChunks, partialProgress!.missingIndices);
    const parsedNack = parseNackPacket(parseChunk(nackFrame));
    expect(parsedNack.missingIndices).toEqual([1]);

    // Transmitter selectively retransmits ONLY missing index [1] via RadioScheduler
    const retransmitSegments: Float32Array[] = [];
    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: (frame) => txCodec.encodeChunk(frame, { tailSilenceMs: 100 }).pcm,
        synthesizePilot: (durationMs, guardMs) =>
          synthesizeWakePilot(48_000, durationMs, { guardMs }),
        playPcm: async (pcm) => {
          retransmitSegments.push(pcm);
        },
        sleep: async (ms) => {
          retransmitSegments.push(generateSilence(48_000, ms));
        },
      },
      RadioProfileId.AUDIBLE_FAST_BANDPASS,
    );

    const nackTxResult = await scheduler.transmitChunks(allFrames, parsedNack.missingIndices);
    expect(nackTxResult.status).toBe('completed');
    expect(nackTxResult.transmittedChunkIndices).toEqual([1]);

    const retransmitAudio = simulateBaofengChannel(concatPcm(retransmitSegments), 48_000, 0.002);
    for (const f of rxCodec.decodeSamples(retransmitAudio)) {
      reassembler.ingestChunk(parseChunk(f));
    }
    for (const f of rxCodec.flushRxSilence(300)) {
      reassembler.ingestChunk(parseChunk(f));
    }

    expect(reassembler.getProgress(msgId)?.complete).toBe(true);
    const assembled = reassembler.assemblePrimary(msgId)!;
    const restored = await decodeEnvelope(
      await decryptWithPeerCode(assembled, { msgId, totalChunks, peerCode, masterPublicKeyHex }),
    );
    expect(restored.text).toBe('RESUPPLY ETA 0430Z');
  }, 30_000);

  it('supports RadioScheduler cancellation and DspWorkerSession + AudioEngine utilities', async () => {
    const abortController = new AbortController();
    const played: number[] = [];

    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: () => new Float32Array(1024),
        synthesizePilot: () => new Float32Array(1024),
        playPcm: async (_pcm, signal) => {
          if (signal.aborted) throw new Error('aborted');
          played.push(1);
          // 1 = pilot, 2 = chunk 0, 3 = chunk 1 -> abort during chunk 1 so chunk 0 completes
          if (played.length === 3) {
            abortController.abort();
          }
        },
        sleep: async () => {},
      },
      RadioProfileId.DT_FAST,
    );

    const res = await scheduler.transmitAll(
      [new Uint8Array(20), new Uint8Array(20), new Uint8Array(20)],
      { signal: abortController.signal },
    );
    expect(res.status).toBe('cancelled');
    expect(res.transmittedChunkIndices).toEqual([0]);

    // Test DspWorkerSession end-to-end
    const workerSession = createDspWorkerSession();
    const initRes = await workerSession.handleRequest({
      id: 'w1',
      op: 'init',
      profileId: RadioProfileId.DT_FASTEST,
      hardwareSampleRate: 48_000,
    });
    expect(initRes.ok).toBe(true);

    const frame = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0xff, 0x00, 0xfe]);
    const pilotRes = await workerSession.handleRequest({
      id: 'w2',
      op: 'synthesizePilot',
      durationMs: 200,
      guardMs: 50,
    });
    const encRes = await workerSession.handleRequest({
      id: 'w3',
      op: 'encodeChunk',
      chunkBytes: frame,
      tailSilenceMs: 150,
    });
    expect(pilotRes.ok).toBe(true);
    expect(encRes.ok).toBe(true);

    const pilotPcm = (pilotRes as { ok: true; result: { pcm: Float32Array } }).result.pcm;
    const chunkPcm = (encRes as { ok: true; result: { pcm: Float32Array } }).result.pcm;
    const combined = concatPcm([pilotPcm, chunkPcm, generateSilence(48_000, 300)]);

    const decRes = await workerSession.handleRequest({
      id: 'w4',
      op: 'decodeSamples',
      samples: combined,
      computeSpectrum: true,
    });
    expect(decRes.ok).toBe(true);
    const decoded = (
      decRes as {
        ok: true;
        result: { frames: Uint8Array[]; spectrum: { bandEnergyRatio300To3000: number } };
      }
    ).result;
    expect(decoded.frames.length).toBe(1);
    expect(decoded.frames[0]).toEqual(frame);
    expect(decoded.spectrum.bandEnergyRatio300To3000).toBeGreaterThan(0.5);

    const disposeRes = await workerSession.handleRequest({ id: 'w5', op: 'dispose' });
    expect(disposeRes.ok).toBe(true);

    // Test AudioEngine constraints, gain profiles, and 300-3,000 Hz spectrum slice
    const constraints = buildRadioMicConstraints(48_000);
    const audioTrack = constraints.audio as MediaTrackConstraints;
    expect(audioTrack.echoCancellation).toEqual({ ideal: false });
    expect(audioTrack.noiseSuppression).toEqual({ ideal: false });
    expect(audioTrack.autoGainControl).toEqual({ ideal: false });
    expect(AUDIO_GAIN_VALUES[AudioGainProfile.K1_ATTENUATED]).toBeLessThan(
      AUDIO_GAIN_VALUES[AudioGainProfile.ACOUSTIC],
    );

    const fakeFft = new Float32Array(1024).fill(-90);
    fakeFft[64] = -12; // 64 * (48000 / 2048) = 1,500 Hz inside 300-3,000 Hz
    const snap = extractBandSpectrumBins(fakeFft, 48_000, 2048, BAND_LOW_HZ, BAND_HIGH_HZ);
    expect(snap.peakDb).toBe(-12);
    expect(snap.peakFrequencyHz).toBeCloseTo(1500, 1);

    // Test ModemRxAccumulator dBFS calculation & exact 1024-sample blocking
    const acc = new ModemRxAccumulator(4);
    const blocks: Float32Array[] = [];
    const sine = new Float32Array(WORKLET_BLOCK_SAMPLES * 2);
    for (let i = 0; i < sine.length; i++) {
      sine[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48_000);
    }
    for (let i = 0; i < sine.length; i += 128) {
      acc.pushSamples(sine.subarray(i, i + 128), (b, rmsDb, peakDb) => {
        blocks.push(b);
        expect(peakDb).toBeCloseTo(-6.02, 1);
        expect(rmsDb).toBeCloseTo(-9.03, 1);
        acc.recycleBuffer(b.buffer);
      });
    }
    expect(blocks.length).toBe(2);
  });

  it('decodes DT_FAST and AUDIBLE_FAST_BANDPASS at 44,100 Hz hardware sample rate and preserves codec on invalid reconfigure()', async () => {
    // 44.1 kHz Safari/macOS/Windows hardware sample rate requires rxBlockSamples = 941 (not clamped to 1024)
    const dtCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 44_100,
      mode: 'tx-and-rx',
    });
    codecsToDispose.push(dtCodec);
    expect(dtCodec.rxBlockSizeSamples).toBe(941);

    // Invalid reconfigure must throw without destroying the active instance
    expect(() => dtCodec.reconfigure(RadioProfileId.DT_FAST, -1)).toThrow(GgwaveCodecError);
    expect(dtCodec.isDisposed).toBe(false);

    const payload44 = new Uint8Array(32).map((_, idx) => (idx * 13 + 5) & 0xff);
    const enc44 = dtCodec.encodeChunk(payload44, { tailSilenceMs: 100 });
    const rx44 = [
      ...dtCodec.decodeSamples(generateSilence(44_100, 100)),
      ...dtCodec.decodeSamples(enc44.pcm),
      ...dtCodec.flushRxSilence(350),
    ];
    expect(rx44.length).toBe(1);
    expect(rx44[0]).toEqual(payload44);

    dtCodec.reconfigure(RadioProfileId.AUDIBLE_FAST_BANDPASS, 44_100);
    expect(dtCodec.rxBlockSizeSamples).toBe(2205);
    const encBp44 = dtCodec.encodeChunk(payload44, { tailSilenceMs: 100 });
    const rxBp44 = [
      ...dtCodec.decodeSamples(generateSilence(44_100, 100)),
      ...dtCodec.decodeSamples(encBp44.pcm),
      ...dtCodec.flushRxSilence(350),
    ];
    expect(rxBp44.length).toBe(1);
    expect(rxBp44[0]).toEqual(payload44);
  });

  it('decodes 24/24 (100%) random 140-byte frames and multi-chunk Baofeng bandpass loopback on AUDIBLE_NORMAL_BANDPASS @ 48,000 Hz', async () => {
    const { masterCode, masterPublicKeyHex } = await loadEnvFromRepo();
    const peerCode = generatePeerEncryptionCode();
    const msgId = 0x91e4;

    const txCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: 48_000,
      volume: 25,
      mode: 'tx-only',
    });
    codecsToDispose.push(txCodec);

    const rxCodec = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: 48_000,
      mode: 'rx-only',
    });
    codecsToDispose.push(rxCodec);

    // 1. Verify 24/24 (100%, 0 drops) across deterministic pseudo-random 140-byte encrypted frames
    let seed = 0x13579bdf;
    const nextByte = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 24) & 0xff;
    };

    for (let trial = 0; trial < 24; trial++) {
      const frame = new Uint8Array(140);
      for (let j = 0; j < frame.length; j++) {
        frame[j] = nextByte();
      }
      const encoded = txCodec.encodeChunk(frame, { tailSilenceMs: 100 });
      const filtered = simulateBaofengChannel(encoded.pcm, 48_000, 0.003);

      // Stream in irregular 128-sample blocks to verify continuous streaming phase across decodeSamples()
      const decoded: Uint8Array[] = [];
      for (let off = 0; off < filtered.length; off += 128) {
        decoded.push(
          ...rxCodec.decodeSamples(filtered.subarray(off, Math.min(off + 128, filtered.length))),
        );
      }
      decoded.push(...rxCodec.flushRxSilence(350));

      expect(decoded.length, `Trial ${trial} dropped or duplicated frame`).toBe(1);
      expect(decoded[0], `Trial ${trial} payload mismatch`).toEqual(frame);
    }

    // 2. Full multi-chunk E2EE loopback with wake pilot, inter-chunk gaps, Baofeng bandpass + AWGN
    const envelope = await encodeEnvelope({
      text: 'AUDIBLE NORMAL BANDPASS MULTI-CHUNK CHECK',
      unixTimeSec: 1_764_501_000,
      imageFormat: ImageFormat.WEBP,
      imageBytes: makeFakeWebPBytes(240), // 3 encrypted chunks
    });
    const { blob, totalChunks } = await encryptMessage({
      plaintext: envelope,
      msgId,
      peerCode,
      masterPublicKeyHex,
    });
    expect(totalChunks).toBe(3);
    const txFrames = chunkPayload(blob, msgId);

    const emittedSegments: Float32Array[] = [];
    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: (f) => txCodec.encodeChunk(f, { tailSilenceMs: 100 }).pcm,
        synthesizePilot: (durationMs, guardMs) =>
          synthesizeWakePilot(48_000, durationMs, { guardMs }),
        playPcm: async (pcm) => {
          emittedSegments.push(pcm);
        },
        sleep: async (ms) => {
          emittedSegments.push(generateSilence(48_000, ms));
        },
      },
      RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    );
    const txResult = await scheduler.transmitAll(txFrames, { interChunkGapMs: 200 });
    expect(txResult.status).toBe('completed');

    const rxAudio = simulateBaofengChannel(concatPcm(emittedSegments), 48_000, 0.0035);
    const accumulator = new ModemRxAccumulator(32);
    const reassembler = new ReassemblyManager();

    for (let i = 0; i < rxAudio.length; i += 128) {
      accumulator.pushSamples(
        rxAudio.subarray(i, Math.min(i + 128, rxAudio.length)),
        (block) => {
          for (const raw of rxCodec.decodeSamples(block)) {
            reassembler.ingestChunk(parseChunk(raw));
          }
          accumulator.recycleBuffer(block.buffer);
        },
      );
    }
    for (const trailing of rxCodec.flushRxSilence(400)) {
      reassembler.ingestChunk(parseChunk(trailing));
    }

    expect(reassembler.getProgress(msgId)?.complete).toBe(true);
    const reassembled = reassembler.assemblePrimary(msgId)!;
    const restoredPeer = await decodeEnvelope(
      await decryptWithPeerCode(reassembled, { msgId, totalChunks, peerCode, masterPublicKeyHex }),
    );
    expect(restoredPeer.text).toBe('AUDIBLE NORMAL BANDPASS MULTI-CHUNK CHECK');
    expect(restoredPeer.imageBytes.length).toBe(240);

    const restoredMaster = await decodeEnvelope(
      await decryptWithMasterCode(reassembled, {
        msgId,
        totalChunks,
        masterCode,
        expectedMasterPubHex: masterPublicKeyHex,
      }),
    );
    expect(restoredMaster.text).toBe(restoredPeer.text);
  }, 60_000);

  it('decodes 12/12 random 140-byte frames on AUDIBLE_NORMAL_BANDPASS @ 44,100 Hz, fallback polyphase @ 48,001 Hz, and resetRxBuffer()', async () => {
    const tx44 = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: 44_100,
      mode: 'tx-only',
    });
    const rx44 = await GgwaveCodec.create({
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: 44_100,
      mode: 'rx-only',
    });
    codecsToDispose.push(tx44, rx44);

    let seed = 0x2468ace1;
    const nextByte = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 24) & 0xff;
    };

    const steps = [64, 128, 333, 1024];
    for (let t = 0; t < 12; t++) {
      const frame = new Uint8Array(140);
      for (let i = 0; i < frame.length; i++) frame[i] = nextByte();
      const encoded = tx44.encodeChunk(frame, { tailSilenceMs: 100 });
      const filtered = simulateBaofengChannel(encoded.pcm, 44_100, 0.0025);
      const decoded: Uint8Array[] = [];
      let off = 0;
      let s = 0;
      while (off < filtered.length) {
        const step = steps[s++ % steps.length]!;
        decoded.push(...rx44.decodeSamples(filtered.subarray(off, Math.min(off + step, filtered.length))));
        off += step;
      }
      decoded.push(...rx44.flushRxSilence(350));
      expect(decoded.length, `44.1 kHz trial ${t}`).toBe(1);
      expect(decoded[0]).toEqual(frame);
    }

    // Verify fallback 2048-phase polyphase table (stepDen > 4096) and resetRxBuffer()
    tx44.reconfigure(RadioProfileId.AUDIBLE_NORMAL_BANDPASS, 48_001);
    rx44.reconfigure(RadioProfileId.AUDIBLE_NORMAL_BANDPASS, 48_001);
    rx44.decodeSamples(generateSilence(48_001, 50));
    rx44.resetRxBuffer();
    const oddFrame = new Uint8Array(140).map((_, i) => (i * 31 + 9) & 0xff);
    const encOdd = tx44.encodeChunk(oddFrame, { tailSilenceMs: 100 });
    const decOdd = [
      ...rx44.decodeSamples(encOdd.pcm),
      ...rx44.flushRxSilence(350),
    ];
    expect(decOdd.length).toBe(1);
    expect(decOdd[0]).toEqual(oddFrame);
  }, 45_000);

  it('decodes DT_FAST at 88.2 / 96 / 192 kHz without NaN/OOB crashes and fixes standalone DT_NORMAL / DT_FAST zero-lead decode', async () => {
    for (const hwRate of [88_200, 96_000, 192_000] as const) {
      const tx = await GgwaveCodec.create({
        profileId: RadioProfileId.DT_FAST,
        hardwareSampleRate: hwRate,
        mode: 'tx-only',
      });
      const rx = await GgwaveCodec.create({
        profileId: RadioProfileId.DT_FAST,
        hardwareSampleRate: hwRate,
        mode: 'rx-only',
      });
      codecsToDispose.push(tx, rx);

      expect(rx.rxBlockSizeSamples).toBe(Math.round((1024 * hwRate) / 48_000));
      const frameLen = hwRate === 192_000 ? 32 : 140;
      const frame = new Uint8Array(frameLen).map((_, i) => (i * 43 + hwRate + 7) & 0xff);
      const enc = tx.encodeChunk(frame, { tailSilenceMs: 120 });
      for (let i = 0; i < enc.pcm.length; i++) {
        expect(Number.isFinite(enc.pcm[i]!)).toBe(true);
      }

      const decoded: Uint8Array[] = [];
      for (let off = 0; off < enc.pcm.length; off += 2048) {
        decoded.push(...rx.decodeSamples(enc.pcm.subarray(off, Math.min(off + 2048, enc.pcm.length))));
      }
      decoded.push(...rx.flushRxSilence(350));
      expect(decoded.length, `Failed 140B DT_FAST @ ${hwRate} Hz`).toBe(1);
      expect(decoded[0]).toEqual(frame);

      tx.dispose();
      rx.dispose();
    }

    // Standalone GgwaveCodec applies -75 dBFS decorrelation dither for noiseless zero-lead DT_NORMAL and DT_FAST
    for (const profileId of [RadioProfileId.DT_NORMAL, RadioProfileId.DT_FAST] as const) {
      const codec = await GgwaveCodec.create({
        profileId,
        hardwareSampleRate: 48_000,
        mode: 'tx-and-rx',
      });
      codecsToDispose.push(codec);

      for (let trial = 0; trial < 5; trial++) {
        codec.resetRxBuffer();
        const payload = new Uint8Array(24).map((_, i) => (i * 19 + trial * 37 + 3) & 0xff);
        const enc = codec.encodeChunk(payload, { tailSilenceMs: 0, volume: 25 });
        const decoded = [
          ...codec.decodeSamples(enc.pcm),
          ...codec.flushRxSilence(350),
        ];
        expect(decoded.length, `Zero-lead standalone ${profileId} trial ${trial}`).toBe(1);
        expect(decoded[0]).toEqual(payload);
      }
      codec.dispose();
    }
  }, 60_000);
});
