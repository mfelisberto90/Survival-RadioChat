import ggwaveFactory, {
  type GgwaveEnumValue,
  type GgwaveInstanceModule,
} from 'ggwave';
import { MAX_GGWAVE_FRAME, RadioProfileId } from '../protocol/constants.js';
import {
  DEFAULT_PILOT_GUARD_MS,
  DEFAULT_PILOT_MS,
  DEFAULT_TAIL_SILENCE_MS,
  GGWAVE_SAMPLES_PER_FRAME,
  PROFILE_ENCODING_SPECS,
  estimateFrameDuration,
  type FrameDurationEstimate,
} from './tx-time-estimator.js';

export const GGWAVE_MAX_INSTANCES = 4;
export const DEFAULT_HARDWARE_SAMPLE_RATE = 48_000;
export const WAKE_PILOT_FREQUENCY_HZ = 1_000; // Emphasized bin inside 800-2,600 Hz Schroeder wake burst
export const WAKE_BURST_LOW_HZ = 800;
export const WAKE_BURST_HIGH_HZ = 2_600;
export const WAKE_BURST_STEP_HZ = 100;
export const DEFAULT_WAKE_PILOT_AMPLITUDE = 0.35;
export const DEFAULT_WAKE_PILOT_RMS = 0.175; // Matches ggwave TX RMS at volume 45..50
export const DEFAULT_WAKE_PILOT_FADE_MS = 10;
export const DEFAULT_TX_VOLUME = 48; // Scaled cleanly with AUDIO_GAIN_VALUES (0.85 / 0.22 / 0.04) without clipping
export const DEFAULT_SOUND_MARKER_THRESHOLD = 9;
export const DECORRELATION_DITHER_DBFS = -75;
export const DECORRELATION_DITHER_AMPLITUDE = 10 ** (DECORRELATION_DITHER_DBFS / 20); // ~1.778e-4 (-75 dBFS)
export const MAX_GGWAVE_PROTOCOL_ID = 21;
export const RX_SYNC_ANNOUNCE_SECONDS = 0.5;

export function getDefaultSoundMarkerThreshold(profileId: RadioProfileId): number {
  switch (profileId) {
    case RadioProfileId.DT_NORMAL:
    case RadioProfileId.DT_FAST:
    case RadioProfileId.DT_FASTEST:
    case RadioProfileId.TURBO_OFDM:
    case RadioProfileId.TURBO_K1:
      return 4.5;
    case RadioProfileId.AUDIBLE_NORMAL_BANDPASS:
    case RadioProfileId.AUDIBLE_FAST_BANDPASS:
      return 9.0;
  }
}

const SINC_ZERO_CROSSINGS = 16;
const MAX_SINC_HALF_WIDTH = 256;
const MAX_POLYPHASE_PHASES = 4096;
const FALLBACK_POLYPHASE_PHASES = 2048;
const RX_SYNC_SILENCE_WATCHDOG_SECONDS = 1.25;
const RX_SYNC_MAX_CAPTURE_SECONDS = 40;
const RX_SILENCE_WATCHDOG_RMS_THRESHOLD = 0.0004; // ~-68 dBFS (4x above -75 dBFS dither RMS)

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function computeBlackmanHarrisSincTaps(
  frac: number,
  halfWidth: number,
  cutoff: number,
  out: Float32Array,
  offset: number,
): void {
  const tapsPerPhase = halfWidth * 2;
  const twoHalfWidth = 2 * halfWidth;
  let weightSum = 0;

  for (let j = 0; j < tapsPerPhase; j++) {
    const k = j - (halfWidth - 1);
    const delta = frac - k;
    const sinc =
      Math.abs(delta) < 1e-12
        ? cutoff
        : Math.sin(Math.PI * cutoff * delta) / (Math.PI * delta);
    const u = (delta + halfWidth) / twoHalfWidth;
    const twoPiU = 2 * Math.PI * u;
    const win =
      0.35875 -
      0.48829 * Math.cos(twoPiU) +
      0.14128 * Math.cos(2 * twoPiU) -
      0.01168 * Math.cos(3 * twoPiU);
    const w = sinc * win;
    out[offset + j] = w;
    weightSum += w;
  }

  if (weightSum !== 0) {
    const invSum = 1 / weightSum;
    for (let j = 0; j < tapsPerPhase; j++) {
      out[offset + j] = out[offset + j]! * invSum;
    }
  }
}

interface SincKernelPlan {
  readonly inRate: number;
  readonly outRate: number;
  readonly cutoff: number;
  readonly halfWidth: number;
  readonly tapsPerPhase: number;
  readonly stepNum: number;
  readonly stepDen: number;
  readonly useRational: boolean;
  readonly exactPhaseTable: boolean;
  readonly numBankPhases: number;
  readonly polyphaseBank: Float32Array;
}

function createSincKernelPlan(inRate: number, outRate: number): SincKernelPlan {
  if (!Number.isFinite(inRate) || inRate <= 0 || !Number.isFinite(outRate) || outRate <= 0) {
    throw new RangeError('Resampler sample rates must be finite and positive');
  }
  const ratio = outRate / inRate;
  const cutoff = Math.min(0.9, 0.9 * ratio);
  const halfWidth = Math.min(MAX_SINC_HALF_WIDTH, Math.ceil(SINC_ZERO_CROSSINGS / cutoff));
  const tapsPerPhase = halfWidth * 2;

  const isExactInt = Number.isInteger(inRate) && Number.isInteger(outRate);
  let stepNum = inRate;
  let stepDen = outRate;
  if (isExactInt) {
    const g = gcdInt(inRate, outRate);
    stepNum = inRate / g;
    stepDen = outRate / g;
  }

  const exactPhaseTable = isExactInt && stepDen <= MAX_POLYPHASE_PHASES;
  const numBankPhases = exactPhaseTable ? stepDen : FALLBACK_POLYPHASE_PHASES;
  const polyphaseBank = new Float32Array(numBankPhases * tapsPerPhase);
  for (let p = 0; p < numBankPhases; p++) {
    computeBlackmanHarrisSincTaps(p / numBankPhases, halfWidth, cutoff, polyphaseBank, p * tapsPerPhase);
  }

  return {
    inRate,
    outRate,
    cutoff,
    halfWidth,
    tapsPerPhase,
    stepNum,
    stepDen,
    useRational: isExactInt,
    exactPhaseTable,
    numBankPhases,
    polyphaseBank,
  };
}

/**
 * Deterministic zero-phase windowed-sinc resampler for batch TX waveforms.
 * Produces exact ceil((input.length * outRate) / inRate) samples.
 */
export function resamplePcmWindowedSinc(
  input: Float32Array,
  inRate: number,
  outRate: number,
  plan?: SincKernelPlan,
): Float32Array {
  if (inRate === outRate || input.length === 0) {
    return input.slice();
  }
  const activePlan = plan ?? createSincKernelPlan(inRate, outRate);
  const outLen = Math.ceil((input.length * outRate) / inRate);
  const out = new Float32Array(outLen);
  const {
    halfWidth,
    tapsPerPhase,
    stepNum,
    stepDen,
    useRational,
    exactPhaseTable,
    numBankPhases,
    polyphaseBank,
  } = activePlan;
  const inLen = input.length;

  let posInt = 0;
  let posRem = 0;
  let posFloat = 0;

  for (let n = 0; n < outLen; n++) {
    let center: number;
    let phaseIdx: number;

    if (useRational) {
      center = posInt;
      phaseIdx = exactPhaseTable
        ? posRem
        : Math.min(numBankPhases - 1, Math.floor((posRem * numBankPhases) / stepDen));
    } else {
      center = Math.floor(posFloat);
      phaseIdx = Math.min(numBankPhases - 1, Math.floor((posFloat - center) * numBankPhases));
    }

    const tapOffset = phaseIdx * tapsPerPhase;
    const base = center - (halfWidth - 1);
    let acc = 0;
    if (base >= 0 && base + tapsPerPhase <= inLen) {
      for (let j = 0; j < tapsPerPhase; j++) {
        acc += input[base + j]! * polyphaseBank[tapOffset + j]!;
      }
    } else {
      for (let j = 0; j < tapsPerPhase; j++) {
        const idx = base + j;
        if (idx >= 0 && idx < inLen) {
          acc += input[idx]! * polyphaseBank[tapOffset + j]!;
        }
      }
    }
    out[n] = acc;

    if (useRational) {
      const nextRem = posRem + stepNum;
      posInt += Math.floor(nextRem / stepDen);
      posRem = nextRem % stepDen;
    } else {
      posFloat = ((n + 1) * inRate) / outRate;
    }
  }

  return out;
}

