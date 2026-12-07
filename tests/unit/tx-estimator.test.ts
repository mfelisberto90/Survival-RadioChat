import { afterEach, describe, expect, it, vi } from 'vitest';
import { RadioAudioEngine } from '../../src/audio/audio-engine.js';
import { GgwaveCodec } from '../../src/audio/ggwave-codec.js';
import { ModemRxAccumulator, amplitudeToDbfs } from '../../src/audio/modem-rx.worklet.js';
import {
  LbtChannelBusyError,
  RadioScheduler,
  SchedulerAbortError,
  type TxSchedulerPhase,
} from '../../src/audio/radio-scheduler.js';
import { RobustoCodec } from '../../src/audio/robusto-codec.js';
import {
  BF888S_SAVE_PILOT_MS,
  DEFAULT_MAX_CONTINUOUS_TX_MS,
  DEFAULT_PILOT_MS,
  DEFAULT_TOT_COOLDOWN_MS,
  buildChunkFrameLengths,
  computeParityChunkCount,
  estimateBlobTransmissionDuration,
  estimateFrameDuration,
  estimateOutputPcmSamples,
  estimateTransmissionDuration,
  getEccBytesForLength,
  pickRobustoModeForFrame,
} from '../../src/audio/tx-time-estimator.js';
import { WavFileError, encodeWavPcm16, parseWavPcm } from '../../src/audio/wav-file.js';
import { chunkPayload } from '../../src/protocol/chunker.js';
import {
  CHUNK_HEADER_SIZE,
  MAX_CHUNKS,
  PacketType,
  RadioProfileId,
  getMaxChunkDataForProfile,
} from '../../src/protocol/constants.js';

