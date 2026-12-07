import {
  CHUNK_HEADER_SIZE,
  MAX_CHUNK_DATA,
  MAX_CHUNKS,
  MAX_GGWAVE_FRAME,
  ROBUSTO_MAX_FRAME,
  RadioProfileId,
  getMaxChunkDataForProfile,
  isRobustoProfile,
} from '../protocol/constants.js';
import { ROBUSTO_L2_HEADER_SIZE } from '../protocol/robusto-framing.js';

export const GGWAVE_SAMPLES_PER_FRAME = 1024;
export const GGWAVE_MARKER_FRAMES = 32; // 16 start marker + 16 end marker frames
export const GGWAVE_HEADER_OVERHEAD_BYTES = 3; // length + protocol metadata inside ggwave payload
export const ROBUSTO_SAMPLE_RATE = 48_000;
export const ROBUSTO_GUARD_LEN = 160;
export const ROBUSTO_SYMBOL_LEN = 6_400;
export const ROBUSTO_EXTENDED_SYMBOL_SAMPLES = ROBUSTO_SYMBOL_LEN + ROBUSTO_GUARD_LEN; // 6,560
export const ROBUSTO_OVERHEAD_SYMBOLS = 4; // 1 leading noise + 2 sync + 1 preamble

export const ROBUSTO_EFFICIENCY: ReadonlyArray<readonly [number, number]> = [
  [2, 3], [2, 4], [2, 5], [2, 6], [2, 8], [2, 9], [2, 10], [2, 12], [2, 13],
  [4, 7], [4, 8], [4, 9], [4, 10], [4, 11], [4, 12], [4, 13], [4, 14],
  [6, 11], [6, 12], [6, 13], [6, 14],
  [8, 11], [8, 12], [8, 13], [8, 14], [8, 15],
  [1, 1], [1, 2], [1, 3], [1, 4], [1, 6], [1, 8],
];

export interface RobustoModeSelection {
  readonly operMode: number;
  readonly symbolCount: number;
  readonly effIndex: number;
  readonly modBits: number;
  readonly codeRateK: number;
  readonly capacityBytes: number;
  readonly l2Bytes: number;
}

export function pickRobustoModeForFrame(
  appFrameBytes: number,
  profileId: RadioProfileId,
): RobustoModeSelection {
  if (!Number.isInteger(appFrameBytes) || appFrameBytes < 1 || appFrameBytes > ROBUSTO_MAX_FRAME) {
    throw new RangeError(`ROBUSTO frame length (${appFrameBytes}) must be in 1..${ROBUSTO_MAX_FRAME}`);
  }
  const l2Bytes = appFrameBytes + ROBUSTO_L2_HEADER_SIZE;
  const minEff = profileId === RadioProfileId.TURBO_K1 ? 9 : 0;
  const maxEff = profileId === RadioProfileId.TURBO_K1 ? 16 : 8;

  for (let effIdx = minEff; effIdx <= maxEff; effIdx++) {
    const [modBits, k] = ROBUSTO_EFFICIENCY[effIdx]!;
    for (let symCode = 1; symCode <= 4; symCode++) {
      const symbolCount = 2 << symCode; // 4, 8, 16, 32
      const capacityBytes = symbolCount * 2 * modBits * k;
      if (capacityBytes >= l2Bytes) {
        return {
          operMode: (symCode << 5) | effIdx,
          symbolCount,
          effIndex: effIdx,
          modBits,
          codeRateK: k,
          capacityBytes,
          l2Bytes,
        };
      }
    }
  }
  throw new RangeError(`ROBUSTO L2 payload (${l2Bytes} B) exceeds 32-symbol capacity for ${profileId}`);
}

export const DEFAULT_PILOT_MS = 550;
export const BF888S_SAVE_PILOT_MS = 1150;
export const DEFAULT_PILOT_GUARD_MS = 35;
export const DEFAULT_INTER_CHUNK_GAP_MS = 200;
export const MIN_INTER_CHUNK_GAP_MS = 150;
export const MAX_INTER_CHUNK_GAP_MS = 300;
export const DEFAULT_TAIL_SILENCE_MS = 100;
export const DEFAULT_MAX_CONTINUOUS_TX_MS = 45_000; // 45s default anti-TOT safety limit
export const DEFAULT_TOT_COOLDOWN_MS = 2_500;