/**
 * Stateful streaming windowed-sinc resampler preserving exact rational phase and
 * FIR history continuity across arbitrary RX audio block boundaries.
 */
export class StreamingSincResampler {
  readonly plan: SincKernelPlan;
  private history: Float32Array;
  private histLen: number;
  private posInt: number;
  private posRem: number;
  private outSampleCount: number;
  private trimmedSamples: number;

  constructor(inRate: number, outRate: number) {
    this.plan = createSincKernelPlan(inRate, outRate);
    this.history = new Float32Array(Math.max(4096, this.plan.halfWidth * 8));
    this.histLen = this.plan.halfWidth;
    this.posInt = this.plan.halfWidth;
    this.posRem = 0;
    this.outSampleCount = 0;
    this.trimmedSamples = 0;
  }

  reset(): void {
    this.history.fill(0, 0, this.plan.halfWidth);
    this.histLen = this.plan.halfWidth;
    this.posInt = this.plan.halfWidth;
    this.posRem = 0;
    this.outSampleCount = 0;
    this.trimmedSamples = 0;
  }

  processInto(
    input: Float32Array,
    outBuf: Float32Array<ArrayBuffer>,
    outLen: number,
  ): { buf: Float32Array<ArrayBuffer>; len: number } {
    const neededHist = this.histLen + input.length;
    if (neededHist > this.history.length) {
      const nextCap = Math.max(neededHist, this.history.length * 2);
      const grown = new Float32Array(nextCap);
      grown.set(this.history.subarray(0, this.histLen), 0);
      this.history = grown;
    }
    this.history.set(input, this.histLen);
    this.histLen += input.length;

    const {
      inRate,
      outRate,
      halfWidth,
      tapsPerPhase,
      stepNum,
      stepDen,
      useRational,
      exactPhaseTable,
      numBankPhases,
      polyphaseBank,
    } = this.plan;

    let buf: Float32Array<ArrayBuffer> = outBuf;
    let len = outLen;

    const ensureOutCap = (required: number) => {
      if (required > buf.length) {
        const grown = new Float32Array(Math.max(required, buf.length * 2));
        grown.set(buf.subarray(0, len), 0);
        buf = grown;
      }
    };

    if (useRational) {
      while (this.posInt + halfWidth < this.histLen) {
        const base = this.posInt - (halfWidth - 1);
        const phaseIdx = exactPhaseTable
          ? this.posRem
          : Math.min(numBankPhases - 1, Math.floor((this.posRem * numBankPhases) / stepDen));
        const tapOffset = phaseIdx * tapsPerPhase;

        let acc = 0;
        for (let j = 0; j < tapsPerPhase; j++) {
          acc += this.history[base + j]! * polyphaseBank[tapOffset + j]!;
        }
        ensureOutCap(len + 1);
        buf[len++] = acc;

        const nextRem = this.posRem + stepNum;
        this.posInt += Math.floor(nextRem / stepDen);
        this.posRem = nextRem % stepDen;
      }

      const keepFrom = Math.max(0, this.posInt - (halfWidth - 1));
      if (keepFrom > 0) {
        const remaining = this.histLen - keepFrom;
        this.history.copyWithin(0, keepFrom, this.histLen);
        this.histLen = remaining;
        this.posInt -= keepFrom;
      }
    } else {
      while (true) {
        const globalPos = (this.outSampleCount * inRate) / outRate;
        const globalCenter = Math.floor(globalPos);
        const centerInHist = globalCenter - this.trimmedSamples + halfWidth;
        if (centerInHist + halfWidth >= this.histLen) {
          break;
        }
        const phaseIdx = Math.min(
          numBankPhases - 1,
          Math.floor((globalPos - globalCenter) * numBankPhases),
        );
        const tapOffset = phaseIdx * tapsPerPhase;
        const base = centerInHist - (halfWidth - 1);
        let acc = 0;
        for (let j = 0; j < tapsPerPhase; j++) {
          acc += this.history[base + j]! * polyphaseBank[tapOffset + j]!;
        }
        ensureOutCap(len + 1);
        buf[len++] = acc;
        this.outSampleCount++;
      }

      const nextGlobalCenter = Math.floor((this.outSampleCount * inRate) / outRate);
      const nextCenterInHist = nextGlobalCenter - this.trimmedSamples + halfWidth;
      const keepFrom = Math.max(0, nextCenterInHist - (halfWidth - 1));
      if (keepFrom > 0) {
        const remaining = this.histLen - keepFrom;
        this.history.copyWithin(0, keepFrom, this.histLen);
        this.histLen = remaining;
        this.trimmedSamples += keepFrom;
      }
    }

    return { buf, len };
  }
}

export class GgwaveCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GgwaveCodecError';
  }
}

let ggwaveModulePromise: Promise<GgwaveInstanceModule> | null = null;
let activeInstanceCount = 0;

type GgwavePrintErrListener = (message: string) => void;
const printErrListeners = new Set<GgwavePrintErrListener>();

export function registerGgwavePrintErrListener(listener: GgwavePrintErrListener): () => void {
  printErrListeners.add(listener);
  return () => {
    printErrListeners.delete(listener);
  };
}

export async function getGgwaveModule(): Promise<GgwaveInstanceModule> {
  if (!ggwaveModulePromise) {
    ggwaveModulePromise = ggwaveFactory({
      print: () => {},
      printErr: (message: string) => {
        for (const listener of printErrListeners) {
          listener(message);
        }
      },
    });
  }
  return ggwaveModulePromise;
}

export function getActiveGgwaveInstanceCount(): number {
  return activeInstanceCount;
}

function getProtocolEnum(mod: GgwaveInstanceModule, profileId: RadioProfileId): GgwaveEnumValue {
  switch (profileId) {
    case RadioProfileId.DT_NORMAL:
      return mod.ProtocolId.GGWAVE_PROTOCOL_DT_NORMAL;
    case RadioProfileId.DT_FAST:
      return mod.ProtocolId.GGWAVE_PROTOCOL_DT_FAST;
    case RadioProfileId.DT_FASTEST:
      return mod.ProtocolId.GGWAVE_PROTOCOL_DT_FASTEST;
    case RadioProfileId.AUDIBLE_NORMAL_BANDPASS:
      return mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_NORMAL;
    case RadioProfileId.AUDIBLE_FAST_BANDPASS:
      return mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST;
    case RadioProfileId.TURBO_OFDM:
    case RadioProfileId.TURBO_K1:
      throw new GgwaveCodecError(`${profileId} uses ROBUSTO COFDM, not ggwave`);
  }
}

function mapProtocolNumericIdToProfile(id: number): RadioProfileId | null {
  switch (id) {
    case 0:
      return RadioProfileId.AUDIBLE_NORMAL_BANDPASS;
    case 1:
      return RadioProfileId.AUDIBLE_FAST_BANDPASS;
    case 6:
      return RadioProfileId.DT_NORMAL;
    case 7:
      return RadioProfileId.DT_FAST;
    case 8:
      return RadioProfileId.DT_FASTEST;
    default:
      return null;
  }
}

/**
 * Explicitly configures/disables all protocol IDs 0..21 before ggwave_init() snapshots
 * the global RX protocol table, handling omitted entries (9..11) in ggwave@0.4.0 safely.
 */
export function configureRxProtocols(
  mod: GgwaveInstanceModule,
  enabledProtocolIds: readonly number[],
): void {
  const enabledSet = new Set<number>(enabledProtocolIds);
  const valuesMap = mod.ProtocolId.values as Readonly<Record<string, GgwaveEnumValue | undefined>>;

  for (let id = 0; id <= MAX_GGWAVE_PROTOCOL_ID; id++) {
    const entry = valuesMap[String(id)] ?? ({ value: id } as unknown as GgwaveEnumValue);
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.value !== 'number' ||
      !Number.isInteger(entry.value)
    ) {
      continue;
    }
    try {
      mod.rxToggleProtocol(entry, enabledSet.has(id) ? 1 : 0);
    } catch {
      // Ignore omitted/unsupported protocol IDs in this ggwave build
    }
  }
}