describe('TX time estimator & ggwave.cpp sample-count parity', () => {
  const codecsToDispose: GgwaveCodec[] = [];

  afterEach(() => {
    while (codecsToDispose.length > 0) {
      codecsToDispose.pop()?.dispose();
    }
  });

  it('computes exact Reed-Solomon ECC byte counts matching ggwave.cpp', () => {
    expect(getEccBytesForLength(1)).toBe(2);
    expect(getEccBytesForLength(2)).toBe(2);
    expect(getEccBytesForLength(3)).toBe(2);
    expect(getEccBytesForLength(4)).toBe(4);
    expect(getEccBytesForLength(5)).toBe(4);
    expect(getEccBytesForLength(9)).toBe(4);
    expect(getEccBytesForLength(10)).toBe(4);
    expect(getEccBytesForLength(15)).toBe(6);
    expect(getEccBytesForLength(140)).toBe(56);

    expect(() => getEccBytesForLength(0)).toThrow(RangeError);
    expect(() => getEccBytesForLength(141)).toThrow(RangeError);
  });

  it('matches real ggwave.wasm encode() output sample counts 100% deterministically across all 5 narrowband profiles', async () => {
    const profiles = [
      RadioProfileId.DT_NORMAL,
      RadioProfileId.DT_FAST,
      RadioProfileId.DT_FASTEST,
      RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      RadioProfileId.AUDIBLE_FAST_BANDPASS,
    ] as const;

    const testLengths = [1, 3, 4, 5, 19, 64, 140] as const;

    const codec = await GgwaveCodec.create({
      profileId: RadioProfileId.DT_NORMAL,
      hardwareSampleRate: 48_000,
      mode: 'tx-only',
    });
    codecsToDispose.push(codec);

    for (const hwRate of [48_000, 44_100] as const) {
      for (const profileId of profiles) {
        codec.reconfigure(profileId, hwRate);
        for (const len of testLengths) {
          const payload = new Uint8Array(len).fill(0x41);
          const encoded = codec.encodeChunk(payload, { tailSilenceMs: 0 });
          const est = estimateFrameDuration(len, profileId);
          const expectedSamples = estimateOutputPcmSamples(est, hwRate);

          expect(encoded.frameSamples).toBe(expectedSamples);
          expect(encoded.pcm.length).toBe(expectedSamples);
          expect(encoded.estimate.audioSec).toBeCloseTo(est.audioSec, 9);
        }
      }
    }
  }, 30_000);

  it('calculates VOX/SAVE pilot, inter-chunk gaps, and <= 45s anti-TOT cooldown breaks accurately', () => {
    // 10 chunks of 140 bytes under DT_FAST (~26.17s per chunk -> forces anti-TOT before chunk 2!)
    const chunks = new Array<number>(4).fill(140);
    const schedule = estimateTransmissionDuration(chunks, RadioProfileId.DT_FAST, {
      bf888sSaveMode: false,
      interChunkGapMs: 200,
    });

    expect(schedule.pilotDurationMs).toBe(DEFAULT_PILOT_MS);
    expect(schedule.totBreaksCount).toBeGreaterThanOrEqual(1);
    expect(schedule.totalCooldownMs).toBe(schedule.totBreaksCount * DEFAULT_TOT_COOLDOWN_MS);

    for (const step of schedule.steps) {
      expect(step.activeTxSegmentMs).toBeLessThanOrEqual(DEFAULT_MAX_CONTINUOUS_TX_MS);
    }

    // BF-888S factory SAVE mode uses 1,150 ms wake pilot
    const bfSchedule = estimateTransmissionDuration([140, 140], RadioProfileId.AUDIBLE_FAST_BANDPASS, {
      bf888sSaveMode: true,
      interChunkGapMs: 250,
    });
    expect(bfSchedule.pilotDurationMs).toBe(BF888S_SAVE_PILOT_MS);
    expect(bfSchedule.steps[0]!.emitPilotBefore).toBe(true);
    expect(bfSchedule.totalDurationMs).toBeGreaterThan(40_000);

    // Reject invalid inter-chunk gaps outside 150..300 ms
    expect(() =>
      estimateTransmissionDuration([50], RadioProfileId.DT_FAST, { interChunkGapMs: 100 }),
    ).toThrow(RangeError);
    expect(() =>
      estimateTransmissionDuration([50], RadioProfileId.DT_FAST, { interChunkGapMs: 350 }),
    ).toThrow(RangeError);
  });

  it('matches chunkPayload frame lengths for both parityChunks = 0 and RS parityChunks > 0', () => {
    for (const blobLen of [1, 72, 134, 135, 136, 501, 2000]) {
      const blob = new Uint8Array(blobLen).fill(0x55);
      for (const parity of [0, 1, 3]) {
        const expectedLengths = chunkPayload(blob, 0x1010, PacketType.DATA_CHUNK, parity).map(
          (f) => f.length,
        );
        expect(buildChunkFrameLengths(blobLen, parity)).toEqual(expectedLengths);

        const est = estimateBlobTransmissionDuration(blobLen, RadioProfileId.DT_FAST, {
          parityChunks: parity,
        });
        expect(est.chunkCount).toBe(expectedLengths.length);
        expect(est.totalDurationMs).toBeGreaterThan(0);
      }
    }

    expect(() => buildChunkFrameLengths(0, 0)).toThrow(RangeError);
    expect(() => buildChunkFrameLengths(100, 255)).toThrow(RangeError);
    expect(() => buildChunkFrameLengths(254 * 134, 2)).toThrow(RangeError);
  });

  it('estimates ROBUSTO TURBO_OFDM & TURBO_K1 durations and output sample counts matching RobustoCodec', async () => {
    const codec = await RobustoCodec.create({
      profileId: RadioProfileId.TURBO_OFDM,
      hardwareSampleRate: 48_000,
    });
    codecsToDispose.push(codec as unknown as GgwaveCodec);

    for (const hwRate of [48_000, 44_100] as const) {
      for (const profileId of [RadioProfileId.TURBO_OFDM, RadioProfileId.TURBO_K1] as const) {
        codec.reconfigure(profileId, hwRate);
        const maxAppFrame = getMaxChunkDataForProfile(profileId) + CHUNK_HEADER_SIZE;
        for (const frameLen of [12, 128, 700, maxAppFrame] as const) {
          const mode = pickRobustoModeForFrame(frameLen, profileId);
          expect(mode.capacityBytes).toBeGreaterThanOrEqual(mode.l2Bytes);
          const est = estimateFrameDuration(frameLen, profileId);
          expect(est.internalSampleRate).toBe(48_000);
          expect(est.nSymbols).toBe(mode.symbolCount);

          const payload = new Uint8Array(frameLen).fill(0x3c);
          const encoded = codec.encodeChunk(payload, { tailSilenceMs: 0 });
          const expectedSamples = estimateOutputPcmSamples(est, hwRate);
          expect(encoded.frameSamples).toBe(expectedSamples);
          expect(encoded.pcm.length).toBe(expectedSamples);
        }
      }
    }

    const turboBlobEst = estimateBlobTransmissionDuration(6_000, RadioProfileId.TURBO_K1, {
      parityChunks: 1,
    });
    expect(turboBlobEst.chunkCount).toBe(3);
    expect(turboBlobEst.totalDurationMs).toBeGreaterThan(0);
  }, 30_000);

  it('computes FEC parity chunk counts across modes and narrowband/ROBUSTO shard limits', () => {
    expect(computeParityChunkCount(500, 'off')).toBe(0);
    expect(computeParityChunkCount(134, 'plus1')).toBe(1);
    expect(computeParityChunkCount(134, 'plus2')).toBe(2);
    expect(computeParityChunkCount(134 * 8, 'pct25')).toBe(2);
    expect(computeParityChunkCount(134 * 9, 'pct25')).toBe(3);

    // ROBUSTO uses 2-byte trailer when maxChunkData > 255
    const robustoMax = getMaxChunkDataForProfile(RadioProfileId.TURBO_OFDM);
    expect(computeParityChunkCount(robustoMax * 4, 'pct25', robustoMax)).toBeGreaterThanOrEqual(1);

    // Clamps at MAX_CHUNKS - dataCount
    expect(computeParityChunkCount(134 * MAX_CHUNKS, 'plus2')).toBe(0);
    expect(computeParityChunkCount(134 * (MAX_CHUNKS - 1), 'plus2')).toBe(1);

    expect(() => computeParityChunkCount(0, 'plus1')).toThrow(RangeError);
    expect(() => computeParityChunkCount(-5, 'pct25')).toThrow(RangeError);
  });
});

