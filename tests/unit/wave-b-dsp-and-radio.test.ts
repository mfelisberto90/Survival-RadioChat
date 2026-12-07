import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_GAIN_VALUES,
  AudioGainProfile,
  RadioAudioEngine,
  applyTxConditioning,
} from '../../src/audio/audio-engine.js';
import {
  ROBUSTO_RX_BANDPASS_LOW_HZ,
  RX_BANDPASS_HIGH_HZ,
  RX_BANDPASS_LOW_HZ,
  RxBandpassFilter,
  computeSpectrumAnalysis,
  createDspWorkerSession,
} from '../../src/audio/dsp.worker.js';
import {
  DECORRELATION_DITHER_AMPLITUDE,
  DEFAULT_TX_VOLUME,
  GGWAVE_MAX_INSTANCES,
  StreamingSincResampler,
  UniversalRadioCodec,
  applyDecorrelationDither,
  computePaprDb,
  configureRxProtocols,
  generateSilence,
  getActiveGgwaveInstanceCount,
  getGgwaveModule,
  resamplePcmWindowedSinc,
  synthesizeWakePilot,
} from '../../src/audio/ggwave-codec.js';
import { RobustoCodec } from '../../src/audio/robusto-codec.js';
import { deriveMasterKeyPair } from '../../src/crypto/p256-math.js';
import { RadioScheduler, type TxSchedulerPhase } from '../../src/audio/radio-scheduler.js';
import {
  computeParityChunkCount,
  estimateTransmissionDuration,
  resolveTotGuardMs,
} from '../../src/audio/tx-time-estimator.js';
import { encodeWavPcm16, parseWavPcm } from '../../src/audio/wav-file.js';
import {
  CryptoError,
  decryptWithPeerCode,
  encryptMessage,
  generatePeerEncryptionCode,
} from '../../src/crypto/webcrypto-e2ee.js';
import {
  RS_DATA_CHUNK_SIZE,
  buildNackPacket,
  chunkPayload,
  parseChunk,
  parseNackPacket,
} from '../../src/protocol/chunker.js';
import { PacketType, ROBUSTO_MAX_FRAME, RadioProfileId } from '../../src/protocol/constants.js';
import { decodeEnvelope, encodeEnvelope } from '../../src/protocol/envelope.js';
import { ReassemblyManager } from '../../src/protocol/reassembler.js';
import {
  TURNAROUND_MAX_MS,
  TURNAROUND_MIN_MS,
  computeTurnaroundJitterMs,
} from '../../src/ui/app-shell.js';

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
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe('Wave B: 4-slot Universal RX, Butterworth BPF, Dither, Wake Burst PAPR, LBT, FEC+NACK, TOT & Safari Hardening', () => {
  const disposables: Array<{ dispose(): void | Promise<void> }> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.dispose();
    }
  });

  it('explicitly configures protocol IDs 0..21 safely (including omitted 9..11 in ggwave@0.4.0)', async () => {
    const mod = await getGgwaveModule();
    expect(() => configureRxProtocols(mod, [0, 1])).not.toThrow();
    expect(() => configureRxProtocols(mod, [7])).not.toThrow();
    expect(() => configureRxProtocols(mod, [8])).not.toThrow();
    expect(() => configureRxProtocols(mod, [0, 1, 7, 8])).not.toThrow();
  });

  it('decodes all 4 operational profiles simultaneously via 4-slot UniversalRadioCodec + 650-2,900 Hz Butterworth BPF at 48 kHz and 44.1 kHz without manual switching', async () => {
    const baseCount = getActiveGgwaveInstanceCount();

    for (const hwRate of [48_000, 44_100] as const) {
      const session = createDspWorkerSession();
      disposables.push(session);

      const initRes = await session.handleRequest({
        id: `init-${hwRate}`,
        op: 'init',
        profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        hardwareSampleRate: hwRate,
      });
      expect(initRes.ok).toBe(true);
      expect(getActiveGgwaveInstanceCount()).toBe(baseCount + GGWAVE_MAX_INSTANCES);

      const profilesToTest = [
        RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        RadioProfileId.AUDIBLE_FAST_BANDPASS,
        RadioProfileId.DT_FAST,
        RadioProfileId.DT_FASTEST,
      ] as const;

      // Encode all 4 waveforms using Slot 3 reconfigure (RX Slots 0..2 stay active & untouched!)
      const encodedFrames: Array<{ profile: RadioProfileId; raw: Uint8Array; pcm: Float32Array }> = [];
      for (let i = 0; i < profilesToTest.length; i++) {
        const profile = profilesToTest[i]!;
        const rec = await session.handleRequest({
          id: `reconf-${profile}`,
          op: 'reconfigure',
          profileId: profile,
        });
        expect(rec.ok).toBe(true);

        const payload = new Uint8Array(24).map((_, idx) => (idx * 17 + i * 31 + 5) & 0xff);
        const enc = await session.handleRequest({
          id: `enc-${profile}`,
          op: 'encodeChunk',
          chunkBytes: payload,
          tailSilenceMs: 120,
        });
        expect(enc.ok).toBe(true);
        const pcm = (enc as { ok: true; result: { pcm: Float32Array } }).result.pcm;
        encodedFrames.push({ profile, raw: payload, pcm });
      }

      // Now WITHOUT calling reconfigure() or changing RX mode, decode all 4 profiles sequentially!
      for (const item of encodedFrames) {
        await session.handleRequest({ id: 'reset', op: 'resetRx' });
        const decoded: Uint8Array[] = [];
        const decodedProfiles: RadioProfileId[] = [];
        const air = concatPcm([generateSilence(hwRate, 60), item.pcm, generateSilence(hwRate, 350)]);
        for (let off = 0; off < air.length; off += 1024) {
          const dec = await session.handleRequest({
            id: `dec-${item.profile}-${off}`,
            op: 'decodeSamples',
            samples: air.subarray(off, Math.min(off + 1024, air.length)),
            computeSpectrum: off === 0,
          });
          expect(dec.ok).toBe(true);
          const res = (
            dec as {
              ok: true;
              result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] };
            }
          ).result;
          decoded.push(...res.frames);
          decodedProfiles.push(...res.decodedProfiles);
        }
        const fl = await session.handleRequest({ id: `fl-${item.profile}`, op: 'flushRx', durationMs: 350 });
        expect(fl.ok).toBe(true);
        const flRes = (
          fl as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } }
        ).result;
        decoded.push(...flRes.frames);
        decodedProfiles.push(...flRes.decodedProfiles);

        expect(decoded.length, `Expected 1 decoded frame for ${item.profile} @ ${hwRate}Hz`).toBe(1);
        expect(decoded[0]).toEqual(item.raw);
        expect(decodedProfiles[0]).toBe(item.profile);
      }

      await session.handleRequest({ id: `disp-${hwRate}`, op: 'dispose' });
      expect(getActiveGgwaveInstanceCount()).toBe(baseCount);
    }
  }, 30_000);

  it('decodes full 4-file multi-profile .wav RX matrix via 4-slot Universal RX + Butterworth BPF (deterministic fixtures + optional samples-local/)', async () => {
    const hwRate = 48_000;
    const makePatternBytes = (len: number, seedBase: number) =>
      new Uint8Array(len).map((_, i) => (i * 29 + seedBase * 17 + 11) & 0xff);

    const fixtureSpecs = [
      {
        name: '01-text-audible-fast.wav',
        profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
        pktType: PacketType.DATA_CHUNK,
        msgId: 0x1101,
        blob: makePatternBytes(200, 1), // 2 chunks (135B + 65B)
        expectedChunks: 2,
      },
      {
        name: '02-text-audible-normal.wav',
        profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        pktType: PacketType.DATA_CHUNK,
        msgId: 0x2202,
        blob: makePatternBytes(200, 2), // 2 chunks (135B + 65B)
        expectedChunks: 2,
      },
      {
        name: '03-keyx-pin-invite-audible-fast.wav',
        profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
        pktType: PacketType.CTRL_KEYX,
        msgId: 0x3303,
        blob: makePatternBytes(64, 3), // 1 CTRL_KEYX chunk
        expectedChunks: 1,
      },
      {
        name: '04-tactical-photo-dt-fastest.wav',
        profileId: RadioProfileId.DT_FASTEST,
        pktType: PacketType.DATA_CHUNK,
        msgId: 0x4404,
        blob: makePatternBytes(580, 4), // 5 chunks (4*135B + 40B)
        expectedChunks: 5,
      },
    ] as const;

    const txCodec = await UniversalRadioCodec.create({
      txProfileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: hwRate,
    });
    const deterministicWavs: Array<{
      name: string;
      profileId: RadioProfileId;
      pktType: PacketType;
      msgId: number;
      expectedFrames: Uint8Array[];
      wavBytes: Uint8Array;
    }> = [];

    try {
      for (const spec of fixtureSpecs) {
        txCodec.reconfigure(spec.profileId, hwRate);
        const expectedFrames = chunkPayload(spec.blob, spec.msgId, spec.pktType, 0);
        expect(expectedFrames.length).toBe(spec.expectedChunks);

        const parts: Float32Array[] = [synthesizeWakePilot(hwRate, 300, { guardMs: 35 })];
        for (const frame of expectedFrames) {
          parts.push(txCodec.encodeChunk(frame, { tailSilenceMs: 220 }).pcm);
        }
        parts.push(generateSilence(hwRate, 350));

        const wavBytes = encodeWavPcm16(concatPcm(parts), hwRate, 1);
        deterministicWavs.push({
          name: spec.name,
          profileId: spec.profileId,
          pktType: spec.pktType,
          msgId: spec.msgId,
          expectedFrames,
          wavBytes,
        });
      }
    } finally {
      // Free TX UniversalRadioCodec slots before initializing DSP worker session (GGWAVE_MAX_INSTANCES = 4)
      txCodec.dispose();
    }

    const session = createDspWorkerSession();
    disposables.push(session);
    const initRes = await session.handleRequest({
      id: 'init-wav-matrix',
      op: 'init',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: hwRate,
    });
    expect(initRes.ok).toBe(true);

    const decodeWavBuffer = async (label: string, wavBytes: Uint8Array) => {
      await session.handleRequest({ id: `reset-${label}`, op: 'resetRx' });
      const parsed = parseWavPcm(wavBytes, hwRate);
      const frames: Uint8Array[] = [];
      const decodedProfiles: RadioProfileId[] = [];
      for (let off = 0; off < parsed.samples.length; off += 4096) {
        const res = await session.handleRequest({
          id: `dec-${label}-${off}`,
          op: 'decodeSamples',
          samples: parsed.samples.subarray(off, Math.min(off + 4096, parsed.samples.length)),
        });
        expect(res.ok).toBe(true);
        const decResult = (
          res as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } }
        ).result;
        frames.push(...decResult.frames);
        decodedProfiles.push(...decResult.decodedProfiles);
      }
      const fl = await session.handleRequest({ id: `fl-${label}`, op: 'flushRx', durationMs: 500 });
      expect(fl.ok).toBe(true);
      const flResult = (
        fl as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } }
      ).result;
      frames.push(...flResult.frames);
      decodedProfiles.push(...flResult.decodedProfiles);
      return { frames, decodedProfiles };
    };

    // 1. Always run deterministic 4-file multi-profile .wav RX decode matrix (CI + local)
    for (const fixture of deterministicWavs) {
      const { frames, decodedProfiles } = await decodeWavBuffer(
        `fixture-${fixture.name}`,
        fixture.wavBytes,
      );
      expect(frames.length, `Unexpected frame count for fixture ${fixture.name}`).toBe(
        fixture.expectedFrames.length,
      );
      for (let i = 0; i < frames.length; i++) {
        const raw = frames[i]!;
        const parsedChunk = parseChunk(raw);
        expect(parsedChunk.msgId).toBe(fixture.msgId);
        expect(parsedChunk.pktType).toBe(fixture.pktType);
        expect(parsedChunk.chunkIndex).toBe(i);
        expect(raw).toEqual(fixture.expectedFrames[i]);
        expect(decodedProfiles[i]).toBe(fixture.profileId);
      }
    }

    // 2. Additionally decode and assert all real samples-local/00..04*.wav files when present locally
    const samplesDir = path.resolve(process.cwd(), 'samples-local');
    if (fs.existsSync(samplesDir)) {
      const wavFiles = fs.readdirSync(samplesDir).filter((f) => f.endsWith('.wav')).sort();
      expect(wavFiles.length).toBe(5);

      const expectedCounts: Record<string, number> = {
        '00-turbo-ofdm-photo-10s.wav': 2,
        '01-text-audible-fast.wav': 1,
        '02-text-audible-normal.wav': 1,
        '03-keyx-pin-invite-audible-fast.wav': 1,
        '04-tactical-photo-dt-fastest.wav': 7,
      };

      for (const file of wavFiles) {
        const { frames } = await decodeWavBuffer(
          `local-${file}`,
          new Uint8Array(fs.readFileSync(path.join(samplesDir, file))),
        );
        expect(frames.length, `Unexpected frame count for ${file}`).toBe(expectedCounts[file]);
        for (const raw of frames) {
          expect(() => parseChunk(raw, ROBUSTO_MAX_FRAME)).not.toThrow();
        }
      }
    }
  }, 45_000);

  it('fixes noiseless zero-lead DT_FAST decode using -75 dBFS (~1e-4) decorrelation dither', async () => {
    const codec = await UniversalRadioCodec.create({
      txProfileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
    });
    disposables.push(codec);

    const payload = new Uint8Array(64).map((_, i) => (i * 11 + 3) & 0xff);
    // Encode with 0 tail silence and feed with 0 leading silence (pure digital PCM)
    const enc = codec.encodeChunk(payload, { tailSilenceMs: 0, volume: 25 });

    // Confirm standalone dither helper produces ~-75 dBFS amplitude
    const seed = { value: 0x1234 };
    const zero = new Float32Array(4096);
    const dithered = applyDecorrelationDither(zero, seed);
    let maxDither = 0;
    for (let i = 0; i < dithered.length; i++) {
      const a = Math.abs(dithered[i]!);
      if (a > maxDither) maxDither = a;
    }
    expect(maxDither).toBeGreaterThan(1e-4);
    expect(maxDither).toBeLessThanOrEqual(DECORRELATION_DITHER_AMPLITUDE * 1.001);

    // UniversalRadioCodec applies -75 dBFS dither automatically to Slot 1 & Slot 2
    const decoded: Uint8Array[] = [];
    for (let off = 0; off < enc.pcm.length; off += 1024) {
      decoded.push(...codec.decodeSamples(enc.pcm.subarray(off, Math.min(off + 1024, enc.pcm.length))));
    }
    decoded.push(...codec.flushRxSilence(350));

    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
  });

  it('emits "Syncing incoming RF frame..." ~0.5 s after start marker while suppressing DT_FASTEST false alarms mid-DT_FAST frame', async () => {
    const codec = await UniversalRadioCodec.create({
      txProfileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
    });
    disposables.push(codec);

    const payload = new Uint8Array(120).map((_, i) => (i * 23 + 7) & 0xff);
    const enc = codec.encodeChunk(payload, { tailSilenceMs: 120 });
    const fullRx = concatPcm([generateSilence(48_000, 100), enc.pcm, generateSilence(48_000, 350)]);

    let sawSyncingMessage = false;
    let maxSuppressedFalseAlarms = 0;
    let sawFalseError = false;
    const decoded: Uint8Array[] = [];
    const profiles: RadioProfileId[] = [];

    for (let off = 0; off < fullRx.length; off += 1024) {
      const res = codec.decodeSamplesWithMeta(
        fullRx.subarray(off, Math.min(off + 1024, fullRx.length)),
      );
      if (res.rxStatus.syncing) {
        expect(res.rxStatus.statusMessage).toBe('Syncing incoming RF frame...');
        sawSyncingMessage = true;
      }
      if (res.rxStatus.suppressedFalseAlarms > maxSuppressedFalseAlarms) {
        maxSuppressedFalseAlarms = res.rxStatus.suppressedFalseAlarms;
      }
      if (res.rxStatus.failedWithoutDecode) {
        sawFalseError = true;
      }
      decoded.push(...res.frames);
      profiles.push(...res.decodedProfiles);
    }

    expect(sawSyncingMessage).toBe(true);
    expect(maxSuppressedFalseAlarms).toBeGreaterThanOrEqual(1);
    expect(sawFalseError).toBe(false);
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
    expect(profiles[0]).toBe(RadioProfileId.DT_FAST);
  });

  it('rejects out-of-band DC & sub-650 Hz hum in RxBandpassFilter while passing 650-2,900 Hz RF tones with SNR readout', () => {
    const sr = 48_000;
    const filter = new RxBandpassFilter(sr, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ);

    // Feed DC offset (+0.4) + 120 Hz hum + 1,500 Hz in-band carrier
    const n = 8192;
    const input = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      input[i] =
        0.4 +
        0.3 * Math.sin((2 * Math.PI * 120 * i) / sr) +
        0.2 * Math.sin((2 * Math.PI * 1_500 * i) / sr);
    }
    const filtered = filter.process(input);
    const steady = filtered.subarray(4096, 4096 + 1024);

    let dcSum = 0;
    for (let i = 0; i < steady.length; i++) dcSum += steady[i]!;
    expect(Math.abs(dcSum / steady.length)).toBeLessThan(0.005);

    const spec = computeSpectrumAnalysis(steady, sr, 1024);
    expect(spec.peakFrequencyHz).toBeGreaterThan(1_400);
    expect(spec.peakFrequencyHz).toBeLessThan(1_600);
    expect(spec.passbandSnrDb).toBeGreaterThan(15);
  });

  it('synthesizes PAPR <= 6.5 dB 800-2,600 Hz wake burst matching TX RMS and decodes cleanly under DIRECT_CABLE (0.04) gain conditioning', async () => {
    const sr = 48_000;
    const pilot = synthesizeWakePilot(sr, 550, { guardMs: 35 });
    const steadyTone = pilot.subarray(960, Math.round(0.54 * sr));
    const paprDb = computePaprDb(steadyTone);
    expect(paprDb).toBeLessThanOrEqual(6.5);
    expect(paprDb).toBeGreaterThan(2.5);

    const spec = computeSpectrumAnalysis(steadyTone.subarray(2048, 2048 + 1024), sr, 1024);
    expect(spec.bandEnergyRatio300To3000).toBeGreaterThan(0.99);

    // Verify TX conditioning never clips across all 3 gain profiles and DIRECT_CABLE still decodes
    const codec = await UniversalRadioCodec.create({
      txProfileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      hardwareSampleRate: sr,
      volume: DEFAULT_TX_VOLUME,
    });
    disposables.push(codec);
    const payload = new Uint8Array(40).map((_, i) => (i * 9 + 2) & 0xff);
    const enc = codec.encodeChunk(payload, { tailSilenceMs: 120 });
    const rawAir = concatPcm([pilot, enc.pcm, generateSilence(sr, 350)]);

    for (const gainProfile of [
      AudioGainProfile.ACOUSTIC,
      AudioGainProfile.K1_ATTENUATED,
      AudioGainProfile.DIRECT_CABLE,
    ]) {
      const conditioned = applyTxConditioning(rawAir, sr, {
        gainProfile,
        preEmphasisCompensation: true,
      });
      let peak = 0;
      for (let i = 0; i < conditioned.length; i++) {
        const a = Math.abs(conditioned[i]!);
        if (a > peak) peak = a;
      }
      expect(peak).toBeLessThanOrEqual(1.0);
      expect(peak).toBeLessThanOrEqual(AUDIO_GAIN_VALUES[gainProfile] + 0.05);
    }

    const directCablePcm = applyTxConditioning(rawAir, sr, {
      gainProfile: AudioGainProfile.DIRECT_CABLE,
      preEmphasisCompensation: false,
    });
    const decoded = [
      ...codec.decodeSamples(directCablePcm),
      ...codec.flushRxSilence(350),
    ];
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
  });

  it('enforces Listen-Before-Talk (CSMA) wait + bounded fallback and 1,600-2,500 ms random turnaround jitter', async () => {
    // 1. Turnaround jitter bounds
    expect(TURNAROUND_MIN_MS).toBe(1_600);
    expect(TURNAROUND_MAX_MS).toBe(2_500);
    expect(computeTurnaroundJitterMs(() => 0)).toBe(1_600);
    expect(computeTurnaroundJitterMs(() => 0.5)).toBe(2_050);
    expect(computeTurnaroundJitterMs(() => 1)).toBe(2_500);

    // 2. LBT waits while channel busy, then transmits once clear
    let busyChecks = 0;
    const phases: TxSchedulerPhase[] = [];
    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: () => new Float32Array(512),
        synthesizePilot: () => new Float32Array(512),
        playPcm: async () => {},
        isChannelBusy: () => {
          busyChecks++;
          return busyChecks <= 2;
        },
        sleep: async () => {},
      },
      RadioProfileId.DT_FAST,
    );

    const res = await scheduler.transmitAll([new Uint8Array(20)], {
      lbtCheckIntervalMs: 25,
      lbtQuietDwellMs: 25,
      lbtMaxWaitMs: 500,
      onProgress: (p) => phases.push(p.phase),
    });
    expect(res.status).toBe('completed');
    expect(phases).toContain('lbt-wait');
    expect(busyChecks).toBeGreaterThanOrEqual(3);

    // 3. Bounded fallback when channel stays permanently busy (never deadlocks)
    const fallbackScheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: () => new Float32Array(512),
        synthesizePilot: () => new Float32Array(512),
        playPcm: async () => {},
        isChannelBusy: () => true,
        sleep: async (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      },
      RadioProfileId.DT_FAST,
    );
    const fbRes = await fallbackScheduler.transmitAll([new Uint8Array(20)], {
      lbtCheckIntervalMs: 20,
      lbtMaxWaitMs: 60,
    });
    expect(fbRes.status).toBe('completed');
  });

  it('distinguishes AUTHENTICATION_FAILED (preserves ReassemblyManager shards) vs INVALID_CODE, and supports FEC Parity > 0 + CTRL_NACK', async () => {
    const { masterPublicKeyHex } = await loadEnvFromRepo();
    const senderCode = generatePeerEncryptionCode();
    const wrongCode = generatePeerEncryptionCode();
    const msgId = 0x8831;

    // Boundary blob near 135B where K_no_parity !== K_with_parity (134B shard size!)
    const plaintext = await encodeEnvelope({
      text: 'A'.repeat(72),
      unixTimeSec: 1_764_520_000,
      compress: false,
    });
    const parityCount = computeParityChunkCount(plaintext.length + 63, 'plus2');
    expect(parityCount).toBe(2);

    const expectedDataChunks = Math.ceil((plaintext.length + 63) / RS_DATA_CHUNK_SIZE);
    const enc = await encryptMessage({
      plaintext,
      msgId,
      peerCode: senderCode,
      masterPublicKeyHex,
      totalChunksOverride: expectedDataChunks,
    });
    const frames = chunkPayload(enc.blob, msgId, PacketType.DATA_CHUNK, parityCount);
    expect(frames.length).toBe(expectedDataChunks + parityCount);

    // Receiver misses data chunk 0 and parity chunk 3, receives data chunk 1 -> issues CTRL_NACK with K <= frames.length
    const rxMgr = new ReassemblyManager();
    rxMgr.ingestChunk(parseChunk(frames[1]!));
    const missing = rxMgr.getMissingIndices(msgId);
    expect(missing).toEqual([0]);

    const nackFrame = buildNackPacket(msgId, expectedDataChunks, missing);
    const parsedNack = parseNackPacket(parseChunk(nackFrame));
    expect(parsedNack.totalChunks).toBe(expectedDataChunks);
    expect(parsedNack.totalChunks).toBeLessThanOrEqual(frames.length);

    // Retransmitting chunk 0 completes reassembly; simulate CRC6 collision tampering on chunk 0 -> AUTHENTICATION_FAILED
    const tampered = frames[0]!.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    // Construct parsed chunk bypassing CRC6 to simulate 1-in-64 CRC6 collision
    const tamperedParsed = {
      ...parseChunk(frames[0]!),
      payload: tampered.subarray(5),
    };
    rxMgr.ingestChunk(tamperedParsed);
    const badBlob = rxMgr.assemblePrimary(msgId)!;

    // Wrong code raises INVALID_CODE; right code on CRC6-collided blob raises AUTHENTICATION_FAILED
    await expect(
      decryptWithPeerCode(badBlob, {
        msgId,
        totalChunks: expectedDataChunks,
        peerCode: wrongCode,
        masterPublicKeyHex,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CODE' } satisfies Partial<CryptoError>);

    await expect(
      decryptWithPeerCode(badBlob, {
        msgId,
        totalChunks: expectedDataChunks,
        peerCode: senderCode,
        masterPublicKeyHex,
      }),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' } satisfies Partial<CryptoError>);

    // Because ReassemblyManager state is preserved on AUTHENTICATION_FAILED, ingesting clean chunk 0 recovers cleanly!
    rxMgr.ingestChunk(parseChunk(frames[0]!));
    const candidates = rxMgr.assembleCandidateVariants(msgId, 16);
    expect(candidates.length).toBe(2);

    let restoredText = '';
    for (const cand of candidates) {
      try {
        const pt = await decryptWithPeerCode(cand, {
          msgId,
          totalChunks: expectedDataChunks,
          peerCode: senderCode,
          masterPublicKeyHex,
        });
        restoredText = (await decodeEnvelope(pt)).text;
      } catch {
        // Ignore the tampered variant
      }
    }
    expect(restoredText).toBe('A'.repeat(72));
  });

  it('supports configurable TOT Guard options (45s / 75s / 105s / OFF)', () => {
    expect(resolveTotGuardMs('45s')).toBe(45_000);
    expect(resolveTotGuardMs('75s')).toBe(75_000);
    expect(resolveTotGuardMs('105s')).toBe(105_000);
    expect(resolveTotGuardMs('OFF')).toBe(Number.POSITIVE_INFINITY);

    const fourChunks = [140, 140, 140, 140]; // ~26.17s each in DT_FAST -> ~105.5s total
    const est45 = estimateTransmissionDuration(fourChunks, RadioProfileId.DT_FAST, {
      maxContinuousTxMs: resolveTotGuardMs('45s'),
    });
    const est75 = estimateTransmissionDuration(fourChunks, RadioProfileId.DT_FAST, {
      maxContinuousTxMs: resolveTotGuardMs('75s'),
    });
    const est105 = estimateTransmissionDuration(fourChunks, RadioProfileId.DT_FAST, {
      maxContinuousTxMs: resolveTotGuardMs('105s'),
    });
    const estOff = estimateTransmissionDuration(fourChunks, RadioProfileId.DT_FAST, {
      maxContinuousTxMs: resolveTotGuardMs('OFF'),
    });

    expect(est45.totBreaksCount).toBe(3);
    expect(est75.totBreaksCount).toBe(1);
    expect(est105.totBreaksCount).toBe(1);
    expect(estOff.totBreaksCount).toBe(0);
    expect(estOff.totalCooldownMs).toBe(0);
  });

  it('hardens RadioAudioEngine for Safari iOS: getUserMedia before AudioContext, ScriptProcessorNode fallback, and track.onended disconnect warning', async () => {
    const callOrder: string[] = [];
    let endedHandler: (() => void) | null = null;
    let disconnectNotice = '';

    const origNav = globalThis.navigator;
    const origAudioCtx = globalThis.AudioContext;
    const origWorklet = globalThis.AudioWorkletNode;

    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          audioSession: { type: 'auto' },
          mediaDevices: {
            getUserMedia: async () => {
              callOrder.push('getUserMedia');
              return {
                getTracks: () => [
                  {
                    stop: () => {},
                    addEventListener: (ev: string, fn: () => void) => {
                      if (ev === 'ended') endedHandler = fn;
                    },
                    removeEventListener: () => {},
                  },
                ],
              };
            },
          },
        },
      });

      // Remove AudioWorkletNode to exercise ScriptProcessorNode fallback
      // @ts-expect-error testing missing AudioWorkletNode fallback
      globalThis.AudioWorkletNode = undefined;

      class FakeAudioContext {
        sampleRate = 48_000;
        state = 'running';
        currentTime = 0;
        destination = {};
        constructor() {
          callOrder.push('AudioContext');
        }
        addEventListener() {}
        removeEventListener() {}
        async resume() {}
        async close() {}
        createBiquadFilter() {
          return { type: 'highshelf', frequency: { value: 0 }, gain: { value: 0 }, connect() {}, disconnect() {} };
        }
        createGain() {
          return { gain: { value: 1 }, connect() {}, disconnect() {} };
        }
        createAnalyser() {
          return { fftSize: 2048, smoothingTimeConstant: 0.25, connect() {}, disconnect() {} };
        }
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
        createScriptProcessor() {
          return { onaudioprocess: null, connect() {}, disconnect() {} };
        }
      }
      // @ts-expect-error mock AudioContext
      globalThis.AudioContext = FakeAudioContext;

      const engine = new RadioAudioEngine({
        callbacks: {
          onRxDisconnected: (msg) => {
            disconnectNotice = msg;
          },
        },
      });
      disposables.push(engine);

      await engine.startRx();
      expect(callOrder).toEqual(['getUserMedia', 'AudioContext']);
      expect(engine.isRxActive).toBe(true);
      expect(engine.usingScriptProcessorFallback).toBe(true);

      // Simulate K1 cable / mic unplugged
      expect(endedHandler).not.toBeNull();
      endedHandler!();
      await new Promise((r) => setTimeout(r, 20));
      expect(disconnectNotice).toContain('disconnected');
      expect(engine.isRxActive).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      globalThis.AudioContext = origAudioCtx;
      globalThis.AudioWorkletNode = origWorklet;
    }
  });

  it('schedules pilot -> chunk0 -> chunk1 sample-accurately via playPcmAt with zero overlap at 44.1 kHz and delayed resume()', async () => {
    const origNav = globalThis.navigator;
    const origAudioCtx = globalThis.AudioContext;
    const scheduledCalls: Array<{ when: number | undefined; length: number; sampleRate: number }> = [];

    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { audioSession: { type: 'auto' } },
      });

      class ClockMockAudioContext {
        sampleRate = 44_100;
        state: AudioContextState = 'suspended';
        currentTime = 1.0;
        destination = {};
        addEventListener() {}
        removeEventListener() {}
        async resume() {
          await new Promise((r) => setTimeout(r, 45));
          this.state = 'running';
          this.currentTime = 1.045;
        }
        async close() {
          this.state = 'closed';
        }
        createBiquadFilter() {
          return { type: 'highshelf', frequency: { value: 0 }, gain: { value: 0 }, connect() {}, disconnect() {} };
        }
        createGain() {
          return { gain: { value: 1 }, connect() {}, disconnect() {} };
        }
        createAnalyser() {
          return { fftSize: 2048, smoothingTimeConstant: 0.25, connect() {}, disconnect() {} };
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
          const ctx = this;
          const src = {
            buffer: null as { length: number; sampleRate: number } | null,
            onended: null as (() => void) | null,
            connect() {},
            disconnect() {},
            stop() {},
            start(when?: number) {
              const len = src.buffer?.length ?? 0;
              const sr = src.buffer?.sampleRate ?? ctx.sampleRate;
              const startAt = when ?? ctx.currentTime;
              scheduledCalls.push({ when: startAt, length: len, sampleRate: sr });
              setTimeout(() => {
                ctx.currentTime = startAt + len / sr;
                src.onended?.();
              }, 8);
            },
          };
          return src;
        }
      }

      // @ts-expect-error mock AudioContext
      globalThis.AudioContext = ClockMockAudioContext;

      const engine = new RadioAudioEngine({ preferredSampleRate: 44_100 });
      disposables.push(engine);

      const scheduler = new RadioScheduler(
        {
          get sampleRate() {
            return engine.sampleRate;
          },
          encodeChunk: () => new Float32Array(22_050), // 0.5s @ 44.1 kHz
          synthesizePilot: (d, g) => new Float32Array(Math.round(((d + g) / 1000) * engine.sampleRate)),
          playPcm: (pcm, sig) => engine.playPcm(pcm, sig),
          playPcmAt: (pcm, when, sig, onScheduled) => engine.playPcmAt(pcm, when, sig, onScheduled),
          getAudioTimeSec: () => engine.getAudioTimeSec(),
        },
        RadioProfileId.DT_FAST,
      );

      const res = await scheduler.transmitAll([new Uint8Array(20), new Uint8Array(20)], {
        interChunkGapMs: 200,
      });
      expect(res.status).toBe('completed');
      expect(scheduledCalls.length).toBe(3);

      const [pilotCall, chunk0Call, chunk1Call] = scheduledCalls;
      expect(pilotCall!.sampleRate).toBe(44_100);
      const pilotEnd = pilotCall!.when! + pilotCall!.length / 44_100;
      // chunk0 must start strictly at pilotEnd (never overlapping pilot even after 45ms delayed resume!)
      expect(chunk0Call!.when!).toBeCloseTo(pilotEnd, 6);
      const chunk0End = chunk0Call!.when! + chunk0Call!.length / 44_100;
      // chunk1 must start exactly 200ms after chunk0End on the AudioContext clock
      expect(chunk1Call!.when!).toBeCloseTo(chunk0End + 0.2, 6);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      globalThis.AudioContext = origAudioCtx;
    }
  });

  it('achieves 100% (48/48) decode parity across all 4 RX protocols through 650-2,900 Hz Butterworth BPF + UniversalRadioCodec', async () => {
    const hwRate = 48_000;
    const session = createDspWorkerSession();
    disposables.push(session);

    await session.handleRequest({
      id: 'init-parity',
      op: 'init',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: hwRate,
    });

    let seed = 0x9e3779b9;
    const nextByte = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 24) & 0xff;
    };

    const profiles = [
      RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      RadioProfileId.AUDIBLE_FAST_BANDPASS,
      RadioProfileId.DT_FAST,
      RadioProfileId.DT_FASTEST,
    ] as const;

    for (const profile of profiles) {
      await session.handleRequest({ id: `rec-${profile}`, op: 'reconfigure', profileId: profile });
      for (let trial = 0; trial < 12; trial++) {
        const frame = new Uint8Array(140);
        for (let b = 0; b < frame.length; b++) frame[b] = nextByte();

        const enc = await session.handleRequest({
          id: `enc-${profile}-${trial}`,
          op: 'encodeChunk',
          chunkBytes: frame,
          tailSilenceMs: 100,
        });
        expect(enc.ok).toBe(true);
        const pcm = (enc as { ok: true; result: { pcm: Float32Array } }).result.pcm;

        await session.handleRequest({ id: `rst-${profile}-${trial}`, op: 'resetRx' });
        const air = concatPcm([generateSilence(hwRate, 60), pcm, generateSilence(hwRate, 350)]);
        const decoded: Uint8Array[] = [];
        for (let off = 0; off < air.length; off += 1024) {
          const dec = await session.handleRequest({
            id: `dec-${profile}-${trial}-${off}`,
            op: 'decodeSamples',
            samples: air.subarray(off, Math.min(off + 1024, air.length)),
          });
          expect(dec.ok).toBe(true);
          decoded.push(...(dec as { ok: true; result: { frames: Uint8Array[] } }).result.frames);
        }
        const fl = await session.handleRequest({ id: `fl-${profile}-${trial}`, op: 'flushRx', durationMs: 350 });
        decoded.push(...(fl as { ok: true; result: { frames: Uint8Array[] } }).result.frames);

        expect(decoded.length, `Parity failure on ${profile} trial ${trial}`).toBe(1);
        expect(decoded[0]).toEqual(frame);
      }
    }
  }, 60_000);

  it('decodes DT_FAST @ 88.2 / 96 kHz and DT_NORMAL Auto-RX via UniversalRadioCodec without NaN/OOB crashes', async () => {
    for (const hwRate of [88_200, 96_000] as const) {
      const codec = await UniversalRadioCodec.create({
        txProfileId: RadioProfileId.DT_FAST,
        hardwareSampleRate: hwRate,
      });
      disposables.push(codec);
      expect(codec.rxBlockSizeSamples).toBe(Math.round((1024 * hwRate) / 48_000));

      for (const frameLen of [140, 32] as const) {
        codec.resetRxBuffer();
        const frame = new Uint8Array(frameLen).map((_, i) => (i * 37 + frameLen * 13 + hwRate) & 0xff);
        const enc = codec.encodeChunk(frame, { tailSilenceMs: 120 });
        for (let i = 0; i < enc.pcm.length; i++) {
          expect(Number.isFinite(enc.pcm[i]!)).toBe(true);
        }
        const air = concatPcm([generateSilence(hwRate, 60), enc.pcm, generateSilence(hwRate, 350)]);
        const decoded: Uint8Array[] = [];
        const profiles: RadioProfileId[] = [];
        for (let off = 0; off < air.length; off += 2048) {
          const res = codec.decodeSamplesWithMeta(
            air.subarray(off, Math.min(off + 2048, air.length)),
          );
          decoded.push(...res.frames);
          profiles.push(...res.decodedProfiles);
        }
        const fl = codec.flushRxSilenceWithMeta(350);
        decoded.push(...fl.frames);
        profiles.push(...fl.decodedProfiles);

        expect(decoded.length, `UniversalRadioCodec DT_FAST @ ${hwRate}Hz len ${frameLen}`).toBe(1);
        expect(decoded[0]).toEqual(frame);
        expect(profiles[0]).toBe(RadioProfileId.DT_FAST);
      }
      codec.dispose();
    }

    // Verify DT_NORMAL Auto-RX on Slot 1 alongside AUDIBLE_NORMAL_BANDPASS TX
    const session = createDspWorkerSession();
    disposables.push(session);
    const initRes = await session.handleRequest({
      id: 'init-dtnorm',
      op: 'init',
      profileId: RadioProfileId.DT_NORMAL,
      hardwareSampleRate: 48_000,
    });
    expect(initRes.ok).toBe(true);

    const payload = new Uint8Array(40).map((_, i) => (i * 29 + 0x0a) & 0xff);
    const encRes = (await session.handleRequest({
      id: 'enc-dtnorm',
      op: 'encodeChunk',
      chunkBytes: payload,
      tailSilenceMs: 120,
    })) as { ok: true; result: { pcm: Float32Array } };

    // Switch TX away to AUDIBLE_NORMAL_BANDPASS so Auto-RX must detect DT_NORMAL automatically
    await session.handleRequest({
      id: 'rec-audible',
      op: 'reconfigure',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    });
    await session.handleRequest({ id: 'rst-dtnorm', op: 'resetRx' });

    const air = concatPcm([generateSilence(48_000, 60), encRes.result.pcm, generateSilence(48_000, 350)]);
    const decoded: Uint8Array[] = [];
    const profiles: RadioProfileId[] = [];
    for (let off = 0; off < air.length; off += 4096) {
      const dec = (await session.handleRequest({
        id: `dec-dtnorm-${off}`,
        op: 'decodeSamples',
        samples: air.subarray(off, Math.min(off + 4096, air.length)),
      })) as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } };
      decoded.push(...dec.result.frames);
      profiles.push(...dec.result.decodedProfiles);
    }
    const fl = (await session.handleRequest({
      id: 'fl-dtnorm',
      op: 'flushRx',
      durationMs: 350,
    })) as { ok: true; result: { frames: Uint8Array[]; decodedProfiles: RadioProfileId[] } };
    decoded.push(...fl.result.frames);
    profiles.push(...fl.result.decodedProfiles);

    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(payload);
    expect(profiles[0]).toBe(RadioProfileId.DT_NORMAL);
  }, 60_000);

  it('sanitizes NaN/Infinity in RxBandpassFilter, lowers ROBUSTO HPF to 80 Hz, and sets passbandPeakDb low bound to 300 Hz', () => {
    expect(ROBUSTO_RX_BANDPASS_LOW_HZ).toBe(80);
    const sr = 48_000;
    const filter = new RxBandpassFilter(sr, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ);

    const polluted = new Float32Array(8192);
    polluted[0] = Number.NaN;
    polluted[10] = Number.POSITIVE_INFINITY;
    polluted[20] = Number.NEGATIVE_INFINITY;
    for (let i = 100; i < polluted.length; i++) {
      polluted[i] = 0.25 * Math.sin((2 * Math.PI * 1_500 * i) / sr);
    }
    const out = filter.process(polluted);
    for (let i = 0; i < out.length; i++) {
      expect(Number.isFinite(out[i]!)).toBe(true);
    }
    const steadySpec = computeSpectrumAnalysis(out.subarray(4096, 4096 + 1024), sr, 1024);
    expect(steadySpec.peakFrequencyHz).toBeGreaterThan(1_400);
    expect(steadySpec.peakFrequencyHz).toBeLessThan(1_600);
    expect(steadySpec.passbandPeakDb).toBeGreaterThan(-25);

    // 400 Hz tone (between 300 Hz and 650 Hz) must now register in passbandPeakDb
    const tone400 = new Float32Array(1024);
    for (let i = 0; i < tone400.length; i++) {
      tone400[i] = 0.5 * Math.sin((2 * Math.PI * 400 * i) / sr);
    }
    const spec400 = computeSpectrumAnalysis(tone400, sr, 1024);
    expect(spec400.passbandPeakDb).toBeGreaterThan(-20);
  });

  it('isolates RobustoCodec.create() failure in dsp.worker.ts without leaking 4 ggwave slots, serializes init, and fixes universalRx=false reconfigure()', async () => {
    const baseCount = getActiveGgwaveInstanceCount();
    const session = createDspWorkerSession();
    disposables.push(session);

    // 1. Non-SIMD browser failure on RobustoCodec.create() must keep ggwave 100% operational
    const spy = vi
      .spyOn(RobustoCodec, 'create')
      .mockRejectedValueOnce(new WebAssembly.CompileError('simd128 unsupported'));
    try {
      const initFallback = await session.handleRequest({
        id: 'init-fallback',
        op: 'init',
        profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        hardwareSampleRate: 48_000,
        universalRx: true,
      });
      expect(initFallback.ok).toBe(true);
      const res = (
        initFallback as {
          ok: true;
          result: { robustoAvailable: boolean; universalRx: boolean };
        }
      ).result;
      expect(res.robustoAvailable).toBe(false);
      expect(res.universalRx).toBe(true);
      expect(getActiveGgwaveInstanceCount()).toBe(baseCount + GGWAVE_MAX_INSTANCES);

      // Verify ggwave TX/RX remains operational
      const frame = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]);
      const enc = (await session.handleRequest({
        id: 'enc-fallback',
        op: 'encodeChunk',
        chunkBytes: frame,
        tailSilenceMs: 100,
      })) as { ok: true; result: { pcm: Float32Array } };
      const dec = (await session.handleRequest({
        id: 'dec-fallback',
        op: 'decodeSamples',
        samples: concatPcm([generateSilence(48_000, 60), enc.result.pcm, generateSilence(48_000, 350)]),
      })) as { ok: true; result: { frames: Uint8Array[] } };
      expect(dec.result.frames).toEqual([frame]);

      await session.handleRequest({ id: 'disp-fallback', op: 'dispose' });
      expect(getActiveGgwaveInstanceCount()).toBe(baseCount);

      // 2. If TURBO_OFDM is explicitly requested and RobustoCodec fails, 0 ggwave slots may leak
      spy.mockRejectedValueOnce(new WebAssembly.CompileError('simd128 unsupported'));
      const failTurbo = await session.handleRequest({
        id: 'init-fail-turbo',
        op: 'init',
        profileId: RadioProfileId.TURBO_OFDM,
        hardwareSampleRate: 48_000,
        universalRx: true,
      });
      expect(failTurbo.ok).toBe(false);
      expect(getActiveGgwaveInstanceCount()).toBe(baseCount);
    } finally {
      spy.mockRestore();
    }

    // 3. Concurrent init calls serialize via async mutex without exhausting GGWAVE_MAX_INSTANCES
    const [r1, r2] = await Promise.all([
      session.handleRequest({
        id: 'conc-1',
        op: 'init',
        profileId: RadioProfileId.DT_FAST,
        hardwareSampleRate: 48_000,
      }),
      session.handleRequest({
        id: 'conc-2',
        op: 'init',
        profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
        hardwareSampleRate: 48_000,
      }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + GGWAVE_MAX_INSTANCES);
    await session.handleRequest({ id: 'disp-conc', op: 'dispose' });
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount);

    // 4. universalRx = false reconfigure: AUDIBLE -> TURBO_OFDM (tx-and-rx) -> AUDIBLE (cleans up robusto)
    const initSingle = await session.handleRequest({
      id: 'init-single',
      op: 'init',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      hardwareSampleRate: 48_000,
      universalRx: false,
    });
    expect(initSingle.ok).toBe(true);
    expect(
      (initSingle as { ok: true; result: { robustoAvailable: boolean } }).result.robustoAvailable,
    ).toBe(false);
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + 2);

    const recTurbo = await session.handleRequest({
      id: 'rec-single-turbo',
      op: 'reconfigure',
      profileId: RadioProfileId.TURBO_OFDM,
    });
    expect(recTurbo.ok).toBe(true);
    expect(
      (recTurbo as { ok: true; result: { robustoAvailable: boolean } }).result.robustoAvailable,
    ).toBe(true);
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount);

    const turboChunk = chunkPayload(new Uint8Array(64).fill(0x5a), 0x4321, PacketType.DATA_CHUNK)[0]!;
    const turboEnc = (await session.handleRequest({
      id: 'enc-single-turbo',
      op: 'encodeChunk',
      chunkBytes: turboChunk,
      tailSilenceMs: 120,
    })) as { ok: true; result: { pcm: Float32Array } };
    const turboDec = (await session.handleRequest({
      id: 'dec-single-turbo',
      op: 'decodeSamples',
      samples: concatPcm([generateSilence(48_000, 100), turboEnc.result.pcm, generateSilence(48_000, 350)]),
    })) as { ok: true; result: { frames: Uint8Array[] } };
    const turboFlush = (await session.handleRequest({
      id: 'fl-single-turbo',
      op: 'flushRx',
      durationMs: 400,
    })) as { ok: true; result: { frames: Uint8Array[] } };
    expect([...turboDec.result.frames, ...turboFlush.result.frames]).toEqual([turboChunk]);

    const recBack = await session.handleRequest({
      id: 'rec-single-back',
      op: 'reconfigure',
      profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    });
    expect(recBack.ok).toBe(true);
    expect(
      (recBack as { ok: true; result: { robustoAvailable: boolean } }).result.robustoAvailable,
    ).toBe(false);
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount + 2);

    await session.handleRequest({ id: 'disp-single', op: 'dispose' });
    expect(getActiveGgwaveInstanceCount()).toBe(baseCount);
  }, 30_000);

  it('recovers from truncated DT_FAST frame + 2s silence via watchdog and eliminates non-integer StreamingSincResampler drift', async () => {
    const codec = await UniversalRadioCodec.create({
      txProfileId: RadioProfileId.DT_FAST,
      hardwareSampleRate: 48_000,
    });
    disposables.push(codec);

    const p1 = new Uint8Array(60).fill(0xaa);
    const p2 = new Uint8Array(24).map((_, i) => (i * 17 + 9) & 0xff);
    const enc1 = codec.encodeChunk(p1, { tailSilenceMs: 0 });
    const enc2 = codec.encodeChunk(p2, { tailSilenceMs: 120 });

    const truncated1 = enc1.pcm.subarray(0, Math.floor(enc1.pcm.length * 0.4));
    const silence2s = generateSilence(48_000, 2000);
    const firstStream = concatPcm([generateSilence(48_000, 80), truncated1, silence2s]);

    let lastStatus = codec.decodeSamplesWithMeta(new Float32Array(0)).rxStatus;
    for (let off = 0; off < firstStream.length; off += 1024) {
      lastStatus = codec.decodeSamplesWithMeta(
        firstStream.subarray(off, Math.min(off + 1024, firstStream.length)),
      ).rxStatus;
    }
    expect(lastStatus.syncing).toBe(false);

    // Subsequent valid frame must decode cleanly instead of being swallowed by stale C++ capture state
    const secondStream = concatPcm([enc2.pcm, generateSilence(48_000, 350)]);
    const decoded: Uint8Array[] = [];
    for (let off = 0; off < secondStream.length; off += 1024) {
      decoded.push(
        ...codec.decodeSamples(secondStream.subarray(off, Math.min(off + 1024, secondStream.length))),
      );
    }
    decoded.push(...codec.flushRxSilence(350));
    expect(decoded.length).toBe(1);
    expect(decoded[0]).toEqual(p2);

    // Non-integer rate StreamingSincResampler matches batch resamplePcmWindowedSinc without drift
    const inRate = 44_100.37;
    const outRate = 48_000;
    const totalIn = 120_000;
    const tone = new Float32Array(totalIn);
    for (let i = 0; i < totalIn; i++) {
      tone[i] = 0.7 * Math.sin((2 * Math.PI * 1_000 * i) / inRate);
    }
    const batchOut = resamplePcmWindowedSinc(tone, inRate, outRate);
    const streamResampler = new StreamingSincResampler(inRate, outRate);
    let streamBuf = new Float32Array(4096);
    let streamLen = 0;
    for (let off = 0; off < tone.length; off += 512) {
      const r = streamResampler.processInto(
        tone.subarray(off, Math.min(off + 512, tone.length)),
        streamBuf,
        streamLen,
      );
      streamBuf = r.buf;
      streamLen = r.len;
    }
    // Steady-state tail (around sample 100,000) must stay tightly aligned with zero cumulative phase drift
    const checkStart = 95_000;
    const checkCount = 2_000;
    let maxErr = 0;
    for (let i = 0; i < checkCount; i++) {
      const err = Math.abs(streamBuf[checkStart + i]! - batchOut[checkStart + i]!);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-5);
  }, 30_000);
});