export type TotGuardMode = '45s' | '75s' | '105s' | 'OFF';
export type FecParityMode = 'off' | 'plus1' | 'plus2' | 'pct25';

export function resolveTotGuardMs(mode: TotGuardMode): number {
  switch (mode) {
    case '45s':
      return 45_000;
    case '75s':
      return 75_000;
    case '105s':
      return 105_000;
    case 'OFF':
      return Number.POSITIVE_INFINITY;
  }
}

export function computeParityChunkCount(
  blobByteLength: number,
  mode: FecParityMode,
  maxChunkData: number = MAX_CHUNK_DATA,
): number {
  if (mode === 'off') return 0;
  if (!Number.isInteger(blobByteLength) || blobByteLength < 1) {
    throw new RangeError('blobByteLength must be a positive integer');
  }
  const trailerBytes = maxChunkData > 255 ? 2 : 1;
  const rsDataSize = maxChunkData - trailerBytes;
  const dataCount = Math.ceil(blobByteLength / rsDataSize);
  const maxParity = Math.max(0, MAX_CHUNKS - dataCount);
  if (maxParity === 0) return 0;
  switch (mode) {
    case 'plus1':
      return Math.min(1, maxParity);
    case 'plus2':
      return Math.min(2, maxParity);
    case 'pct25':
      return Math.min(Math.max(1, Math.ceil(dataCount * 0.25)), maxParity);
  }
}

export interface ProfileEncodingSpec {
  readonly id: RadioProfileId;
  readonly bytesPerTx: number;
  readonly framesPerTx: number;
  readonly internalSampleRate: number;
}

export const PROFILE_ENCODING_SPECS: Readonly<Record<RadioProfileId, ProfileEncodingSpec>> = {
  [RadioProfileId.DT_NORMAL]: {
    id: RadioProfileId.DT_NORMAL,
    bytesPerTx: 1,
    framesPerTx: 9,
    internalSampleRate: 48_000,
  },
  [RadioProfileId.DT_FAST]: {
    id: RadioProfileId.DT_FAST,
    bytesPerTx: 1,
    framesPerTx: 6,
    internalSampleRate: 48_000,
  },
  [RadioProfileId.DT_FASTEST]: {
    id: RadioProfileId.DT_FASTEST,
    bytesPerTx: 1,
    framesPerTx: 3,
    internalSampleRate: 48_000,
  },
  [RadioProfileId.AUDIBLE_NORMAL_BANDPASS]: {
    id: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    bytesPerTx: 3,
    framesPerTx: 9,
    internalSampleRate: 20_480,
  },
  [RadioProfileId.AUDIBLE_FAST_BANDPASS]: {
    id: RadioProfileId.AUDIBLE_FAST_BANDPASS,
    bytesPerTx: 3,
    framesPerTx: 6,
    internalSampleRate: 20_480,
  },
  [RadioProfileId.TURBO_OFDM]: {
    id: RadioProfileId.TURBO_OFDM,
    bytesPerTx: 32,
    framesPerTx: 1,
    internalSampleRate: ROBUSTO_SAMPLE_RATE,
  },
  [RadioProfileId.TURBO_K1]: {
    id: RadioProfileId.TURBO_K1,
    bytesPerTx: 112,
    framesPerTx: 1,
    internalSampleRate: ROBUSTO_SAMPLE_RATE,
  },
};

export interface FrameDurationEstimate {
  readonly profileId: RadioProfileId;
  readonly payloadBytes: number;
  readonly eccBytes: number;
  readonly totalEncodedBytes: number;
  readonly nSymbols: number;
  readonly frames: number;
  readonly internalSamples: number;
  readonly internalSampleRate: number;
  readonly audioSec: number;
  readonly audioMs: number;
}

export interface TxTimingOptions {
  readonly bf888sSaveMode?: boolean;
  readonly pilotDurationMs?: number;
  readonly pilotGuardMs?: number;
  readonly interChunkGapMs?: number;
  readonly tailSilenceMs?: number;
  readonly maxContinuousTxMs?: number;
  readonly totCooldownMs?: number;
}

export interface ChunkScheduleStep {
  readonly chunkIndex: number;
  readonly byteLength: number;
  readonly frameEstimate: FrameDurationEstimate;
  readonly insertTotCooldownBefore: boolean;
  readonly emitPilotBefore: boolean;
  readonly gapBeforeMs: number;
  readonly tailSilenceMs: number;
  readonly activeTxSegmentMs: number;
}