function buildExtensibleWav(options: {
  channels?: number;
  sampleRate?: number;
  bitsPerSample?: number;
  cbSize?: number;
  validBitsPerSample?: number;
  subFormatGuid: readonly number[];
  samplesCount?: number;
}): Uint8Array {
  const channels = options.channels ?? 1;
  const sampleRate = options.sampleRate ?? 48_000;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const cbSize = options.cbSize ?? 22;
  const validBitsPerSample = options.validBitsPerSample ?? bitsPerSample;
  const samplesCount = options.samplesCount ?? 120;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = samplesCount * blockAlign;
  const fmtChunkSize = 40;
  const buf = new Uint8Array(12 + 8 + fmtChunkSize + 8 + dataBytes);
  const dv = new DataView(buf.buffer);

  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, buf.byteLength - 8, true);
  buf.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE

  buf.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  dv.setUint32(16, fmtChunkSize, true);
  dv.setUint16(20, 0xfffe, true); // WAVE_FORMAT_EXTENSIBLE
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bitsPerSample, true);
  dv.setUint16(36, cbSize, true);
  dv.setUint16(38, validBitsPerSample, true);
  dv.setUint32(40, 0x04, true); // dwChannelMask
  buf.set(options.subFormatGuid, 44);

  const dataOff = 12 + 8 + fmtChunkSize;
  buf.set([0x64, 0x61, 0x74, 0x61], dataOff); // data
  dv.setUint32(dataOff + 4, dataBytes, true);
  for (let i = 0; i < samplesCount * channels; i++) {
    const off = dataOff + 8 + i * bytesPerSample;
    if (bitsPerSample === 16) {
      dv.setInt16(off, Math.round(0.25 * 32767 * Math.sin(i * 0.1)), true);
    } else if (bitsPerSample === 32) {
      dv.setFloat32(off, 0.25 * Math.sin(i * 0.1), true);
    }
  }
  return buf;
}