/**
 * Disables every ggwave RX protocol except the active narrowband profile to eliminate
 * false positives and reduce CPU load in the DSP worker.
 */
export function isolateRxProtocol(mod: GgwaveInstanceModule, profileId: RadioProfileId): void {
  const target = getProtocolEnum(mod, profileId);
  configureRxProtocols(mod, [target.value]);
}

export function computePaprDb(pcm: Float32Array): number {
  if (pcm.length === 0) return 0;
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i]!;
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / pcm.length);
  if (rms <= 1e-12 || peak <= 1e-12) return 0;
  return 20 * Math.log10(peak / rms);
}

export function applyDecorrelationDither(
  samples: Float32Array,
  seedState: { value: number },
  amplitude: number = DECORRELATION_DITHER_AMPLITUDE,
  target?: Float32Array,
): Float32Array {
  const out = target && target.length >= samples.length ? target : new Float32Array(samples.length);
  let seed = seedState.value >>> 0;
  const twoAmp = amplitude * 2;
  for (let i = 0; i < samples.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const dither = (seed / 4294967296 - 0.5) * twoAmp;
    out[i] = samples[i]! + dither;
  }
  seedState.value = seed;
  return out;
}

export interface WakePilotOptions {
  readonly frequencyHz?: number;
  readonly amplitude?: number;
  readonly targetRms?: number;
  readonly fadeMs?: number;
  readonly guardMs?: number;
  readonly pureTone?: boolean;
}

/**
 * Synthesizes a PAPR-controlled (<= 6.5 dB) 800-2,600 Hz Schroeder-phase multi-tone
 * VOX/SAVE wake burst whose RMS matches ggwave TX (volume = 45..50), with raised-cosine
 * fade-in/out to prevent broadband squelch clicks and a clean silence guard (35 ms default).
 */
export function synthesizeWakePilot(
  sampleRate: number,
  durationMs: number = DEFAULT_PILOT_MS,
  options: WakePilotOptions = {},
): Float32Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError('sampleRate must be positive');
  }
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError('durationMs cannot be negative');
  }

  const frequencyHz = options.frequencyHz ?? WAKE_PILOT_FREQUENCY_HZ;
  const fadeMs = options.fadeMs ?? DEFAULT_WAKE_PILOT_FADE_MS;
  const guardMs = options.guardMs ?? DEFAULT_PILOT_GUARD_MS;

  const toneSamples = Math.round((durationMs / 1000) * sampleRate);
  const guardSamples = Math.round((guardMs / 1000) * sampleRate);
  const out = new Float32Array(toneSamples + guardSamples);

  if (toneSamples === 0) {
    return out;
  }

  const fadeSamples = Math.min(Math.floor(toneSamples / 2), Math.round((fadeMs / 1000) * sampleRate));

  if (options.pureTone || options.frequencyHz !== undefined) {
    const amplitude = options.amplitude ?? DEFAULT_WAKE_PILOT_AMPLITUDE;
    const twoPiF = 2 * Math.PI * frequencyHz;
    for (let i = 0; i < toneSamples; i++) {
      let env = 1;
      if (fadeSamples > 0) {
        if (i < fadeSamples) {
          env = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
        } else if (i >= toneSamples - fadeSamples) {
          const tailIdx = toneSamples - 1 - i;
          env = 0.5 * (1 - Math.cos((Math.PI * tailIdx) / fadeSamples));
        }
      }
      out[i] = amplitude * env * Math.sin((twoPiF * i) / sampleRate);
    }
    return out;
  }

  const freqs: number[] = [];
  for (let f = WAKE_BURST_LOW_HZ; f <= WAKE_BURST_HIGH_HZ; f += WAKE_BURST_STEP_HZ) {
    freqs.push(f);
  }
  const toneCount = freqs.length;
  const maxFreq = Math.max(WAKE_BURST_LOW_HZ, sampleRate * 0.45);

  let sumSq = 0;
  for (let i = 0; i < toneSamples; i++) {
    let acc = 0;
    for (let k = 0; k < toneCount; k++) {
      const f = freqs[k]!;
      if (f > maxFreq) continue;
      const weight = f === WAKE_PILOT_FREQUENCY_HZ ? 1.45 : 0.85;
      const phase = (Math.PI * k * (k - 1)) / toneCount;
      acc += weight * Math.sin((2 * Math.PI * f * i) / sampleRate + phase);
    }
    out[i] = acc;
    sumSq += acc * acc;
  }

  const targetRms =
    options.targetRms ??
    (options.amplitude !== undefined ? options.amplitude / Math.SQRT2 : DEFAULT_WAKE_PILOT_RMS);
  const rawRms = Math.sqrt(sumSq / toneSamples);
  const scale = rawRms > 1e-12 ? targetRms / rawRms : 0;

  for (let i = 0; i < toneSamples; i++) {
    let env = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
      } else if (i >= toneSamples - fadeSamples) {
        const tailIdx = toneSamples - 1 - i;
        env = 0.5 * (1 - Math.cos((Math.PI * tailIdx) / fadeSamples));
      }
    }
    out[i] = out[i]! * scale * env;
  }

  // Remaining guardSamples are already 0.0f
  return out;
}

export function generateSilence(sampleRate: number, durationMs: number): Float32Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError('sampleRate must be positive');
  }
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError('durationMs cannot be negative');
  }
  const count = Math.round((durationMs / 1000) * sampleRate);
  return new Float32Array(count);
}

export interface GgwaveCodecOptions {
  readonly profileId: RadioProfileId;
  readonly hardwareSampleRate?: number;
  readonly volume?: number;
  readonly soundMarkerThreshold?: number;
  readonly mode?: 'tx-and-rx' | 'tx-only' | 'rx-only';
}

export interface EncodedChunkWaveform {
  readonly pcm: Float32Array;
  readonly frameSamples: number;
  readonly tailSamples: number;
  readonly estimate: FrameDurationEstimate;
}

/**
 * Isolated ggwave TX/RX codec instance wrapper.
 * - Uses separate TX and RX ggwave instances so TX encode never wipes RX capture state.
 * - Strictly passes Uint8Array byte views (never UTF-8 JS strings) into WASM.
 * - Immediately copies all Emscripten HEAP8 views into independent JS TypedArrays.
 * - Accumulates RX audio into exact internal-frame-aligned blocks (e.g. 2,400 samples @ 48 kHz
 *   for 20,480 Hz bandpass profiles) so zero samples are lost across resampled boundaries.
 */
export class GgwaveCodec {
  private readonly mod: GgwaveInstanceModule;
  private profileId: RadioProfileId;
  private hardwareSampleRate: number;
  private volume: number;
  private readonly explicitSoundMarkerThreshold: number | undefined;
  private soundMarkerThreshold: number;
  private readonly mode: 'tx-and-rx' | 'tx-only' | 'rx-only';

  private txInstance: number | null = null;
  private rxInstance: number | null = null;
  private disposed = false;

  private rxBlockSamples = GGWAVE_SAMPLES_PER_FRAME;
  private rxDecodeBlockSamples = GGWAVE_SAMPLES_PER_FRAME;
  private rxAccumBuffer = new Float32Array(4096);
  private rxAccumLen = 0;
  private ditherSeed = { value: 0x6d2b79f5 };
  private txResamplerPlan: SincKernelPlan | null = null;
  private rxResampler: StreamingSincResampler | null = null;

  private constructor(mod: GgwaveInstanceModule, options: GgwaveCodecOptions) {
    this.mod = mod;
    this.profileId = options.profileId;
    this.hardwareSampleRate = options.hardwareSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
    this.volume = options.volume ?? DEFAULT_TX_VOLUME;
    this.explicitSoundMarkerThreshold = options.soundMarkerThreshold;
    this.soundMarkerThreshold =
      options.soundMarkerThreshold ?? getDefaultSoundMarkerThreshold(options.profileId);
    this.mode = options.mode ?? 'tx-and-rx';

    this.initInstances();
  }

