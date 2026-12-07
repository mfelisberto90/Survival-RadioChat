import { RadioProfileId, isRobustoProfile } from '../protocol/constants.js';
import {
  DEFAULT_HARDWARE_SAMPLE_RATE,
  GgwaveCodec,
  GgwaveCodecError,
  UniversalRadioCodec,
  generateSilence,
  synthesizeWakePilot,
  type GgwaveCodecOptions,
  type UniversalDecodeResult,
  type UniversalRxStatus,
} from './ggwave-codec.js';
import { RobustoCodec } from './robusto-codec.js';

export const RX_BANDPASS_LOW_HZ = 650;
export const RX_BANDPASS_HIGH_HZ = 2_900;
export const ROBUSTO_RX_BANDPASS_LOW_HZ = 80;
export const ROBUSTO_RX_BANDPASS_HIGH_HZ = 3_200;
export const DC_BLOCKER_POLE = 0.995;

// 4th-order Butterworth cascaded 2nd-order section Q factors: 1/(2*cos(pi/8)), 1/(2*cos(3*pi/8))
const BUTTERWORTH_4TH_Q1 = 0.541196100146197;
const BUTTERWORTH_4TH_Q2 = 1.3065629648763766;

interface BiquadStage {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

function createButterworthBiquad(
  type: 'hpf' | 'lpf',
  freqHz: number,
  sampleRate: number,
  q: number,
): BiquadStage {
  const clampedFreq = Math.max(10, Math.min(freqHz, sampleRate * 0.45));
  const w0 = (2 * Math.PI * clampedFreq) / sampleRate;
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
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
  };
}

/**
 * Stateful streaming DC blocker + 4th-order Butterworth RX bandpass filter (650-2,900 Hz)
 * executed inside dsp.worker.ts before ggwave slots (leaves raw ADC peakDbfs clip detection
 * untouched inside modem-rx.worklet.ts).
 */
export class RxBandpassFilter {
  readonly sampleRate: number;
  readonly lowHz: number;
  readonly highHz: number;
  private dcPrevX = 0;
  private dcPrevY = 0;
  private readonly stages: readonly BiquadStage[];

  constructor(
    sampleRate: number = DEFAULT_HARDWARE_SAMPLE_RATE,
    lowHz: number = RX_BANDPASS_LOW_HZ,
    highHz: number = RX_BANDPASS_HIGH_HZ,
  ) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new RangeError('sampleRate must be positive');
    }
    this.sampleRate = sampleRate;
    this.highHz = Math.min(highHz, sampleRate * 0.45);
    this.lowHz = Math.min(lowHz, this.highHz * 0.6);
    this.stages = [
      createButterworthBiquad('hpf', this.lowHz, sampleRate, BUTTERWORTH_4TH_Q1),
      createButterworthBiquad('hpf', this.lowHz, sampleRate, BUTTERWORTH_4TH_Q2),
      createButterworthBiquad('lpf', this.highHz, sampleRate, BUTTERWORTH_4TH_Q1),
      createButterworthBiquad('lpf', this.highHz, sampleRate, BUTTERWORTH_4TH_Q2),
    ];
  }

  reset(): void {
    this.dcPrevX = 0;
    this.dcPrevY = 0;
    for (const s of this.stages) {
      s.x1 = 0;
      s.x2 = 0;
      s.y1 = 0;
      s.y2 = 0;
    }
  }

  process(input: Float32Array): Float32Array {
    if (input.length === 0) return input.slice();
    const out = new Float32Array(input.length);
    const s0 = this.stages[0]!;
    const s1 = this.stages[1]!;
    const s2 = this.stages[2]!;
    const s3 = this.stages[3]!;

    for (let i = 0; i < input.length; i++) {
      const rawX = input[i]!;
      const x = Number.isFinite(rawX) ? rawX : 0;
      const dcY = x - this.dcPrevX + DC_BLOCKER_POLE * this.dcPrevY;
      this.dcPrevX = x;
      this.dcPrevY = dcY;

      const y0 = s0.b0 * dcY + s0.b1 * s0.x1 + s0.b2 * s0.x2 - s0.a1 * s0.y1 - s0.a2 * s0.y2;
      s0.x2 = s0.x1;
      s0.x1 = dcY;
      s0.y2 = s0.y1;
      s0.y1 = y0;

      const y1 = s1.b0 * y0 + s1.b1 * s1.x1 + s1.b2 * s1.x2 - s1.a1 * s1.y1 - s1.a2 * s1.y2;
      s1.x2 = s1.x1;
      s1.x1 = y0;
      s1.y2 = s1.y1;
      s1.y1 = y1;

      const y2 = s2.b0 * y1 + s2.b1 * s2.x1 + s2.b2 * s2.x2 - s2.a1 * s2.y1 - s2.a2 * s2.y2;
      s2.x2 = s2.x1;
      s2.x1 = y1;
      s2.y2 = s2.y1;
      s2.y1 = y2;

      const y3 = s3.b0 * y2 + s3.b1 * s3.x1 + s3.b2 * s3.x2 - s3.a1 * s3.y1 - s3.a2 * s3.y2;
      s3.x2 = s3.x1;
      s3.x1 = y2;
      s3.y2 = s3.y1;
      s3.y1 = y3;

      out[i] = y3;
    }
    return out;
  }
}