export interface TransmissionScheduleEstimate {
  readonly profileId: RadioProfileId;
  readonly chunkCount: number;
  readonly totalPayloadBytes: number;
  readonly pilotDurationMs: number;
  readonly pilotGuardMs: number;
  readonly interChunkGapMs: number;
  readonly tailSilenceMs: number;
  readonly maxContinuousTxMs: number;
  readonly totCooldownMs: number;
  readonly totalAudioMs: number;
  readonly totalPilotMs: number;
  readonly totalGapMs: number;
  readonly totalTailMs: number;
  readonly totalCooldownMs: number;
  readonly totBreaksCount: number;
  readonly totalDurationMs: number;
  readonly steps: readonly ChunkScheduleStep[];
}

/**
 * Exact Reed-Solomon ECC byte formula from ggwave.cpp:
 *   getEccBytesForLength(len) = len < 4 ? 2 : max(4, 2 * floor(len / 5))
 */
export function getEccBytesForLength(len: number): number {
  if (!Number.isInteger(len) || len < 1 || len > MAX_GGWAVE_FRAME) {
    throw new RangeError(`ggwave payload length must be an integer in 1..${MAX_GGWAVE_FRAME}`);
  }
  return len < 4 ? 2 : Math.max(4, 2 * Math.floor(len / 5));
}

/**
 * Exact deterministic sample and duration calculation matching ggwave.cpp GGWave::encodeSize_samples():
 *   totalBytes = len + 3 + ecc
 *   nSym       = ceil(totalBytes / bytesPerTx)
 *   frames     = 32 + nSym * framesPerTx
 *   audioSec   = (frames * 1024) / internalSampleRate
 */
export function estimateFrameDuration(
  payloadLengthBytes: number,
  profileId: RadioProfileId,
): FrameDurationEstimate {
  const spec = PROFILE_ENCODING_SPECS[profileId];
  if (!spec) {
    throw new RangeError(`Unknown RadioProfileId: ${String(profileId)}`);
  }

  if (isRobustoProfile(profileId)) {
    const picked = pickRobustoModeForFrame(payloadLengthBytes, profileId);
    const totalSymbols = ROBUSTO_OVERHEAD_SYMBOLS + picked.symbolCount;
    const internalSamples = totalSymbols * ROBUSTO_EXTENDED_SYMBOL_SAMPLES;
    const audioSec = internalSamples / ROBUSTO_SAMPLE_RATE;
    return {
      profileId,
      payloadBytes: payloadLengthBytes,
      eccBytes: picked.capacityBytes - picked.l2Bytes,
      totalEncodedBytes: picked.capacityBytes,
      nSymbols: picked.symbolCount,
      frames: totalSymbols,
      internalSamples,
      internalSampleRate: ROBUSTO_SAMPLE_RATE,
      audioSec,
      audioMs: audioSec * 1000,
    };
  }

  const eccBytes = getEccBytesForLength(payloadLengthBytes);
  const totalEncodedBytes = payloadLengthBytes + GGWAVE_HEADER_OVERHEAD_BYTES + eccBytes;
  const nSymbols = Math.ceil(totalEncodedBytes / spec.bytesPerTx);
  const frames = GGWAVE_MARKER_FRAMES + nSymbols * spec.framesPerTx;
  const internalSamples = frames * GGWAVE_SAMPLES_PER_FRAME;
  const audioSec = internalSamples / spec.internalSampleRate;

  return {
    profileId,
    payloadBytes: payloadLengthBytes,
    eccBytes,
    totalEncodedBytes,
    nSymbols,
    frames,
    internalSamples,
    internalSampleRate: spec.internalSampleRate,
    audioSec,
    audioMs: audioSec * 1000,
  };
}

/**
 * Computes expected PCM sample count at a given hardware output sample rate.
 * - exact when outputSampleRate === internalSampleRate
 * - ceil(exact) when resampling (all profiles now use the deterministic TypeScript windowed-sinc resampler)
 */
export function estimateOutputPcmSamples(
  estimate: FrameDurationEstimate,
  outputSampleRate: number,
): number {
  if (!Number.isFinite(outputSampleRate) || outputSampleRate <= 0) {
    throw new RangeError('outputSampleRate must be a positive finite number');
  }
  if (outputSampleRate === estimate.internalSampleRate) {
    return estimate.internalSamples;
  }
  const exactSamples = (estimate.internalSamples * outputSampleRate) / estimate.internalSampleRate;
  return Math.ceil(exactSamples);
}