  static async create(options: GgwaveCodecOptions): Promise<GgwaveCodec> {
    const mod = await getGgwaveModule();
    return new GgwaveCodec(mod, options);
  }

  get currentProfileId(): RadioProfileId {
    return this.profileId;
  }

  get sampleRate(): number {
    return this.hardwareSampleRate;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get rxBlockSizeSamples(): number {
    return this.rxBlockSamples;
  }

  get activeSoundMarkerThreshold(): number {
    return this.soundMarkerThreshold;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new GgwaveCodecError('GgwaveCodec has been disposed');
    }
  }

  private initInstances(): void {
    const spec = PROFILE_ENCODING_SPECS[this.profileId];
    if (!spec) {
      throw new GgwaveCodecError(`Unsupported RadioProfileId: ${String(this.profileId)}`);
    }
    // Validate ggwave protocol upfront before allocating any WASM instances
    getProtocolEnum(this.mod, this.profileId);
    if (!Number.isFinite(this.hardwareSampleRate) || this.hardwareSampleRate <= 0) {
      throw new GgwaveCodecError('hardwareSampleRate must be positive');
    }

    const neededSlots = this.mode === 'tx-and-rx' ? 2 : 1;
    if (activeInstanceCount + neededSlots > GGWAVE_MAX_INSTANCES) {
      throw new GgwaveCodecError(
        `GGWAVE_MAX_INSTANCES (${GGWAVE_MAX_INSTANCES}) exceeded: active=${activeInstanceCount}, requested=${neededSlots}`,
      );
    }

    // Always resample in TypeScript whenever hardwareSampleRate !== spec.internalSampleRate so
    // ggwave.wasm initializes natively at 20,480 or 48,000 Hz (avoids WASM OOB/NaN at 88.2/96/192 kHz).
    const usesTsResampler = this.hardwareSampleRate !== spec.internalSampleRate;
    const ggwaveExternalRate = usesTsResampler ? spec.internalSampleRate : this.hardwareSampleRate;

    const makeParams = (operatingMode: number) => {
      const p = this.mod.getDefaultParameters();
      p.payloadLength = -1; // variable length up to 140 bytes
      p.sampleRate = spec.internalSampleRate;
      p.sampleRateInp = ggwaveExternalRate;
      p.sampleRateOut = ggwaveExternalRate;
      p.samplesPerFrame = GGWAVE_SAMPLES_PER_FRAME;
      p.soundMarkerThreshold = this.soundMarkerThreshold;
      p.sampleFormatInp = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
      p.sampleFormatOut = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
      p.operatingMode = operatingMode;
      return p;
    };

    try {
      if (this.mode === 'tx-and-rx' || this.mode === 'tx-only') {
        const txId = this.mod.init(
          makeParams(this.mod.GGWAVE_OPERATING_MODE_TX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS),
        );
        if (txId < 0) {
          throw new GgwaveCodecError('Failed to allocate ggwave TX instance');
        }
        this.txInstance = txId;
        activeInstanceCount++;
      }

      if (this.mode === 'tx-and-rx' || this.mode === 'rx-only') {
        // Must isolate RX protocol BEFORE mod.init() because ggwave_init() snapshots the global RX protocol table
        isolateRxProtocol(this.mod, this.profileId);
        const rxId = this.mod.init(
          makeParams(this.mod.GGWAVE_OPERATING_MODE_RX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS),
        );
        if (rxId < 0) {
          throw new GgwaveCodecError('Failed to allocate ggwave RX instance');
        }
        this.rxInstance = rxId;
        activeInstanceCount++;
      }

      this.rxBlockSamples = Math.max(
        1,
        Math.round((GGWAVE_SAMPLES_PER_FRAME * this.hardwareSampleRate) / spec.internalSampleRate),
      );
      this.rxDecodeBlockSamples = usesTsResampler ? GGWAVE_SAMPLES_PER_FRAME : this.rxBlockSamples;
      this.txResamplerPlan =
        usesTsResampler && (this.mode === 'tx-and-rx' || this.mode === 'tx-only')
          ? createSincKernelPlan(spec.internalSampleRate, this.hardwareSampleRate)
          : null;
      this.rxResampler =
        usesTsResampler && (this.mode === 'tx-and-rx' || this.mode === 'rx-only')
          ? new StreamingSincResampler(this.hardwareSampleRate, spec.internalSampleRate)
          : null;
      this.rxAccumLen = 0;
    } catch (err) {
      this.freeInstances();
      this.txResamplerPlan = null;
      this.rxResampler = null;
      throw err;
    }
  }