export interface SpectrumAnalysisResult {
  readonly fftSize: number;
  readonly sampleRate: number;
  readonly binHz: number;
  readonly magnitudesDb: Float32Array;
  readonly peakFrequencyHz: number;
  readonly peakDb: number;
  readonly rmsDb: number;
  readonly bandEnergyRatio300To3000: number;
  readonly passbandPeakDb: number;
  readonly passbandNoiseFloorDb: number;
  readonly passbandSnrDb: number;
}

/**
 * Pure radix-2 Cooley-Tukey FFT + Hann window for real-time 300-3,000 Hz spectrum analysis
 * inside the DSP worker (no DOM/WebAudio dependency).
 */
export function computeSpectrumAnalysis(
  samples: Float32Array,
  sampleRate: number = DEFAULT_HARDWARE_SAMPLE_RATE,
  fftSize = 1024,
): SpectrumAnalysisResult {
  if (!Number.isInteger(fftSize) || fftSize < 64 || (fftSize & (fftSize - 1)) !== 0) {
    throw new RangeError('fftSize must be a power of 2 >= 64');
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError('sampleRate must be positive');
  }

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const copyLen = Math.min(samples.length, fftSize);

  let sumSq = 0;
  for (let i = 0; i < copyLen; i++) {
    const s = samples[i]!;
    sumSq += s * s;
    const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
    re[i] = s * hann;
  }
  const rms = copyLen > 0 ? Math.sqrt(sumSq / copyLen) : 0;
  const rmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -120;

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < fftSize; i++) {
    let bit = fftSize >> 1;
    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }

  // Iterative Cooley-Tukey butterflies
  for (let len = 2; len <= fftSize; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(ang);
    const wStepIm = Math.sin(ang);

    for (let i = 0; i < fftSize; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const evenIdx = i + k;
        const oddIdx = evenIdx + half;
        const oRe = re[oddIdx]!;
        const oIm = im[oddIdx]!;
        const tRe = wRe * oRe - wIm * oIm;
        const tIm = wRe * oIm + wIm * oRe;

        re[oddIdx] = re[evenIdx]! - tRe;
        im[oddIdx] = im[evenIdx]! - tIm;
        re[evenIdx] = re[evenIdx]! + tRe;
        im[evenIdx] = im[evenIdx]! + tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  const binCount = fftSize >> 1;
  const binHz = sampleRate / fftSize;
  const magnitudesDb = new Float32Array(binCount);
  const scale = 2 / fftSize;

  let peakBin = 0;
  let peakMag = -1;
  let totalPower = 0;
  let bandPower = 0;
  let passbandPeakDb = -120;
  const bandMagsDb: number[] = [];

  for (let b = 0; b < binCount; b++) {
    const r = re[b]!;
    const m = im[b]!;
    const mag = Math.sqrt(r * r + m * m) * scale;
    const pwr = mag * mag;
    totalPower += pwr;

    const db = mag > 1e-9 ? 20 * Math.log10(mag) : -120;
    magnitudesDb[b] = db;

    const freq = b * binHz;
    if (freq >= 300 && freq <= 3000) {
      bandPower += pwr;
      bandMagsDb.push(db);
    }
    if (freq >= 300 && freq <= RX_BANDPASS_HIGH_HZ && db > passbandPeakDb) {
      passbandPeakDb = db;
    }
    if (mag > peakMag) {
      peakMag = mag;
      peakBin = b;
    }
  }

  bandMagsDb.sort((a, b) => a - b);
  const floorIdx = Math.min(bandMagsDb.length - 1, Math.floor(bandMagsDb.length * 0.35));
  const passbandNoiseFloorDb = bandMagsDb.length > 0 ? bandMagsDb[floorIdx]! : -120;
  const passbandSnrDb =
    passbandPeakDb > -115 ? Math.max(0, passbandPeakDb - passbandNoiseFloorDb) : 0;

  const peakDb = peakMag > 1e-9 ? 20 * Math.log10(peakMag) : -120;
  const bandEnergyRatio300To3000 = totalPower > 1e-12 ? bandPower / totalPower : 0;

  return {
    fftSize,
    sampleRate,
    binHz,
    magnitudesDb,
    peakFrequencyHz: peakBin * binHz,
    peakDb,
    rmsDb,
    bandEnergyRatio300To3000,
    passbandPeakDb,
    passbandNoiseFloorDb,
    passbandSnrDb,
  };
}

export type DspWorkerRequest =
  | ({ readonly id: string; readonly op: 'init'; readonly universalRx?: boolean } & GgwaveCodecOptions)
  | {
      readonly id: string;
      readonly op: 'reconfigure';
      readonly profileId: RadioProfileId;
      readonly hardwareSampleRate?: number;
    }
  | {
      readonly id: string;
      readonly op: 'encodeChunk';
      readonly chunkBytes: Uint8Array;
      readonly tailSilenceMs?: number;
      readonly volume?: number;
    }
  | {
      readonly id: string;
      readonly op: 'decodeSamples';
      readonly samples: Float32Array;
      readonly computeSpectrum?: boolean;
      readonly bypassRxFilter?: boolean;
    }
  | { readonly id: string; readonly op: 'flushRx'; readonly durationMs?: number }
  | { readonly id: string; readonly op: 'resetRx' }
  | {
      readonly id: string;
      readonly op: 'synthesizePilot';
      readonly durationMs?: number;
      readonly sampleRate?: number;
      readonly guardMs?: number;
    }
  | {
      readonly id: string;
      readonly op: 'analyzeSpectrum';
      readonly samples: Float32Array;
      readonly sampleRate?: number;
      readonly fftSize?: number;
    }
  | { readonly id: string; readonly op: 'dispose' };

export type DspWorkerResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string };