export function resolveTxTimingConfig(options: TxTimingOptions = {}) {
  const pilotDurationMs =
    options.pilotDurationMs ?? (options.bf888sSaveMode ? BF888S_SAVE_PILOT_MS : DEFAULT_PILOT_MS);
  const pilotGuardMs = options.pilotGuardMs ?? DEFAULT_PILOT_GUARD_MS;
  const interChunkGapMs = options.interChunkGapMs ?? DEFAULT_INTER_CHUNK_GAP_MS;
  const tailSilenceMs = options.tailSilenceMs ?? DEFAULT_TAIL_SILENCE_MS;
  const maxContinuousTxMs = options.maxContinuousTxMs ?? DEFAULT_MAX_CONTINUOUS_TX_MS;
  const totCooldownMs = options.totCooldownMs ?? DEFAULT_TOT_COOLDOWN_MS;

  if (pilotDurationMs < 0 || pilotGuardMs < 0 || tailSilenceMs < 0 || totCooldownMs < 0) {
    throw new RangeError('Timing durations cannot be negative');
  }
  if (interChunkGapMs < MIN_INTER_CHUNK_GAP_MS || interChunkGapMs > MAX_INTER_CHUNK_GAP_MS) {
    throw new RangeError(
      `interChunkGapMs (${interChunkGapMs}) must be within ${MIN_INTER_CHUNK_GAP_MS}..${MAX_INTER_CHUNK_GAP_MS} ms`,
    );
  }
  if (maxContinuousTxMs <= 0 || Number.isNaN(maxContinuousTxMs)) {
    throw new RangeError('maxContinuousTxMs must be positive');
  }

  return {
    pilotDurationMs,
    pilotGuardMs,
    interChunkGapMs,
    tailSilenceMs,
    maxContinuousTxMs,
    totCooldownMs,
  };
}

/**
 * Estimates full multi-chunk radio transmission duration including:
 * - Initial VOX/SAVE wake pilot (550ms default or 1,150ms BF-888S) + 35ms guard
 * - 150-300ms inter-chunk gaps (default 200ms)
 * - 100ms post-frame tail silence
 * - Automatic <= 45s anti-TOT cooldown pauses (2,500ms + wake pilot re-key)
 */
export function estimateTransmissionDuration(
  chunkByteLengths: readonly number[],
  profileId: RadioProfileId,
  options: TxTimingOptions = {},
): TransmissionScheduleEstimate {
  if (chunkByteLengths.length === 0) {
    throw new RangeError('chunkByteLengths must contain at least one chunk');
  }

  const cfg = resolveTxTimingConfig(options);
  const steps: ChunkScheduleStep[] = [];

  let totalPayloadBytes = 0;
  let totalAudioMs = 0;
  let totalPilotMs = 0;
  let totalGapMs = 0;
  let totalTailMs = 0;
  let totalCooldownMs = 0;
  let totBreaksCount = 0;
  let continuousTxMs = 0;

  for (let i = 0; i < chunkByteLengths.length; i++) {
    const byteLength = chunkByteLengths[i]!;
    const frameEstimate = estimateFrameDuration(byteLength, profileId);
    const frameTxWithTailMs = frameEstimate.audioMs + cfg.tailSilenceMs;

    let insertTotCooldownBefore = false;
    let emitPilotBefore = false;
    let gapBeforeMs = 0;

    if (i === 0) {
      emitPilotBefore = cfg.pilotDurationMs > 0;
      const initialKeyUpMs = cfg.pilotDurationMs + cfg.pilotGuardMs;
      continuousTxMs = initialKeyUpMs;
      totalPilotMs += initialKeyUpMs;
    } else {
      const projectedMs = continuousTxMs + cfg.interChunkGapMs + frameTxWithTailMs;
      if (projectedMs > cfg.maxContinuousTxMs) {
        insertTotCooldownBefore = true;
        emitPilotBefore = cfg.pilotDurationMs > 0;
        totBreaksCount++;
        totalCooldownMs += cfg.totCooldownMs;
        const rekeyMs = cfg.pilotDurationMs + cfg.pilotGuardMs;
        totalPilotMs += rekeyMs;
        continuousTxMs = rekeyMs;
      } else {
        gapBeforeMs = cfg.interChunkGapMs;
        totalGapMs += gapBeforeMs;
        continuousTxMs += gapBeforeMs;
      }
    }

    continuousTxMs += frameTxWithTailMs;
    totalPayloadBytes += byteLength;
    totalAudioMs += frameEstimate.audioMs;
    totalTailMs += cfg.tailSilenceMs;

    steps.push({
      chunkIndex: i,
      byteLength,
      frameEstimate,
      insertTotCooldownBefore,
      emitPilotBefore,
      gapBeforeMs,
      tailSilenceMs: cfg.tailSilenceMs,
      activeTxSegmentMs: continuousTxMs,
    });
  }

  const totalDurationMs =
    totalPilotMs + totalAudioMs + totalGapMs + totalTailMs + totalCooldownMs;

  return {
    profileId,
    chunkCount: chunkByteLengths.length,
    totalPayloadBytes,
    pilotDurationMs: cfg.pilotDurationMs,
    pilotGuardMs: cfg.pilotGuardMs,
    interChunkGapMs: cfg.interChunkGapMs,
    tailSilenceMs: cfg.tailSilenceMs,
    maxContinuousTxMs: cfg.maxContinuousTxMs,
    totCooldownMs: cfg.totCooldownMs,
    totalAudioMs,
    totalPilotMs,
    totalGapMs,
    totalTailMs,
    totalCooldownMs,
    totBreaksCount,
    totalDurationMs,
    steps,
  };
}