describe('WAV parser hardening (WAVE_FORMAT_EXTENSIBLE 16B GUID & targetSampleRate clamp)', () => {
  const PCM_GUID = [
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ] as const;
  const FLOAT_GUID = [
    0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ] as const;

  it('verifies all 16 bytes of WAVE_FORMAT_EXTENSIBLE SubFormat GUID and wValidBitsPerSample', () => {
    const validPcm = buildExtensibleWav({ bitsPerSample: 16, subFormatGuid: PCM_GUID });
    const parsedPcm = parseWavPcm(validPcm);
    expect(parsedPcm.audioFormat).toBe(1);
    expect(parsedPcm.samples.length).toBe(120);

    const validFloat = buildExtensibleWav({ bitsPerSample: 32, subFormatGuid: FLOAT_GUID });
    const parsedFloat = parseWavPcm(validFloat);
    expect(parsedFloat.audioFormat).toBe(3);
    expect(parsedFloat.samples.length).toBe(120);

    // Spoofed vendor GUID sharing the first 2 bytes (0x0001) but differing in tail bytes must reject
    const spoofedGuid: number[] = [...PCM_GUID];
    spoofedGuid[15] = 0x72;
    expect(() =>
      parseWavPcm(buildExtensibleWav({ bitsPerSample: 16, subFormatGuid: spoofedGuid })),
    ).toThrow(WavFileError);

    // Invalid wValidBitsPerSample (0 or > bitsPerSample) and cbSize < 22 must reject
    expect(() =>
      parseWavPcm(
        buildExtensibleWav({ bitsPerSample: 16, validBitsPerSample: 0, subFormatGuid: PCM_GUID }),
      ),
    ).toThrow(WavFileError);
    expect(() =>
      parseWavPcm(
        buildExtensibleWav({ bitsPerSample: 16, validBitsPerSample: 24, subFormatGuid: PCM_GUID }),
      ),
    ).toThrow(WavFileError);
    expect(() =>
      parseWavPcm(buildExtensibleWav({ bitsPerSample: 16, cbSize: 18, subFormatGuid: PCM_GUID })),
    ).toThrow(WavFileError);
  });

  it('clamps targetSampleRate to 8,000..192,000 Hz to prevent resampler OOM', () => {
    const wav = encodeWavPcm16(new Float32Array(480), 48_000, 1);
    expect(parseWavPcm(wav, 100).sampleRate).toBe(8_000);
    expect(parseWavPcm(wav, 500_000).sampleRate).toBe(192_000);
    expect(() => parseWavPcm(wav, 0)).toThrow(WavFileError);
    expect(() => parseWavPcm(wav, Number.NaN)).toThrow(WavFileError);
  });
});