export function createDspWorkerSession() {
  let codec: GgwaveCodec | UniversalRadioCodec | null = null;
  let robusto: RobustoCodec | null = null;
  let activeTxProfileId: RadioProfileId = RadioProfileId.AUDIBLE_NORMAL_BANDPASS;
  let activeSampleRate: number = DEFAULT_HARDWARE_SAMPLE_RATE;
  let activeUseUniversal = true;
  let activeCodecMode: 'tx-and-rx' | 'tx-only' | 'rx-only' = 'tx-and-rx';
  let activeVolume: number | undefined;
  let activeSoundMarkerThreshold: number | undefined;
  let rxFilter: RxBandpassFilter | null = null;
  let robustoRxFilter: RxBandpassFilter | null = null;
  let opQueue: Promise<void> = Promise.resolve();

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = opQueue.then(fn, fn);
    opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function assertInitialized(): void {
    const hasGgwave = codec !== null && !codec.isDisposed;
    const hasRobusto = robusto !== null && !robusto.isDisposed;
    if (!hasGgwave && !hasRobusto) {
      throw new GgwaveCodecError('DSP codec not initialized; call init first');
    }
  }

  function disposeCodecs(): void {
    if (codec && !codec.isDisposed) {
      codec.dispose();
    }
    if (robusto && !robusto.isDisposed) {
      robusto.dispose();
    }
    codec = null;
    robusto = null;
    rxFilter = null;
    robustoRxFilter = null;
    activeUseUniversal = true;
    activeCodecMode = 'tx-and-rx';
    activeVolume = undefined;
    activeSoundMarkerThreshold = undefined;
  }

  function ensureRxFilter(sampleRate: number): RxBandpassFilter {
    if (!rxFilter || rxFilter.sampleRate !== sampleRate) {
      rxFilter = new RxBandpassFilter(sampleRate, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ);
    }
    return rxFilter;
  }

  function ensureRobustoRxFilter(sampleRate: number): RxBandpassFilter {
    if (!robustoRxFilter || robustoRxFilter.sampleRate !== sampleRate) {
      robustoRxFilter = new RxBandpassFilter(
        sampleRate,
        ROBUSTO_RX_BANDPASS_LOW_HZ,
        ROBUSTO_RX_BANDPASS_HIGH_HZ,
      );
    }
    return robustoRxFilter;
  }

  function emptyRxStatus(): UniversalRxStatus {
    return {
      syncing: false,
      statusMessage: null,
      activeSlots: [],
      suppressedFalseAlarms: 0,
      failedWithoutDecode: false,
    };
  }

  function mergeDecodeResults(
    ggRes: UniversalDecodeResult | null,
    rbRes: UniversalDecodeResult | null,
  ): UniversalDecodeResult {
    const frames: Uint8Array[] = [];
    const decodedProfiles: RadioProfileId[] = [];
    if (ggRes) {
      frames.push(...ggRes.frames);
      decodedProfiles.push(...ggRes.decodedProfiles);
    }
    if (rbRes) {
      frames.push(...rbRes.frames);
      decodedProfiles.push(...rbRes.decodedProfiles);
    }
    const ggSt = ggRes?.rxStatus ?? emptyRxStatus();
    const rbSt = rbRes?.rxStatus ?? emptyRxStatus();
    const syncing = ggSt.syncing || rbSt.syncing;
    const anyDecoded = frames.length > 0;
    const crossSuppressed =
      (ggSt.failedWithoutDecode && (rbSt.syncing || (rbRes?.frames.length ?? 0) > 0 || (robusto?.isBusy ?? false))) ||
      (rbSt.failedWithoutDecode && (ggSt.syncing || (ggRes?.frames.length ?? 0) > 0));
    const rxStatus: UniversalRxStatus = {
      syncing,
      statusMessage: syncing
        ? rbSt.statusMessage ?? ggSt.statusMessage ?? 'Syncing incoming RF frame...'
        : null,
      activeSlots: ggSt.activeSlots,
      suppressedFalseAlarms: ggSt.suppressedFalseAlarms + (crossSuppressed ? 1 : 0),
      failedWithoutDecode:
        !syncing && !anyDecoded && !crossSuppressed && (ggSt.failedWithoutDecode || rbSt.failedWithoutDecode),
    };
    return { frames, decodedProfiles, rxStatus };
  }

  function collectTransferables(result: unknown): Transferable[] {
    const transfers: Transferable[] = [];
    if (!result || typeof result !== 'object') return transfers;
    const obj = result as Record<string, unknown>;
    if (obj['pcm'] instanceof Float32Array) {
      transfers.push(obj['pcm'].buffer);
    }
    if (Array.isArray(obj['frames'])) {
      for (const f of obj['frames']) {
        if (f instanceof Uint8Array) {
          transfers.push(f.buffer);
        }
      }
    }
    if (obj['spectrum'] && typeof obj['spectrum'] === 'object') {
      const spec = obj['spectrum'] as Record<string, unknown>;
      if (spec['magnitudesDb'] instanceof Float32Array) {
        transfers.push(spec['magnitudesDb'].buffer);
      }
    }
    if (obj['magnitudesDb'] instanceof Float32Array) {
      transfers.push(obj['magnitudesDb'].buffer);
    }
    return transfers;
  }

  async function executeRequest(req: DspWorkerRequest): Promise<DspWorkerResponse> {
    try {
      switch (req.op) {
        case 'init': {
          disposeCodecs();
          const hwRate = req.hardwareSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
          if (!Number.isFinite(hwRate) || hwRate <= 0) {
            throw new GgwaveCodecError('hardwareSampleRate must be positive');
          }
          const useUniversal = req.universalRx ?? req.mode !== 'tx-only';
          const codecMode = req.mode ?? 'tx-and-rx';

          try {
            if (useUniversal) {
              const ggTxProfile = isRobustoProfile(req.profileId)
                ? RadioProfileId.AUDIBLE_FAST_BANDPASS
                : req.profileId;
              const rbProfile = isRobustoProfile(req.profileId)
                ? req.profileId
                : RadioProfileId.TURBO_OFDM;

              const ggPromise = UniversalRadioCodec.create({
                txProfileId: ggTxProfile,
                hardwareSampleRate: hwRate,
                ...(req.volume !== undefined ? { volume: req.volume } : {}),
              });
              const rbPromise = RobustoCodec.create({
                profileId: rbProfile,
                hardwareSampleRate: hwRate,
                mode: 'tx-and-rx',
              }).then(
                (instance) => ({ ok: true as const, instance }),
                (error: unknown) => ({ ok: false as const, error }),
              );

              let ggInstance: UniversalRadioCodec;
              try {
                ggInstance = await ggPromise;
              } catch (err) {
                const rbOutcome = await rbPromise;
                if (rbOutcome.ok && !rbOutcome.instance.isDisposed) {
                  rbOutcome.instance.dispose();
                }
                throw err;
              }

              const rbOutcome = await rbPromise;
              if (!rbOutcome.ok) {
                if (isRobustoProfile(req.profileId)) {
                  if (!ggInstance.isDisposed) {
                    ggInstance.dispose();
                  }
                  throw rbOutcome.error;
                }
                codec = ggInstance;
                robusto = null;
              } else {
                codec = ggInstance;
                robusto = rbOutcome.instance;
              }
            } else if (isRobustoProfile(req.profileId)) {
              robusto = await RobustoCodec.create({
                profileId: req.profileId,
                hardwareSampleRate: hwRate,
                mode: codecMode,
              });
            } else {
              codec = await GgwaveCodec.create({
                profileId: req.profileId,
                hardwareSampleRate: hwRate,
                ...(req.volume !== undefined ? { volume: req.volume } : {}),
                ...(req.soundMarkerThreshold !== undefined
                  ? { soundMarkerThreshold: req.soundMarkerThreshold }
                  : {}),
                mode: codecMode,
              });
            }

            activeTxProfileId = req.profileId;
            activeSampleRate = hwRate;
            activeUseUniversal = useUniversal;
            activeCodecMode = codecMode;
            activeVolume = req.volume;
            activeSoundMarkerThreshold = req.soundMarkerThreshold;
            rxFilter = codec
              ? new RxBandpassFilter(hwRate, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ)
              : null;
            robustoRxFilter = robusto
              ? new RxBandpassFilter(hwRate, ROBUSTO_RX_BANDPASS_LOW_HZ, ROBUSTO_RX_BANDPASS_HIGH_HZ)
              : null;
          } catch (err) {
            disposeCodecs();
            throw err;
          }

          const blockSamples = codec?.rxBlockSizeSamples ?? 1024;
          return {
            id: req.id,
            ok: true,
            result: {
              profileId: activeTxProfileId,
              sampleRate: activeSampleRate,
              rxBlockSizeSamples: blockSamples,
              universalRx: useUniversal,
              robustoAvailable: robusto !== null && !robusto.isDisposed,
            },
          };
        }
        case 'reconfigure': {
          assertInitialized();
          const targetRate = req.hardwareSampleRate ?? activeSampleRate;
          if (!Number.isFinite(targetRate) || targetRate <= 0) {
            throw new GgwaveCodecError('hardwareSampleRate must be positive');
          }
          const rateChanged = targetRate !== activeSampleRate;

          if (!activeUseUniversal) {
            if (isRobustoProfile(req.profileId)) {
              if (robusto && !robusto.isDisposed) {
                robusto.reconfigure(req.profileId, targetRate);
              } else {
                robusto = await RobustoCodec.create({
                  profileId: req.profileId,
                  hardwareSampleRate: targetRate,
                  mode: activeCodecMode,
                });
              }
              if (codec && !codec.isDisposed) {
                codec.dispose();
              }
              codec = null;
              rxFilter = null;
            } else {
              if (codec && !codec.isDisposed) {
                codec.reconfigure(req.profileId, targetRate);
              } else {
                codec = await GgwaveCodec.create({
                  profileId: req.profileId,
                  hardwareSampleRate: targetRate,
                  ...(activeVolume !== undefined ? { volume: activeVolume } : {}),
                  ...(activeSoundMarkerThreshold !== undefined
                    ? { soundMarkerThreshold: activeSoundMarkerThreshold }
                    : {}),
                  mode: activeCodecMode,
                });
              }
              if (robusto && !robusto.isDisposed) {
                robusto.dispose();
              }
              robusto = null;
              robustoRxFilter = null;
            }
          } else if (isRobustoProfile(req.profileId)) {
            if (robusto && !robusto.isDisposed) {
              robusto.reconfigure(req.profileId, targetRate);
            } else {
              robusto = await RobustoCodec.create({
                profileId: req.profileId,
                hardwareSampleRate: targetRate,
                mode: 'tx-and-rx',
              });
            }
            if (codec && !codec.isDisposed && rateChanged) {
              codec.reconfigure(codec.currentProfileId, targetRate);
            }
          } else {
            if (codec && !codec.isDisposed) {
              codec.reconfigure(req.profileId, targetRate);
            } else {
              codec = await UniversalRadioCodec.create({
                txProfileId: req.profileId,
                hardwareSampleRate: targetRate,
                ...(activeVolume !== undefined ? { volume: activeVolume } : {}),
              });
            }
            if (robusto && !robusto.isDisposed && rateChanged) {
              robusto.reconfigure(robusto.currentProfileId, targetRate);
            }
          }

          activeTxProfileId = req.profileId;
          activeSampleRate = targetRate;

          if (rateChanged || (codec && !rxFilter) || (robusto && !robustoRxFilter)) {
            rxFilter = codec
              ? new RxBandpassFilter(targetRate, RX_BANDPASS_LOW_HZ, RX_BANDPASS_HIGH_HZ)
              : null;
            robustoRxFilter = robusto
              ? new RxBandpassFilter(
                  targetRate,
                  ROBUSTO_RX_BANDPASS_LOW_HZ,
                  ROBUSTO_RX_BANDPASS_HIGH_HZ,
                )
              : null;
          }

          const blockSamples = codec?.rxBlockSizeSamples ?? 1024;
          return {
            id: req.id,
            ok: true,
            result: {
              profileId: activeTxProfileId,
              sampleRate: activeSampleRate,
              rxBlockSizeSamples: blockSamples,
              universalRx: codec instanceof UniversalRadioCodec,
              robustoAvailable: robusto !== null && !robusto.isDisposed,
            },
          };
        }
        case 'encodeChunk': {
          assertInitialized();
          if (isRobustoProfile(activeTxProfileId)) {
            if (!robusto || robusto.isDisposed) {
              throw new GgwaveCodecError('ROBUSTO TX codec not initialized');
            }
            const encoded = robusto.encodeChunk(req.chunkBytes, {
              ...(req.tailSilenceMs !== undefined ? { tailSilenceMs: req.tailSilenceMs } : {}),
              profileId: activeTxProfileId,
            });
            return { id: req.id, ok: true, result: encoded };
          }
          if (!codec || codec.isDisposed) {
            throw new GgwaveCodecError('ggwave TX codec not initialized');
          }
          const encoded = codec.encodeChunk(req.chunkBytes, {
            ...(req.tailSilenceMs !== undefined ? { tailSilenceMs: req.tailSilenceMs } : {}),
            ...(req.volume !== undefined ? { volume: req.volume } : {}),
          });
          return { id: req.id, ok: true, result: encoded };
        }
        case 'decodeSamples': {
          assertInitialized();
          const spectrum = req.computeSpectrum
            ? computeSpectrumAnalysis(req.samples, activeSampleRate)
            : undefined;

          let ggRes: UniversalDecodeResult | null = null;
          if (codec && !codec.isDisposed) {
            const ggInput = req.bypassRxFilter
              ? req.samples
              : ensureRxFilter(activeSampleRate).process(req.samples);
            if (codec instanceof UniversalRadioCodec) {
              ggRes = codec.decodeSamplesWithMeta(ggInput);
            } else {
              ggRes = {
                frames: codec.decodeSamples(ggInput),
                decodedProfiles: [],
                rxStatus: emptyRxStatus(),
              };
            }
          }

          let rbRes: UniversalDecodeResult | null = null;
          if (robusto && !robusto.isDisposed) {
            const rbInput = req.bypassRxFilter
              ? req.samples
              : ensureRobustoRxFilter(activeSampleRate).process(req.samples);
            rbRes = robusto.decodeSamplesWithMeta(rbInput);
          }

          const merged = mergeDecodeResults(ggRes, rbRes);
          return {
            id: req.id,
            ok: true,
            result: spectrum ? { ...merged, spectrum } : merged,
          };
        }
        case 'flushRx': {
          assertInitialized();
          const silenceDur = req.durationMs ?? 300;
          const silence = generateSilence(activeSampleRate, silenceDur);

          let ggRes: UniversalDecodeResult | null = null;
          if (codec && !codec.isDisposed) {
            const ggInput = ensureRxFilter(activeSampleRate).process(silence);
            if (codec instanceof UniversalRadioCodec) {
              ggRes = codec.decodeSamplesWithMeta(ggInput);
            } else {
              ggRes = {
                frames: codec.decodeSamples(ggInput),
                decodedProfiles: [],
                rxStatus: emptyRxStatus(),
              };
            }
          }

          let rbRes: UniversalDecodeResult | null = null;
          if (robusto && !robusto.isDisposed) {
            const rbInput = ensureRobustoRxFilter(activeSampleRate).process(silence);
            const firstPass = robusto.decodeSamplesWithMeta(rbInput);
            const secondPass = robusto.flushRxSilenceWithMeta(250);
            const rbFrames = [...firstPass.frames, ...secondPass.frames];
            rbRes = {
              frames: rbFrames,
              decodedProfiles: [...firstPass.decodedProfiles, ...secondPass.decodedProfiles],
              rxStatus: {
                ...secondPass.rxStatus,
                failedWithoutDecode:
                  secondPass.rxStatus.failedWithoutDecode ||
                  (firstPass.rxStatus.failedWithoutDecode &&
                    rbFrames.length === 0 &&
                    !secondPass.rxStatus.syncing),
              },
            };
          }

          return { id: req.id, ok: true, result: mergeDecodeResults(ggRes, rbRes) };
        }
        case 'resetRx': {
          assertInitialized();
          codec?.resetRxBuffer();
          robusto?.resetRxBuffer();
          rxFilter?.reset();
          robustoRxFilter?.reset();
          return { id: req.id, ok: true, result: { reset: true } };
        }
        case 'synthesizePilot': {
          const sr = req.sampleRate ?? activeSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
          const pcm = synthesizeWakePilot(sr, req.durationMs, {
            ...(req.guardMs !== undefined ? { guardMs: req.guardMs } : {}),
          });
          return { id: req.id, ok: true, result: { pcm, sampleRate: sr } };
        }
        case 'analyzeSpectrum': {
          const sr = req.sampleRate ?? activeSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
          const analysis = computeSpectrumAnalysis(req.samples, sr, req.fftSize);
          return { id: req.id, ok: true, result: analysis };
        }
        case 'dispose': {
          disposeCodecs();
          return { id: req.id, ok: true, result: { disposed: true } };
        }
      }
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : 'Unknown DSP worker error',
      };
    }
  }

  function handleRequest(req: DspWorkerRequest): Promise<DspWorkerResponse> {
    if (req.op === 'synthesizePilot' || req.op === 'analyzeSpectrum') {
      return executeRequest(req);
    }
    return runSerialized(() => executeRequest(req));
  }

  return {
    handleRequest,
    collectTransferables,
    dispose: disposeCodecs,
  };
}

interface DspWorkerLikeScope {
  addEventListener: (type: 'message', listener: (ev: MessageEvent<DspWorkerRequest>) => void) => void;
  postMessage: (message: DspWorkerResponse, transfer?: Transferable[]) => void;
}

const maybeScope = globalThis as unknown as Partial<DspWorkerLikeScope> & { window?: unknown };
if (
  typeof maybeScope.window === 'undefined' &&
  typeof maybeScope.postMessage === 'function' &&
  typeof maybeScope.addEventListener === 'function'
) {
  const session = createDspWorkerSession();
  maybeScope.addEventListener('message', (event: MessageEvent<DspWorkerRequest>) => {
    if (!event.data || typeof event.data !== 'object' || typeof event.data.id !== 'string') {
      return;
    }
    void session.handleRequest(event.data).then((response) => {
      const transfers = response.ok ? session.collectTransferables(response.result) : [];
      maybeScope.postMessage?.(response, transfers);
    });
  });
}