/**
 * Computes exact per-frame byte lengths (including 5B chunk header) for an EncryptedBlob
 * with optional GF(256) Reed-Solomon parity shards (`parityChunks = 0` by default).
 */
export function buildChunkFrameLengths(
  blobByteLength: number,
  parityChunks = 0,
  maxChunkData: number = MAX_CHUNK_DATA,
): number[] {
  if (!Number.isInteger(blobByteLength) || blobByteLength < 1) {
    throw new RangeError('blobByteLength must be a positive integer');
  }
  if (!Number.isInteger(parityChunks) || parityChunks < 0 || parityChunks >= MAX_CHUNKS) {
    throw new RangeError(`parityChunks must be in 0..${MAX_CHUNKS - 1}`);
  }

  if (parityChunks === 0) {
    const chunkCount = Math.ceil(blobByteLength / maxChunkData);
    if (chunkCount > MAX_CHUNKS) {
      throw new RangeError(`Chunk count (${chunkCount}) exceeds maximum ${MAX_CHUNKS}`);
    }
    const lengths: number[] = [];
    for (let i = 0; i < chunkCount; i++) {
      const remaining = blobByteLength - i * maxChunkData;
      lengths.push(Math.min(maxChunkData, remaining) + CHUNK_HEADER_SIZE);
    }
    return lengths;
  }

  const trailerBytes = maxChunkData > 255 ? 2 : 1;
  const rsDataSize = maxChunkData - trailerBytes;
  const dataCount = Math.ceil(blobByteLength / rsDataSize);
  if (dataCount + parityChunks > MAX_CHUNKS) {
    throw new RangeError(
      `Data chunks (${dataCount}) + parity chunks (${parityChunks}) exceeds ${MAX_CHUNKS}`,
    );
  }
  const lengths: number[] = [];
  for (let i = 0; i < dataCount; i++) {
    const remaining = blobByteLength - i * rsDataSize;
    lengths.push(Math.min(rsDataSize, remaining) + CHUNK_HEADER_SIZE);
  }
  const shardSize = dataCount === 1 ? blobByteLength : rsDataSize;
  const shardTrailerBytes = shardSize > 255 ? 2 : 1;
  const parityFrameLen = shardSize + shardTrailerBytes + CHUNK_HEADER_SIZE;
  for (let p = 0; p < parityChunks; p++) {
    lengths.push(parityFrameLen);
  }
  return lengths;
}

export function estimateBlobTransmissionDuration(
  blobByteLength: number,
  profileId: RadioProfileId,
  options: TxTimingOptions & { readonly parityChunks?: number } = {},
): TransmissionScheduleEstimate {
  const maxChunkData = getMaxChunkDataForProfile(profileId);
  const frameLengths = buildChunkFrameLengths(blobByteLength, options.parityChunks ?? 0, maxChunkData);
  return estimateTransmissionDuration(frameLengths, profileId, options);
}