describe('RadioScheduler, ModemRxAccumulator & RadioAudioEngine lifecycle hardening', () => {
  const enginesToDispose: RadioAudioEngine[] = [];

  afterEach(async () => {
    while (enginesToDispose.length > 0) {
      await enginesToDispose.pop()?.dispose();
    }
  });

  it('cancels cleanly during wake pilot with zero UnhandledPromiseRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let pilotCalls = 0;
      const scheduler = new RadioScheduler(
        {
          sampleRate: 48_000,
          encodeChunk: () => new Float32Array(1024),
          synthesizePilot: () => new Float32Array(1024),
          playPcm: async () => {},
          getAudioTimeSec: () => 1.0,
          playPcmAt: (_pcm, scheduledTimeSec, signal, onScheduled) => {
            pilotCalls++;
            const start = scheduledTimeSec ?? 1.02;
            const end = start + 0.5;
            onScheduled?.(start, end);
            return new Promise<number>((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  // Reject async on microtask to mimic real AudioContext source abort
                  queueMicrotask(() => reject(new SchedulerAbortError()));
                },
                { once: true },
              );
            });
          },
        },
        RadioProfileId.DT_FAST,
      );

      const txPromise = scheduler.transmitAll([new Uint8Array(20)]);
      await new Promise((r) => setTimeout(r, 15));
      expect(pilotCalls).toBe(2); // Both pilot and chunk0 were scheduled in parallel
      scheduler.cancel();

      const res = await txPromise;
      await new Promise((r) => setTimeout(r, 20));
      expect(res.status).toBe('cancelled');
      expect(unhandled).toEqual([]);
      expect(scheduler.transmitting).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('tracks shouldMuteRx across LBT/TOT/TX phases, surfaces LBT timeout telemetry, and handles encodeChunk latency drift', async () => {
    const muteHistory: Array<{ phase: TxSchedulerPhase; rxMuted: boolean }> = [];
    let busyChecks = 0;
    let clockSec = 10.0;
    const scheduledStarts: number[] = [];
    let pilotSynthCount = 0;

    const scheduler = new RadioScheduler(
      {
        sampleRate: 48_000,
        encodeChunk: async () => {
          // Simulate slow 550 ms mobile encoding before chunk 1
          if (scheduledStarts.length >= 2) {
            clockSec += 0.55;
          }
          return new Float32Array(4800); // 0.1s
        },
        synthesizePilot: () => {
          pilotSynthCount++;
          return new Float32Array(2400); // 0.05s
        },
        playPcm: async () => {},
        getAudioTimeSec: () => clockSec,
        playPcmAt: async (pcm, when, _sig, onScheduled) => {
          const start = Math.max(clockSec + 0.015, when ?? clockSec + 0.015);
          const end = start + pcm.length / 48_000;
          scheduledStarts.push(start);
          onScheduled?.(start, end);
          clockSec = end;
          return end;
        },
        isChannelBusy: () => {
          busyChecks++;
          return busyChecks <= 2;
        },
        sleep: async () => {},
      },
      RadioProfileId.DT_FAST,
    );

    const res = await scheduler.transmitAll([new Uint8Array(20), new Uint8Array(20)], {
      interChunkGapMs: 200,
      lbtCheckIntervalMs: 20,
      lbtQuietDwellMs: 20,
      onProgress: (p) => muteHistory.push({ phase: p.phase, rxMuted: p.rxMuted }),
    });

    expect(res.status).toBe('completed');
    expect(res.lbtTimedOut).toBe(false);
    expect(res.lbtTimedOutCount).toBe(0);
    // lbt-wait does NOT mute RX; pilot/transmitting/gap DO mute RX
    expect(muteHistory.some((m) => m.phase === 'lbt-wait' && m.rxMuted === false)).toBe(true);
    expect(muteHistory.some((m) => m.phase === 'transmitting' && m.rxMuted === true)).toBe(true);
    // Slow 550 ms encodeChunk triggered a VOX re-wake pilot before chunk 1
    expect(pilotSynthCount).toBe(2);

    // Strict LBT rejection when lbtRejectOnTimeout is enabled
    let timeoutEvents = 0;
    const strictScheduler = new RadioScheduler(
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
    await expect(
      strictScheduler.transmitAll([new Uint8Array(20)], {
        lbtCheckIntervalMs: 20,
        lbtMaxWaitMs: 30,
        lbtRejectOnTimeout: true,
        onLbtTimeout: () => {
          timeoutEvents++;
        },
      }),
    ).rejects.toBeInstanceOf(LbtChannelBusyError);
    expect(timeoutEvents).toBe(1);
    expect(strictScheduler.transmitting).toBe(false);
  });

  it('guards NaN in amplitudeToDbfs and caps/validates ModemRxAccumulator pool', () => {
    expect(amplitudeToDbfs(Number.NaN)).toBe(-120);
    expect(amplitudeToDbfs(-1)).toBe(-120);
    expect(amplitudeToDbfs(1)).toBeCloseTo(0, 6);

    const acc = new ModemRxAccumulator(2, 3);
    expect(acc.availablePoolCount).toBe(2);
    // Detached/empty ArrayBuffer rejected
    expect(acc.recycleBuffer(new ArrayBuffer(0))).toBe(false);
    // Valid 4096-byte buffer accepted up to maxPoolSize=3, then rejected
    expect(acc.recycleBuffer(new ArrayBuffer(1024 * 4))).toBe(true);
    expect(acc.availablePoolCount).toBe(3);
    expect(acc.recycleBuffer(new ArrayBuffer(1024 * 4))).toBe(false);
    expect(acc.availablePoolCount).toBe(3);
  });

  it('hardens RadioAudioEngine: resumeInFlight lock, no interrupted auto-resume, closed recreation, recoverable errors, pre-mic rebuild & WeakSet worklet', async () => {
    const origNav = globalThis.navigator;
    const origAudioCtx = globalThis.AudioContext;
    const origWorklet = globalThis.AudioWorkletNode;

    let ctxCounter = 0;
    let resumeCalls = 0;
    let addModuleCalls = 0;
    const postedMessages: unknown[] = [];
    const createdContexts: Array<{
      id: number;
      state: string;
      emitState(s: string): void;
      closed: boolean;
    }> = [];

    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          audioSession: { type: 'auto' },
          mediaDevices: {
            getUserMedia: async () => ({
              getTracks: () => [
                {
                  stop: () => {},
                  addEventListener: () => {},
                  removeEventListener: () => {},
                },
              ],
            }),
          },
        },
      });

      class LifecycleMockContext {
        readonly id = ++ctxCounter;
        sampleRate = 48_000;
        state: string = 'running';
        currentTime = 1.0;
        destination = {};
        closed = false;
        private readonly listeners = new Set<() => void>();
        audioWorklet = {
          addModule: async () => {
            addModuleCalls++;
          },
        };

        constructor() {
          createdContexts.push(this);
        }

        emitState(s: string): void {
          this.state = s;
          for (const fn of this.listeners) fn();
        }
        addEventListener(ev: string, fn: () => void) {
          if (ev === 'statechange') this.listeners.add(fn);
        }
        removeEventListener(ev: string, fn: () => void) {
          if (ev === 'statechange') this.listeners.delete(fn);
        }
        async resume() {
          resumeCalls++;
          await new Promise((r) => setTimeout(r, 20));
          if (this.state === 'suspended') {
            this.state = 'running';
          }
        }
        async close() {
          this.closed = true;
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
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
        createBuffer(_ch: number, len: number, sr: number) {
          const data = new Float32Array(len);
          return { length: len, sampleRate: sr, getChannelData: () => data };
        }
        createBufferSource() {
          return {
            buffer: null as { length: number; sampleRate: number } | null,
            onended: null as (() => void) | null,
            connect() {},
            disconnect() {},
            stop() {},
            start() {},
          };
        }
      }

      class MockWorkletNode {
        port = {
          onmessage: null as ((ev: MessageEvent) => void) | null,
          postMessage: (msg: unknown) => {
            postedMessages.push(msg);
          },
        };
        onprocessorerror: ((ev: Event) => void) | null = null;
        connect() {}
        disconnect() {}
      }

      // @ts-expect-error mock AudioContext
      globalThis.AudioContext = LifecycleMockContext;
      // @ts-expect-error mock AudioWorkletNode
      globalThis.AudioWorkletNode = MockWorkletNode;

      const engine = new RadioAudioEngine();
      enginesToDispose.push(engine);

      // 1. Pre-mic playback creates ctx #1
      await engine.ensureContext();
      expect(createdContexts.length).toBe(1);

      // 2. Concurrent resumeContext() shares single resumeInFlight lock
      createdContexts[0]!.state = 'suspended';
      await Promise.all([engine.resumeContext(), engine.resumeContext(), engine.resumeContext()]);
      expect(resumeCalls).toBe(1);
      expect(createdContexts[0]!.state).toBe('running');

      // 3. 'interrupted' statechange MUST NOT auto-resume
      const beforeInterruptedResumes = resumeCalls;
      createdContexts[0]!.emitState('interrupted');
      await new Promise((r) => setTimeout(r, 30));
      expect(resumeCalls).toBe(beforeInterruptedResumes);

      // 4. ensureContext() throws clear recoverable error when stuck 'interrupted'
      await expect(engine.ensureContext()).rejects.toThrow(/interrupted/i);

      // 5. Closed context is recreated automatically
      createdContexts[0]!.state = 'closed';
      await engine.ensureContext();
      expect(createdContexts.length).toBe(2);

      // 6. startRx() rebuilds pre-mic playback context (#2 -> #3) after getUserMedia and loads worklet via WeakSet
      await engine.startRx();
      expect(createdContexts.length).toBe(3);
      expect(createdContexts[1]!.closed).toBe(true);
      expect(addModuleCalls).toBe(1);

      // 7. recycleRxBuffer ignores detached buffers without throwing
      expect(() => engine.recycleRxBuffer(new ArrayBuffer(0))).not.toThrow();

      // 8. stopRx() posts { type: 'stop' } to the worklet
      await engine.stopRx();
      expect(postedMessages).toContainEqual({ type: 'stop' });

      // 9. Second startRx() reuses the mic-routed context (#3) without reloading worklet module
      await engine.startRx();
      expect(createdContexts.length).toBe(3);
      expect(addModuleCalls).toBe(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      globalThis.AudioContext = origAudioCtx;
      globalThis.AudioWorkletNode = origWorklet;
    }
  });

  it('bounds playPcmAt() with durationMs + 2000ms timeout fallback, 15ms lookahead, and source.start() cleanup', async () => {
    const origNav = globalThis.navigator;
    const origAudioCtx = globalThis.AudioContext;
    let shouldThrowOnStart = false;
    const startedAt: number[] = [];

    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { audioSession: { type: 'auto' } },
      });

      class TimeoutMockContext {
        sampleRate = 48_000;
        state = 'running';
        currentTime = 2.0;
        destination = {};
        addEventListener() {}
        removeEventListener() {}
        async resume() {}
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
        createBuffer(_ch: number, len: number, sr: number) {
          const data = new Float32Array(len);
          return { length: len, sampleRate: sr, getChannelData: () => data };
        }
        createBufferSource() {
          return {
            buffer: null as { length: number; sampleRate: number } | null,
            onended: null as (() => void) | null,
            connect() {},
            disconnect() {},
            stop() {},
            start(when?: number) {
              if (when !== undefined) startedAt.push(when);
              if (shouldThrowOnStart) {
                throw new Error('InvalidStateError: source.start failed');
              }
              // Intentionally never fire onended to exercise bounded timeout fallback
            },
          };
        }
      }

      // @ts-expect-error mock AudioContext
      globalThis.AudioContext = TimeoutMockContext;

      const engine = new RadioAudioEngine();
      enginesToDispose.push(engine);

      const ctrl = new AbortController();
      shouldThrowOnStart = true;
      await expect(
        engine.playPcmAt(new Float32Array(4800), undefined, ctrl.signal),
      ).rejects.toThrow(/source\.start failed/);
      // Verify 15 ms lookahead applied when scheduledTimeSec is undefined
      expect(startedAt[0]).toBeCloseTo(2.015, 6);

      // Now test bounded timeout fallback when clock freezes without firing onended
      shouldThrowOnStart = false;
      vi.useFakeTimers();
      try {
        const p = engine.playPcmAt(new Float32Array(4800), undefined, ctrl.signal);
        const assertion = expect(p).rejects.toThrow(/timed out/i);
        await vi.advanceTimersByTimeAsync(2_200);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      globalThis.AudioContext = origAudioCtx;
    }
  });
});