  private freeInstances(): void {
    if (this.txInstance !== null) {
      this.mod.free(this.txInstance);
      this.txInstance = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    if (this.rxInstance !== null) {
      this.mod.free(this.rxInstance);
      this.rxInstance = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
  }

  /**
   * Reconfigures profile or sample rate cleanly without exceeding GGWAVE_MAX_INSTANCES = 4.
   */
  reconfigure(profileId: RadioProfileId, hardwareSampleRate = this.hardwareSampleRate): void {
    this.assertNotDisposed();
    if (!PROFILE_ENCODING_SPECS[profileId]) {
      throw new GgwaveCodecError(`Unsupported RadioProfileId: ${String(profileId)}`);
    }
    getProtocolEnum(this.mod, profileId);
    if (!Number.isFinite(hardwareSampleRate) || hardwareSampleRate <= 0) {
      throw new GgwaveCodecError('hardwareSampleRate must be positive');
    }
    this.freeInstances();
    this.profileId = profileId;
    this.hardwareSampleRate = hardwareSampleRate;
    this.soundMarkerThreshold =
      this.explicitSoundMarkerThreshold ?? getDefaultSoundMarkerThreshold(profileId);
    this.initInstances();
  }

  /**
   * Encodes raw binary frame bytes (1..140 bytes) into independent Float32Array PCM,
   * optionally appending post-frame tail silence (default 100 ms).
   */
  encodeChunk(
    chunkBytes: Uint8Array,
    options: { readonly tailSilenceMs?: number; readonly volume?: number } = {},
  ): EncodedChunkWaveform {
    this.assertNotDisposed();
    if (this.txInstance === null) {
      throw new GgwaveCodecError('TX instance not initialized in rx-only mode');
    }
    if (chunkBytes.length < 1 || chunkBytes.length > MAX_GGWAVE_FRAME) {
      throw new GgwaveCodecError(
        `Chunk length (${chunkBytes.length}) must be within 1..${MAX_GGWAVE_FRAME} bytes`,
      );
    }

    const protocolEnum = getProtocolEnum(this.mod, this.profileId);
    const vol = options.volume ?? this.volume;
    const rawHeapView = this.mod.encode(this.txInstance, chunkBytes, protocolEnum, vol);
    if (!rawHeapView || rawHeapView.byteLength === 0 || rawHeapView.byteLength % 4 !== 0) {
      throw new GgwaveCodecError('ggwave.encode returned invalid or empty PCM buffer');
    }

    // Immediately copy out of Emscripten HEAP8 static buffer into an isolated ArrayBuffer
    const byteCopy = new Uint8Array(rawHeapView.byteLength);
    byteCopy.set(
      new Uint8Array(rawHeapView.buffer, rawHeapView.byteOffset, rawHeapView.byteLength),
    );
    const nativePcm = new Float32Array(byteCopy.buffer);
    const framePcm = this.txResamplerPlan
      ? resamplePcmWindowedSinc(
          nativePcm,
          this.txResamplerPlan.inRate,
          this.txResamplerPlan.outRate,
          this.txResamplerPlan,
        )
      : nativePcm;

    const tailMs = options.tailSilenceMs ?? DEFAULT_TAIL_SILENCE_MS;
    const tailSamples = Math.round((tailMs / 1000) * this.hardwareSampleRate);
    let pcm: Float32Array;
    if (tailSamples > 0) {
      pcm = new Float32Array(framePcm.length + tailSamples);
      pcm.set(framePcm, 0);
    } else {
      pcm = framePcm;
    }

    return {
      pcm,
      frameSamples: framePcm.length,
      tailSamples,
      estimate: estimateFrameDuration(chunkBytes.length, this.profileId),
    };
  }

  /**
   * Feeds Float32Array audio samples into the RX decoder using Uint8Array byte views
   * aligned to exact internal frame blocks, returning all freshly decoded binary frames.
   */
  decodeSamples(samples: Float32Array): Uint8Array[] {
    this.assertNotDisposed();
    if (this.rxInstance === null) {
      throw new GgwaveCodecError('RX instance not initialized in tx-only mode');
    }
    if (samples.length === 0) {
      return [];
    }

    const prevLen = this.rxAccumLen;
    if (this.rxResampler) {
      const resampled = this.rxResampler.processInto(
        samples,
        this.rxAccumBuffer,
        prevLen,
      );
      this.rxAccumBuffer = resampled.buf;
      this.rxAccumLen = resampled.len;
    } else {
      const needed = prevLen + samples.length;
      if (needed > this.rxAccumBuffer.length) {
        const nextCap = Math.max(needed, this.rxAccumBuffer.length * 2);
        const grown = new Float32Array(nextCap);
        grown.set(this.rxAccumBuffer.subarray(0, prevLen), 0);
        this.rxAccumBuffer = grown;
      }
      this.rxAccumBuffer.set(samples, prevLen);
      this.rxAccumLen = needed;
    }

    // Apply -75 dBFS decorrelation dither for 48 kHz DT_* profiles so noiseless zero-lead PCM decodes reliably
    if (
      PROFILE_ENCODING_SPECS[this.profileId].internalSampleRate === 48_000 &&
      this.rxAccumLen > prevLen
    ) {
      const freshSlice = this.rxAccumBuffer.subarray(prevLen, this.rxAccumLen);
      applyDecorrelationDither(
        freshSlice,
        this.ditherSeed,
        DECORRELATION_DITHER_AMPLITUDE,
        freshSlice,
      );
    }

    const decodedFrames: Uint8Array[] = [];
    let offset = 0;

    while (this.rxAccumLen - offset >= this.rxDecodeBlockSamples) {
      const block = this.rxAccumBuffer.subarray(offset, offset + this.rxDecodeBlockSamples);
      const sampleBytes = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
      const heapView = this.mod.decode(this.rxInstance, sampleBytes);
      if (heapView && heapView.length > 0) {
        const frame = new Uint8Array(heapView.length);
        frame.set(new Uint8Array(heapView.buffer, heapView.byteOffset, heapView.byteLength));
        decodedFrames.push(frame);
      }
      offset += this.rxDecodeBlockSamples;
    }

    if (offset > 0) {
      const remaining = this.rxAccumLen - offset;
      if (remaining > 0) {
        this.rxAccumBuffer.copyWithin(0, offset, this.rxAccumLen);
      }
      this.rxAccumLen = remaining;
    }

    return decodedFrames;
  }

  /**
   * Pushes trailing zero-samples through the RX pipeline to flush any pending end-of-frame marker.
   */
  flushRxSilence(durationMs = 300): Uint8Array[] {
    return this.decodeSamples(generateSilence(this.hardwareSampleRate, durationMs));
  }

  resetRxBuffer(): void {
    this.rxAccumLen = 0;
    this.rxResampler?.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.freeInstances();
    this.txResamplerPlan = null;
    this.rxResampler = null;
    this.rxAccumLen = 0;
    this.disposed = true;
  }
}

export type UniversalRxSlotKey = 'audible' | 'dt-fast' | 'dt-fastest';

export interface UniversalRxStatus {
  readonly syncing: boolean;
  readonly statusMessage: string | null;
  readonly activeSlots: readonly UniversalRxSlotKey[];
  readonly suppressedFalseAlarms: number;
  readonly failedWithoutDecode: boolean;
}

export interface UniversalDecodeResult {
  readonly frames: Uint8Array[];
  readonly decodedProfiles: readonly RadioProfileId[];
  readonly rxStatus: UniversalRxStatus;
}

export interface UniversalRadioCodecOptions {
  readonly txProfileId?: RadioProfileId;
  readonly hardwareSampleRate?: number;
  readonly volume?: number;
}

interface SlotCaptureState {
  capturing: boolean;
  startSample: number;
  silentBlocks: number;
  lastDecodedProfile: RadioProfileId | null;
}

function computeBlockRms(block: Float32Array): number {
  if (block.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < block.length; i++) {
    const s = block[i]!;
    if (Number.isFinite(s)) {
      sumSq += s * s;
    }
  }
  return Math.sqrt(sumSq / block.length);
}

/**
 * 4-Slot Universal Simultaneous RX + Dynamic TX ggwave Codec (GGWAVE_MAX_INSTANCES = 4):
 * - Slot 0: 20,480 Hz running BOTH AUDIBLE_NORMAL_BANDPASS and AUDIBLE_FAST_BANDPASS (threshold 9.0, USE_DSS)
 * - Slot 1: 48,000 Hz running BOTH DT_NORMAL and DT_FAST (threshold 4.5, USE_DSS) via shared StreamingSincResampler + -75 dBFS dither
 * - Slot 2: 48,000 Hz running DT_FASTEST (threshold 4.5, USE_DSS) via shared StreamingSincResampler + -75 dBFS dither
 * - Slot 3: Dynamic TX encoder instance (reconfigurable without interrupting RX Slots 0..2)
 */
export class UniversalRadioCodec {
  private readonly mod: GgwaveInstanceModule;
  private txProfileId: RadioProfileId;
  private hardwareSampleRate: number;
  private volume: number;

  private slot0AudibleRx: number | null = null;
  private slot1DtFastRx: number | null = null;
  private slot2DtFastestRx: number | null = null;
  private slot3Tx: number | null = null;

  private rxResampler20: StreamingSincResampler | null = null;
  private rxAccum20 = new Float32Array(4096);
  private rxAccum20Len = 0;

  private rxResampler48: StreamingSincResampler | null = null;
  private rxAccum48 = new Float32Array(4096);
  private rxAccum48Len = 0;
  private ditherSeed = { value: 0x6d2b79f5 };

  private txResamplerPlan: SincKernelPlan | null = null;
  private disposed = false;

  private readonly unregisterPrintErr: () => void;
  private activeDecodeSlot: UniversalRxSlotKey | null = null;
  private totalRxSamplesProcessed = 0;
  private lastDecodedSample = -1_000_000_000;
  private suppressedFalseAlarms = 0;
  private failedWithoutDecodeInBlock = false;
  private readonly slotStates: Record<UniversalRxSlotKey, SlotCaptureState> = {
    audible: { capturing: false, startSample: 0, silentBlocks: 0, lastDecodedProfile: null },
    'dt-fast': { capturing: false, startSample: 0, silentBlocks: 0, lastDecodedProfile: null },
    'dt-fastest': { capturing: false, startSample: 0, silentBlocks: 0, lastDecodedProfile: null },
  };

  private constructor(mod: GgwaveInstanceModule, options: UniversalRadioCodecOptions) {
    this.mod = mod;
    this.txProfileId = options.txProfileId ?? RadioProfileId.AUDIBLE_NORMAL_BANDPASS;
    this.hardwareSampleRate = options.hardwareSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
    this.volume = options.volume ?? DEFAULT_TX_VOLUME;

    this.unregisterPrintErr = registerGgwavePrintErrListener((msg) => {
      this.handleGgwaveLog(msg);
    });

    try {
      this.initAllSlots();
    } catch (err) {
      this.unregisterPrintErr();
      throw err;
    }
  }

  static async create(options: UniversalRadioCodecOptions = {}): Promise<UniversalRadioCodec> {
    const mod = await getGgwaveModule();
    return new UniversalRadioCodec(mod, options);
  }

  get currentProfileId(): RadioProfileId {
    return this.txProfileId;
  }

  get sampleRate(): number {
    return this.hardwareSampleRate;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get rxBlockSizeSamples(): number {
    return Math.max(
      1,
      Math.round((GGWAVE_SAMPLES_PER_FRAME * this.hardwareSampleRate) / DEFAULT_HARDWARE_SAMPLE_RATE),
    );
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new GgwaveCodecError('UniversalRadioCodec has been disposed');
    }
  }

  private recordSlotFailure(slotKey: UniversalRxSlotKey): void {
    const state = this.slotStates[slotKey];
    state.capturing = false;
    state.silentBlocks = 0;
    const otherSlotCapturing = (Object.keys(this.slotStates) as UniversalRxSlotKey[]).some(
      (k) => k !== slotKey && this.slotStates[k].capturing,
    );
    const overlapWithLastDecode =
      this.lastDecodedSample >= 0 &&
      state.startSample <= this.lastDecodedSample + Math.round(this.hardwareSampleRate * 0.05);
    if (otherSlotCapturing || overlapWithLastDecode) {
      this.suppressedFalseAlarms++;
    } else {
      this.failedWithoutDecodeInBlock = true;
    }
  }

  private handleGgwaveLog(message: string): void {
    const slotKey = this.activeDecodeSlot;
    if (!slotKey) return;
    const state = this.slotStates[slotKey];

    if (message.includes('Receiving sound data')) {
      if (!state.capturing) {
        state.capturing = true;
        state.startSample = this.totalRxSamplesProcessed;
        state.silentBlocks = 0;
      }
      return;
    }

    const decodedMatch = /Decoded length\s*=\s*\d+,\s*protocol\s*=\s*'.*?'\s*\((\d+)\)/i.exec(message);
    if (decodedMatch) {
      const protoNum = Number(decodedMatch[1]);
      state.lastDecodedProfile = mapProtocolNumericIdToProfile(protoNum);
      state.capturing = false;
      state.silentBlocks = 0;
      this.lastDecodedSample = this.totalRxSamplesProcessed;
      this.failedWithoutDecodeInBlock = false;
      return;
    }

    if (message.includes('Received sound data successfully')) {
      state.capturing = false;
      state.silentBlocks = 0;
      this.lastDecodedSample = this.totalRxSamplesProcessed;
      this.failedWithoutDecodeInBlock = false;
      return;
    }

    if (message.includes('Failed to capture sound data')) {
      this.recordSlotFailure(slotKey);
    }
  }

  private makeParams(internalRate: number, externalRate: number, threshold: number, operatingMode: number) {
    const p = this.mod.getDefaultParameters();
    p.payloadLength = -1;
    p.sampleRate = internalRate;
    p.sampleRateInp = externalRate;
    p.sampleRateOut = externalRate;
    p.samplesPerFrame = GGWAVE_SAMPLES_PER_FRAME;
    p.soundMarkerThreshold = threshold;
    p.sampleFormatInp = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    p.sampleFormatOut = this.mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    p.operatingMode = operatingMode;
    return p;
  }

  private initTxSlot(): void {
    const spec = PROFILE_ENCODING_SPECS[this.txProfileId];
    if (!spec) {
      throw new GgwaveCodecError(`Unsupported RadioProfileId: ${String(this.txProfileId)}`);
    }
    getProtocolEnum(this.mod, this.txProfileId);
    // Always resample in TypeScript whenever hardwareSampleRate !== spec.internalSampleRate so
    // ggwave.wasm initializes natively at 20,480 or 48,000 Hz (avoids WASM OOB/NaN at 88.2/96/192 kHz).
    const usesTxResampler = this.hardwareSampleRate !== spec.internalSampleRate;
    const txExtRate = usesTxResampler ? spec.internalSampleRate : this.hardwareSampleRate;
    const txId = this.mod.init(
      this.makeParams(
        spec.internalSampleRate,
        txExtRate,
        getDefaultSoundMarkerThreshold(this.txProfileId),
        this.mod.GGWAVE_OPERATING_MODE_TX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS,
      ),
    );
    if (txId < 0) {
      throw new GgwaveCodecError('Failed to allocate ggwave TX slot 3');
    }
    this.slot3Tx = txId;
    activeInstanceCount++;
    this.txResamplerPlan = usesTxResampler
      ? createSincKernelPlan(spec.internalSampleRate, this.hardwareSampleRate)
      : null;
  }

  private allocateRxSlot(slotKey: UniversalRxSlotKey): void {
    if (slotKey === 'audible') {
      configureRxProtocols(this.mod, [
        this.mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_NORMAL.value,
        this.mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST.value,
      ]);
      const s0 = this.mod.init(
        this.makeParams(
          20_480,
          20_480,
          9.0,
          this.mod.GGWAVE_OPERATING_MODE_RX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS,
        ),
      );
      if (s0 < 0) throw new GgwaveCodecError('Failed to allocate RX Slot 0 (Audible)');
      this.slot0AudibleRx = s0;
      activeInstanceCount++;
      return;
    }
    if (slotKey === 'dt-fast') {
      configureRxProtocols(this.mod, [
        this.mod.ProtocolId.GGWAVE_PROTOCOL_DT_NORMAL.value,
        this.mod.ProtocolId.GGWAVE_PROTOCOL_DT_FAST.value,
      ]);
      const s1 = this.mod.init(
        this.makeParams(
          48_000,
          48_000,
          4.5,
          this.mod.GGWAVE_OPERATING_MODE_RX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS,
        ),
      );
      if (s1 < 0) throw new GgwaveCodecError('Failed to allocate RX Slot 1 (DT Normal/Fast)');
      this.slot1DtFastRx = s1;
      activeInstanceCount++;
      return;
    }
    configureRxProtocols(this.mod, [this.mod.ProtocolId.GGWAVE_PROTOCOL_DT_FASTEST.value]);
    const s2 = this.mod.init(
      this.makeParams(
        48_000,
        48_000,
        4.5,
        this.mod.GGWAVE_OPERATING_MODE_RX | this.mod.GGWAVE_OPERATING_MODE_USE_DSS,
      ),
    );
    if (s2 < 0) throw new GgwaveCodecError('Failed to allocate RX Slot 2 (DT Fastest)');
    this.slot2DtFastestRx = s2;
    activeInstanceCount++;
  }

  private reinitRxSlot(slotKey: UniversalRxSlotKey): void {
    if (slotKey === 'audible' && this.slot0AudibleRx !== null) {
      this.mod.free(this.slot0AudibleRx);
      this.slot0AudibleRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    } else if (slotKey === 'dt-fast' && this.slot1DtFastRx !== null) {
      this.mod.free(this.slot1DtFastRx);
      this.slot1DtFastRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    } else if (slotKey === 'dt-fastest' && this.slot2DtFastestRx !== null) {
      this.mod.free(this.slot2DtFastestRx);
      this.slot2DtFastestRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    this.allocateRxSlot(slotKey);
    this.slotStates[slotKey].capturing = false;
    this.slotStates[slotKey].startSample = 0;
    this.slotStates[slotKey].silentBlocks = 0;
    this.slotStates[slotKey].lastDecodedProfile = null;
  }

  private initAllSlots(): void {
    if (!Number.isFinite(this.hardwareSampleRate) || this.hardwareSampleRate <= 0) {
      throw new GgwaveCodecError('hardwareSampleRate must be positive');
    }
    if (activeInstanceCount + GGWAVE_MAX_INSTANCES > GGWAVE_MAX_INSTANCES) {
      throw new GgwaveCodecError(
        `GGWAVE_MAX_INSTANCES (${GGWAVE_MAX_INSTANCES}) exceeded: active=${activeInstanceCount}, requested=${GGWAVE_MAX_INSTANCES}`,
      );
    }

    try {
      // Slot 0: 20,480 Hz AUDIBLE_NORMAL (0) + AUDIBLE_FAST (1)
      this.allocateRxSlot('audible');
      // Slot 1: 48,000 Hz DT_NORMAL (6) + DT_FAST (7)
      this.allocateRxSlot('dt-fast');
      // Slot 2: 48,000 Hz DT_FASTEST (8)
      this.allocateRxSlot('dt-fastest');
      // Slot 3: Dynamic TX encoder
      this.initTxSlot();

      this.rxResampler20 =
        this.hardwareSampleRate !== 20_480
          ? new StreamingSincResampler(this.hardwareSampleRate, 20_480)
          : null;
      this.rxResampler48 =
        this.hardwareSampleRate !== 48_000
          ? new StreamingSincResampler(this.hardwareSampleRate, 48_000)
          : null;
      this.rxAccum20Len = 0;
      this.rxAccum48Len = 0;
    } catch (err) {
      this.freeAllSlots();
      throw err;
    }
  }

  private freeTxSlot(): void {
    if (this.slot3Tx !== null) {
      this.mod.free(this.slot3Tx);
      this.slot3Tx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
  }

  private freeAllSlots(): void {
    if (this.slot0AudibleRx !== null) {
      this.mod.free(this.slot0AudibleRx);
      this.slot0AudibleRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    if (this.slot1DtFastRx !== null) {
      this.mod.free(this.slot1DtFastRx);
      this.slot1DtFastRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    if (this.slot2DtFastestRx !== null) {
      this.mod.free(this.slot2DtFastestRx);
      this.slot2DtFastestRx = null;
      activeInstanceCount = Math.max(0, activeInstanceCount - 1);
    }
    this.freeTxSlot();
  }

  /**
   * Reconfigures TX profile (Slot 3 only when hardwareSampleRate is unchanged so RX Slots 0..2
   * keep continuous state), or reinitializes all 4 slots if hardwareSampleRate changed.
   */
  reconfigure(profileId: RadioProfileId, hardwareSampleRate = this.hardwareSampleRate): void {
    this.assertNotDisposed();
    if (!PROFILE_ENCODING_SPECS[profileId]) {
      throw new GgwaveCodecError(`Unsupported RadioProfileId: ${String(profileId)}`);
    }
    getProtocolEnum(this.mod, profileId);
    if (!Number.isFinite(hardwareSampleRate) || hardwareSampleRate <= 0) {
      throw new GgwaveCodecError('hardwareSampleRate must be positive');
    }
    if (hardwareSampleRate === this.hardwareSampleRate) {
      this.freeTxSlot();
      this.txProfileId = profileId;
      this.initTxSlot();
      return;
    }
    this.freeAllSlots();
    this.txProfileId = profileId;
    this.hardwareSampleRate = hardwareSampleRate;
    this.resetRxBuffer();
    this.initAllSlots();
  }

  encodeChunk(
    chunkBytes: Uint8Array,
    options: { readonly tailSilenceMs?: number; readonly volume?: number } = {},
  ): EncodedChunkWaveform {
    this.assertNotDisposed();
    if (this.slot3Tx === null) {
      throw new GgwaveCodecError('TX Slot 3 not initialized');
    }
    if (chunkBytes.length < 1 || chunkBytes.length > MAX_GGWAVE_FRAME) {
      throw new GgwaveCodecError(
        `Chunk length (${chunkBytes.length}) must be within 1..${MAX_GGWAVE_FRAME} bytes`,
      );
    }

    const protocolEnum = getProtocolEnum(this.mod, this.txProfileId);
    const vol = options.volume ?? this.volume;
    const rawHeapView = this.mod.encode(this.slot3Tx, chunkBytes, protocolEnum, vol);
    if (!rawHeapView || rawHeapView.byteLength === 0 || rawHeapView.byteLength % 4 !== 0) {
      throw new GgwaveCodecError('ggwave.encode returned invalid or empty PCM buffer');
    }

    const byteCopy = new Uint8Array(rawHeapView.byteLength);
    byteCopy.set(
      new Uint8Array(rawHeapView.buffer, rawHeapView.byteOffset, rawHeapView.byteLength),
    );
    const nativePcm = new Float32Array(byteCopy.buffer);
    const framePcm = this.txResamplerPlan
      ? resamplePcmWindowedSinc(
          nativePcm,
          this.txResamplerPlan.inRate,
          this.txResamplerPlan.outRate,
          this.txResamplerPlan,
        )
      : nativePcm;

    const tailMs = options.tailSilenceMs ?? DEFAULT_TAIL_SILENCE_MS;
    const tailSamples = Math.round((tailMs / 1000) * this.hardwareSampleRate);
    let pcm: Float32Array;
    if (tailSamples > 0) {
      pcm = new Float32Array(framePcm.length + tailSamples);
      pcm.set(framePcm, 0);
    } else {
      pcm = framePcm;
    }

    return {
      pcm,
      frameSamples: framePcm.length,
      tailSamples,
      estimate: estimateFrameDuration(chunkBytes.length, this.txProfileId),
    };
  }

  private appendToBuffer(
    existing: Float32Array<ArrayBuffer>,
    existingLen: number,
    samples: Float32Array,
  ): { buf: Float32Array<ArrayBuffer>; len: number } {
    let buf = existing;
    const needed = existingLen + samples.length;
    if (needed > buf.length) {
      const grown = new Float32Array(Math.max(needed, buf.length * 2));
      grown.set(buf.subarray(0, existingLen), 0);
      buf = grown;
    }
    buf.set(samples, existingLen);
    return { buf, len: needed };
  }

  private checkSlotWatchdog(
    slotKey: UniversalRxSlotKey,
    blockRms: number,
    slotInternalRate: number,
  ): void {
    const st = this.slotStates[slotKey];
    if (!st.capturing) {
      st.silentBlocks = 0;
      return;
    }
    if (blockRms < RX_SILENCE_WATCHDOG_RMS_THRESHOLD) {
      st.silentBlocks++;
    } else {
      st.silentBlocks = 0;
    }
    const maxSilentBlocks = Math.ceil(
      (RX_SYNC_SILENCE_WATCHDOG_SECONDS * slotInternalRate) / GGWAVE_SAMPLES_PER_FRAME,
    );
    const maxCaptureSamples = Math.round(RX_SYNC_MAX_CAPTURE_SECONDS * this.hardwareSampleRate);
    if (
      st.silentBlocks >= maxSilentBlocks ||
      this.totalRxSamplesProcessed - st.startSample >= maxCaptureSamples
    ) {
      this.recordSlotFailure(slotKey);
      this.reinitRxSlot(slotKey);
    }
  }

  private decode20kBlock(
    block: Float32Array,
    frames: Uint8Array[],
    decodedProfiles: RadioProfileId[],
  ): void {
    if (this.slot0AudibleRx === null) return;
    const sampleBytes = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
    this.activeDecodeSlot = 'audible';
    this.slotStates.audible.lastDecodedProfile = null;
    try {
      const heapView = this.mod.decode(this.slot0AudibleRx, sampleBytes);
      if (heapView && heapView.length > 0) {
        const frame = new Uint8Array(heapView.length);
        frame.set(new Uint8Array(heapView.buffer, heapView.byteOffset, heapView.byteLength));
        frames.push(frame);
        decodedProfiles.push(
          this.slotStates.audible.lastDecodedProfile ?? RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        );
        this.failedWithoutDecodeInBlock = false;
      }
    } finally {
      this.activeDecodeSlot = null;
    }
    this.checkSlotWatchdog('audible', computeBlockRms(block), 20_480);
  }

  private decode48kBlock(
    block: Float32Array,
    frames: Uint8Array[],
    decodedProfiles: RadioProfileId[],
  ): void {
    if (this.slot1DtFastRx === null || this.slot2DtFastestRx === null) return;
    const sampleBytes = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
    const blockRms = computeBlockRms(block);

    this.activeDecodeSlot = 'dt-fast';
    this.slotStates['dt-fast'].lastDecodedProfile = null;
    try {
      const heapFast = this.mod.decode(this.slot1DtFastRx, sampleBytes);
      if (heapFast && heapFast.length > 0) {
        const frame = new Uint8Array(heapFast.length);
        frame.set(new Uint8Array(heapFast.buffer, heapFast.byteOffset, heapFast.byteLength));
        frames.push(frame);
        decodedProfiles.push(
          this.slotStates['dt-fast'].lastDecodedProfile ?? RadioProfileId.DT_FAST,
        );
        this.failedWithoutDecodeInBlock = false;
      }
    } finally {
      this.activeDecodeSlot = null;
    }
    this.checkSlotWatchdog('dt-fast', blockRms, 48_000);

    this.activeDecodeSlot = 'dt-fastest';
    this.slotStates['dt-fastest'].lastDecodedProfile = null;
    try {
      const heapFastest = this.mod.decode(this.slot2DtFastestRx, sampleBytes);
      if (heapFastest && heapFastest.length > 0) {
        const frame = new Uint8Array(heapFastest.length);
        frame.set(
          new Uint8Array(heapFastest.buffer, heapFastest.byteOffset, heapFastest.byteLength),
        );
        frames.push(frame);
        decodedProfiles.push(RadioProfileId.DT_FASTEST);
        this.failedWithoutDecodeInBlock = false;
      }
    } finally {
      this.activeDecodeSlot = null;
    }
    this.checkSlotWatchdog('dt-fastest', blockRms, 48_000);
  }

  decodeSamplesWithMeta(samples: Float32Array): UniversalDecodeResult {
    this.assertNotDisposed();
    if (
      this.slot0AudibleRx === null ||
      this.slot1DtFastRx === null ||
      this.slot2DtFastestRx === null
    ) {
      throw new GgwaveCodecError('Universal RX slots not initialized');
    }

    this.failedWithoutDecodeInBlock = false;
    const frames: Uint8Array[] = [];
    const decodedProfiles: RadioProfileId[] = [];

    if (samples.length === 0) {
      return {
        frames,
        decodedProfiles,
        rxStatus: this.buildRxStatus(),
      };
    }

    // 1. Slot 0: 20,480 Hz Audible Normal + Audible Fast
    if (this.rxResampler20) {
      const r20 = this.rxResampler20.processInto(samples, this.rxAccum20, this.rxAccum20Len);
      this.rxAccum20 = r20.buf;
      this.rxAccum20Len = r20.len;
    } else {
      const r20 = this.appendToBuffer(this.rxAccum20, this.rxAccum20Len, samples);
      this.rxAccum20 = r20.buf;
      this.rxAccum20Len = r20.len;
    }

    // 2. Shared 48,000 Hz StreamingSincResampler -> -75 dBFS decorrelation dither -> Slot 1 & Slot 2
    if (this.rxResampler48) {
      const prevLen = this.rxAccum48Len;
      const r48 = this.rxResampler48.processInto(samples, this.rxAccum48, prevLen);
      this.rxAccum48 = r48.buf;
      this.rxAccum48Len = r48.len;
      if (this.rxAccum48Len > prevLen) {
        const freshSlice = this.rxAccum48.subarray(prevLen, this.rxAccum48Len);
        applyDecorrelationDither(freshSlice, this.ditherSeed, DECORRELATION_DITHER_AMPLITUDE, freshSlice);
      }
    } else {
      const prevLen = this.rxAccum48Len;
      const r48 = this.appendToBuffer(this.rxAccum48, prevLen, samples);
      this.rxAccum48 = r48.buf;
      this.rxAccum48Len = r48.len;
      const freshSlice = this.rxAccum48.subarray(prevLen, this.rxAccum48Len);
      applyDecorrelationDither(freshSlice, this.ditherSeed, DECORRELATION_DITHER_AMPLITUDE, freshSlice);
    }

    // Interleave 20,480 Hz and 48,000 Hz blocks chronologically so Slot 0..2 stay time-aligned on large chunks
    const batchStartSample = this.totalRxSamplesProcessed;
    const total20Aligned =
      Math.floor(this.rxAccum20Len / GGWAVE_SAMPLES_PER_FRAME) * GGWAVE_SAMPLES_PER_FRAME;
    const total48Aligned =
      Math.floor(this.rxAccum48Len / GGWAVE_SAMPLES_PER_FRAME) * GGWAVE_SAMPLES_PER_FRAME;
    let off20 = 0;
    let off48 = 0;

    while (off20 < total20Aligned || off48 < total48Aligned) {
      const frac20 =
        off20 < total20Aligned
          ? (off20 + GGWAVE_SAMPLES_PER_FRAME) / total20Aligned
          : Number.POSITIVE_INFINITY;
      const frac48 =
        off48 < total48Aligned
          ? (off48 + GGWAVE_SAMPLES_PER_FRAME) / total48Aligned
          : Number.POSITIVE_INFINITY;

      if (frac20 <= frac48) {
        this.totalRxSamplesProcessed = Math.max(
          this.totalRxSamplesProcessed,
          batchStartSample + Math.round(Math.min(1, frac20) * samples.length),
        );
        const block = this.rxAccum20.subarray(off20, off20 + GGWAVE_SAMPLES_PER_FRAME);
        this.decode20kBlock(block, frames, decodedProfiles);
        off20 += GGWAVE_SAMPLES_PER_FRAME;
      } else {
        this.totalRxSamplesProcessed = Math.max(
          this.totalRxSamplesProcessed,
          batchStartSample + Math.round(Math.min(1, frac48) * samples.length),
        );
        const block = this.rxAccum48.subarray(off48, off48 + GGWAVE_SAMPLES_PER_FRAME);
        this.decode48kBlock(block, frames, decodedProfiles);
        off48 += GGWAVE_SAMPLES_PER_FRAME;
      }
    }

    this.totalRxSamplesProcessed = batchStartSample + samples.length;

    if (off20 > 0) {
      const rem20 = this.rxAccum20Len - off20;
      if (rem20 > 0) this.rxAccum20.copyWithin(0, off20, this.rxAccum20Len);
      this.rxAccum20Len = rem20;
    }
    if (off48 > 0) {
      const rem48 = this.rxAccum48Len - off48;
      if (rem48 > 0) this.rxAccum48.copyWithin(0, off48, this.rxAccum48Len);
      this.rxAccum48Len = rem48;
    }

    if (frames.length > 0) {
      this.failedWithoutDecodeInBlock = false;
    }

    return {
      frames,
      decodedProfiles,
      rxStatus: this.buildRxStatus(),
    };
  }

  private buildRxStatus(): UniversalRxStatus {
    const activeSlots: UniversalRxSlotKey[] = [];
    let earliestStart = Number.POSITIVE_INFINITY;
    for (const key of ['audible', 'dt-fast', 'dt-fastest'] as const) {
      const st = this.slotStates[key];
      if (st.capturing) {
        activeSlots.push(key);
        if (st.startSample < earliestStart) {
          earliestStart = st.startSample;
        }
      }
    }
    const minSamplesForSync = Math.round(RX_SYNC_ANNOUNCE_SECONDS * this.hardwareSampleRate);
    const syncing =
      activeSlots.length > 0 &&
      this.totalRxSamplesProcessed - earliestStart >= minSamplesForSync;
    return {
      syncing,
      statusMessage: syncing ? 'Syncing incoming RF frame...' : null,
      activeSlots,
      suppressedFalseAlarms: this.suppressedFalseAlarms,
      failedWithoutDecode: this.failedWithoutDecodeInBlock && activeSlots.length === 0,
    };
  }

  decodeSamples(samples: Float32Array): Uint8Array[] {
    return this.decodeSamplesWithMeta(samples).frames;
  }

  flushRxSilence(durationMs = 300): Uint8Array[] {
    return this.decodeSamplesWithMeta(generateSilence(this.hardwareSampleRate, durationMs)).frames;
  }

  flushRxSilenceWithMeta(durationMs = 300): UniversalDecodeResult {
    return this.decodeSamplesWithMeta(generateSilence(this.hardwareSampleRate, durationMs));
  }

  resetRxBuffer(): void {
    this.rxAccum20Len = 0;
    this.rxAccum48Len = 0;
    this.rxResampler20?.reset();
    this.rxResampler48?.reset();
    this.totalRxSamplesProcessed = 0;
    this.lastDecodedSample = -1_000_000_000;
    this.failedWithoutDecodeInBlock = false;
    for (const key of ['audible', 'dt-fast', 'dt-fastest'] as const) {
      if (!this.disposed && this.slotStates[key].capturing) {
        this.reinitRxSlot(key);
      } else {
        this.slotStates[key].capturing = false;
        this.slotStates[key].startSample = 0;
        this.slotStates[key].silentBlocks = 0;
        this.slotStates[key].lastDecodedProfile = null;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.unregisterPrintErr();
    this.freeAllSlots();
    this.txResamplerPlan = null;
    this.rxResampler20 = null;
    this.rxResampler48 = null;
    this.rxAccum20Len = 0;
    this.rxAccum48Len = 0;
    this.disposed = true;
  }
}
