import {
  CHUNK_HEADER_SIZE,
  ROBUSTO_MAX_FRAME,
  RadioProfileId,
  isRobustoProfile,
} from '../protocol/constants.js';
import { unpackFlagsCrc6 } from '../protocol/crc6.js';
import {
  ROBUSTO_L2_HEADER_SIZE,
  RobustoFramingError,
  packRobustoL2Frame,
  unpackRobustoL2Frame,
} from '../protocol/robusto-framing.js';
import {
  DEFAULT_HARDWARE_SAMPLE_RATE,
  StreamingSincResampler,
  generateSilence,
  resamplePcmWindowedSinc,
  type EncodedChunkWaveform,
  type UniversalDecodeResult,
  type UniversalRxStatus,
} from './ggwave-codec.js';
import {
  DEFAULT_TAIL_SILENCE_MS,
  ROBUSTO_EXTENDED_SYMBOL_SAMPLES,
  ROBUSTO_SAMPLE_RATE,
  estimateFrameDuration,
  pickRobustoModeForFrame,
} from './tx-time-estimator.js';

export const ROBUSTO_EVENT_FOUND_SYNC = 1 << 0;
export const ROBUSTO_EVENT_DAMAGED_SEED = 1 << 1;
export const ROBUSTO_EVENT_PREAMBLE_ERROR = 1 << 2;
export const ROBUSTO_EVENT_UNSUPPORTED_CALL = 1 << 3;
export const ROBUSTO_EVENT_READ_META = 1 << 4;
export const ROBUSTO_EVENT_KNOWN_MODE = 1 << 5;
export const ROBUSTO_EVENT_ERASED_SYMBOL = 1 << 6;
export const ROBUSTO_EVENT_FRAME_END = 1 << 7;
export const ROBUSTO_EVENT_PAYLOAD_ERROR = 1 << 8;
export const ROBUSTO_EVENT_REENCODED = 1 << 9;
export const ROBUSTO_EVENT_REAL_SNR = 1 << 10;
export const ROBUSTO_EVENT_DECODED_FRAME = 1 << 11;
export const ROBUSTO_EVENT_NEW_SYMBOL = 1 << 12;
export const ROBUSTO_EVENT_PING = 1 << 13;

export const ROBUSTO_DEFAULT_CALLSIGN = 'SRCRADIO';
export const ROBUSTO_DECODER_MAX_LINEAR_MEM_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling
export const ROBUSTO_RX_SYNC_ANNOUNCE_SAMPLES = Math.round(0.35 * ROBUSTO_SAMPLE_RATE);

export class RobustoCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RobustoCodecError';
  }
}

export interface RobustoEncoderExports {
  readonly memory: WebAssembly.Memory;
  readonly __wasm_call_ctors: () => void;
  readonly payload: WebAssembly.Global;
  readonly audio: WebAssembly.Global;
  readonly sample_rate: () => number;
  readonly audio_max_len: () => number;
  readonly data_max_len: () => number;
  readonly start: (operMode: number) => number;
  readonly pick_mode: (seconds: number, length: number, bpsk: number) => number;
  readonly payload_length: () => number;
  readonly symbol_count: () => number;
  readonly mod_bits: () => number;
  readonly code_rate: () => number;
  readonly noise: () => number;
  readonly begin: (length: number, callSign: bigint) => number;
  readonly next: () => number;
  readonly stop: () => number;
}

export interface RobustoDecoderExports {
  readonly memory: WebAssembly.Memory;
  readonly __wasm_call_ctors: () => void;
  readonly samples: WebAssembly.Global;
  readonly payload: WebAssembly.Global;
  readonly call_sign: WebAssembly.Global;
  readonly stats: WebAssembly.Global;
  readonly tracking: WebAssembly.Global;
  readonly sample_rate: () => number;
  readonly extended_len: () => number;
  readonly reset_decoder: () => void;
  readonly feed: (offset: number, count: number) => number;
  readonly events: () => number;
  readonly busy: () => number;
  readonly symbol_index: () => number;
  readonly oper_mode: () => number;
  readonly meta_mode: () => number;
  readonly erased_symbol: () => number;
  readonly bit_flips: () => number;
  readonly code_bits: () => number;
  readonly symbol_count: () => number;
  readonly mod_bits: () => number;
  readonly code_rate: () => number;
  readonly payload_length: () => number;
}

export function encodeRobustoBase40Callsign(callSign: string): bigint {
  const normalized = callSign.trim().toUpperCase();
  if (normalized.length === 0 || normalized.length > 9) {
    throw new RobustoCodecError('ROBUSTO call sign must be 1..9 characters');
  }
  let acc = 0n;
  for (const ch of normalized) {
    acc *= 40n;
    if (ch === ' ') {
      acc += 0n;
    } else if (ch === '-') {
      acc += 2n;
    } else if (ch === '/') {
      acc += 3n;
    } else if (ch >= '0' && ch <= '9') {
      acc += BigInt(ch.charCodeAt(0) - 48 + 4);
    } else if (ch >= 'A' && ch <= 'Z') {
      acc += BigInt(ch.charCodeAt(0) - 65 + 14);
    } else {
      throw new RobustoCodecError(`Unsupported character "${ch}" in ROBUSTO call sign`);
    }
  }
  if (acc <= 0n || acc >= 262144000000000n) {
    throw new RobustoCodecError('ROBUSTO call sign out of valid base-40 range');
  }
  return acc;
}

export const ROBUSTO_WASM_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // WASM magic
  0x01, 0x00, 0x00, 0x00, // WASM version 1
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section: () -> ()
  0x03, 0x02, 0x01, 0x00, // function section: func 0 -> type 0
  0x0a, 0x17, 0x01, 0x15, 0x00, // code section: 1 body, 21 bytes, 0 locals
  0xfd, 0x0c, // v128.const
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x1a, // drop
  0x0b, // end
]);

type WasmCacheKey = 'encoder:simd' | 'encoder:scalar' | 'decoder:simd' | 'decoder:scalar';

let cachedSimdSupportPromise: Promise<boolean> | null = null;
const cachedWasmModules = new Map<WasmCacheKey, Promise<WebAssembly.Module>>();

export function resetRobustoWasmCachesForTests(): void {
  cachedSimdSupportPromise = null;
  cachedWasmModules.clear();
}

export async function detectWasmSimd128(
  options: { readonly forceRefresh?: boolean } = {},
): Promise<boolean> {
  if (!options.forceRefresh && cachedSimdSupportPromise) {
    return cachedSimdSupportPromise;
  }
  const probe = (async () => {
    try {
      if (typeof WebAssembly !== 'object' || typeof WebAssembly.validate !== 'function') {
        return false;
      }
      if (!WebAssembly.validate(ROBUSTO_WASM_SIMD_PROBE)) {
        return false;
      }
      await WebAssembly.compile(ROBUSTO_WASM_SIMD_PROBE);
      return true;
    } catch {
      return false;
    }
  })();
  cachedSimdSupportPromise = probe;
  return probe;
}

export function getRobustoWasmFilename(kind: 'encoder' | 'decoder', useSimd: boolean): string {
  if (kind === 'encoder') {
    return useSimd ? 'robusto-encoder.wasm' : 'robusto-encoder-scalar.wasm';
  }
  return useSimd ? 'robusto-decoder.wasm' : 'robusto-decoder-scalar.wasm';
}

export function resolveRobustoWasmUrl(
  filename: string,
  baseUrlOverride?: string,
  locationHrefOverride?: string,
): string {
  const envBaseUrl =
    typeof import.meta !== 'undefined' &&
    typeof import.meta.env !== 'undefined' &&
    typeof import.meta.env.BASE_URL === 'string' &&
    import.meta.env.BASE_URL.length > 0
      ? import.meta.env.BASE_URL
      : '/';
  const rawBase =
    typeof baseUrlOverride === 'string' && baseUrlOverride.length > 0
      ? baseUrlOverride
      : envBaseUrl;
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const baseHref =
    locationHrefOverride ??
    (typeof self !== 'undefined' && typeof self.location?.href === 'string'
      ? self.location.href
      : 'http://localhost/');
  const base = new URL(normalizedBase, baseHref);
  return new URL(`wasm/${filename}`, base).toString();
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions === 'object' &&
    process.versions !== null &&
    typeof process.versions.node === 'string'
  );
}

async function compileWasmModule(
  kind: 'encoder' | 'decoder',
  useSimd: boolean,
): Promise<WebAssembly.Module> {
  const filename = getRobustoWasmFilename(kind, useSimd);

  if (isNodeRuntime()) {
    const fsSpecifier = 'node:fs/promises';
    const pathSpecifier = 'node:path';
    const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
      readFile: (p: string) => Promise<Uint8Array>;
    };
    const pathMod = (await import(/* @vite-ignore */ pathSpecifier)) as {
      resolve: (...parts: string[]) => string;
    };
    const wasmPath = pathMod.resolve(process.cwd(), 'public', 'wasm', filename);
    const bytes = await fsMod.readFile(wasmPath);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return WebAssembly.compile(copy.buffer);
  }

  const url = resolveRobustoWasmUrl(filename);
  const response = await fetch(url);
  if (!response.ok) {
    throw new RobustoCodecError(`Failed to fetch ${url} (HTTP ${response.status})`);
  }
  const buffer = await response.arrayBuffer();
  return WebAssembly.compile(buffer);
}

export async function getRobustoWasmModule(
  kind: 'encoder' | 'decoder',
  options: { readonly simd?: boolean } = {},
): Promise<WebAssembly.Module> {
  const useSimd = options.simd ?? (await detectWasmSimd128());
  const key: WasmCacheKey = `${kind}:${useSimd ? 'simd' : 'scalar'}`;
  const existing = cachedWasmModules.get(key);
  if (existing) {
    return existing;
  }

  const pending = compileWasmModule(kind, useSimd).catch(async (err) => {
    cachedWasmModules.delete(key);
    const isCompileError =
      (typeof WebAssembly.CompileError === 'function' && err instanceof WebAssembly.CompileError) ||
      (err instanceof Error && err.name === 'CompileError');
    if (useSimd && options.simd === undefined && isCompileError) {
      return getRobustoWasmModule(kind, { simd: false });
    }
    throw err;
  });
  cachedWasmModules.set(key, pending);
  return pending;
}

export interface RobustoCodecOptions {
  readonly profileId?: RadioProfileId;
  readonly hardwareSampleRate?: number;
  readonly mode?: 'tx-and-rx' | 'tx-only' | 'rx-only';
  readonly callSign?: string;
  readonly useSimd?: boolean;
  readonly encoderModule?: WebAssembly.Module;
  readonly decoderModule?: WebAssembly.Module;
}

/**
 * Freestanding 0BSD ROBUSTO COFDM TX/RX codec wrapper.
 * - Uses 8-byte Layer-2 exact-length framing (0x53 0x52 magic + ver/pktType + msgId + exactByteLen + crc8)
 *   to guarantee trailing 0x00 padding from COFDM frames is always stripped before chunker/AES-GCM.
 * - Stripped decoder linear memory stays < 10 MB (9.44 MB).
 * - TX runs natively at 48,000 Hz and resamples via windowed-sinc FIR when hardware rate differs.
 */
export class RobustoCodec {
  private profileId: RadioProfileId;
  private hardwareSampleRate: number;
  private readonly mode: 'tx-and-rx' | 'tx-only' | 'rx-only';
  private readonly callSignBigInt: bigint;

  private encoder: RobustoEncoderExports | null = null;
  private decoder: RobustoDecoderExports | null = null;
  private rxResampler48: StreamingSincResampler | null = null;
  private rxResampleBuf = new Float32Array(8192);
  private rxResampleLen = 0;

  private totalRxSamples48k = 0;
  private syncStartedSample48k = -1;
  private failedWithoutDecodeInBlock = false;
  private lastDecodedSnrDb: number | null = null;
  private disposed = false;

  private constructor(
    options: RobustoCodecOptions,
    encoder: RobustoEncoderExports | null,
    decoder: RobustoDecoderExports | null,
  ) {
    this.profileId = options.profileId ?? RadioProfileId.TURBO_OFDM;
    this.hardwareSampleRate = options.hardwareSampleRate ?? DEFAULT_HARDWARE_SAMPLE_RATE;
    this.mode = options.mode ?? 'tx-and-rx';
    this.callSignBigInt = encodeRobustoBase40Callsign(options.callSign ?? ROBUSTO_DEFAULT_CALLSIGN);
    this.encoder = encoder;
    this.decoder = decoder;

    if (!Number.isFinite(this.hardwareSampleRate) || this.hardwareSampleRate <= 0) {
      throw new RobustoCodecError('hardwareSampleRate must be positive');
    }
    this.rxResampler48 =
      this.hardwareSampleRate !== ROBUSTO_SAMPLE_RATE && this.decoder !== null
        ? new StreamingSincResampler(this.hardwareSampleRate, ROBUSTO_SAMPLE_RATE)
        : null;
  }

  static async create(options: RobustoCodecOptions = {}): Promise<RobustoCodec> {
    const mode = options.mode ?? 'tx-and-rx';
    const profileId = options.profileId ?? RadioProfileId.TURBO_OFDM;
    if (!isRobustoProfile(profileId)) {
      throw new RobustoCodecError(`Unsupported ROBUSTO RadioProfileId: ${String(profileId)}`);
    }

    let encoder: RobustoEncoderExports | null = null;
    let decoder: RobustoDecoderExports | null = null;

    const wasmOpts = options.useSimd !== undefined ? { simd: options.useSimd } : {};

    if (mode === 'tx-and-rx' || mode === 'tx-only') {
      const encMod = options.encoderModule ?? (await getRobustoWasmModule('encoder', wasmOpts));
      const encInst = await WebAssembly.instantiate(encMod);
      const exports = encInst.exports as unknown as RobustoEncoderExports;
      exports.__wasm_call_ctors();
      encoder = exports;
    }

    if (mode === 'tx-and-rx' || mode === 'rx-only') {
      const decMod = options.decoderModule ?? (await getRobustoWasmModule('decoder', wasmOpts));
      const decInst = await WebAssembly.instantiate(decMod);
      const exports = decInst.exports as unknown as RobustoDecoderExports;
      exports.__wasm_call_ctors();
      if (exports.memory.buffer.byteLength >= ROBUSTO_DECODER_MAX_LINEAR_MEM_BYTES) {
        throw new RobustoCodecError(
          `ROBUSTO decoder linear memory (${exports.memory.buffer.byteLength} B) exceeds 10 MiB limit`,
        );
      }
      decoder = exports;
    }

    return new RobustoCodec(options, encoder, decoder);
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

  get isBusy(): boolean {
    return this.decoder !== null && !this.disposed ? this.decoder.busy() !== 0 : false;
  }

  get decoderLinearMemoryBytes(): number {
    return this.decoder ? this.decoder.memory.buffer.byteLength : 0;
  }

  get encoderLinearMemoryBytes(): number {
    return this.encoder ? this.encoder.memory.buffer.byteLength : 0;
  }

  get lastSnrDb(): number | null {
    return this.lastDecodedSnrDb;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new RobustoCodecError('RobustoCodec has been disposed');
    }
  }

  reconfigure(profileId: RadioProfileId, hardwareSampleRate = this.hardwareSampleRate): void {
    this.assertNotDisposed();
    if (!isRobustoProfile(profileId)) {
      throw new RobustoCodecError(`Unsupported ROBUSTO RadioProfileId: ${String(profileId)}`);
    }
    if (!Number.isFinite(hardwareSampleRate) || hardwareSampleRate <= 0) {
      throw new RobustoCodecError('hardwareSampleRate must be positive');
    }
    this.profileId = profileId;
    if (hardwareSampleRate !== this.hardwareSampleRate) {
      this.hardwareSampleRate = hardwareSampleRate;
      this.rxResampler48 =
        this.hardwareSampleRate !== ROBUSTO_SAMPLE_RATE && this.decoder !== null
          ? new StreamingSincResampler(this.hardwareSampleRate, ROBUSTO_SAMPLE_RATE)
          : null;
      this.rxResampleLen = 0;
      this.totalRxSamples48k = 0;
      this.syncStartedSample48k = -1;
      this.failedWithoutDecodeInBlock = false;
      this.lastDecodedSnrDb = null;
      this.decoder?.reset_decoder();
    }
  }

  /**
   * Encodes an application Layer-2 frame (5B chunker header + data/control payload, 5..3576 B)
   * wrapped inside the 8-byte ROBUSTO exact-length framing header into Float32Array PCM.
   */
  encodeChunk(
    frameBytes: Uint8Array,
    options: { readonly tailSilenceMs?: number; readonly profileId?: RadioProfileId } = {},
  ): EncodedChunkWaveform {
    this.assertNotDisposed();
    if (!this.encoder) {
      throw new RobustoCodecError('ROBUSTO TX encoder not initialized in rx-only mode');
    }
    if (frameBytes.length < CHUNK_HEADER_SIZE || frameBytes.length > ROBUSTO_MAX_FRAME) {
      throw new RobustoCodecError(
        `ROBUSTO frame length (${frameBytes.length}) must be within ${CHUNK_HEADER_SIZE}..${ROBUSTO_MAX_FRAME} bytes`,
      );
    }

    const activeProfile = options.profileId ?? this.profileId;
    if (!isRobustoProfile(activeProfile)) {
      throw new RobustoCodecError(`Unsupported ROBUSTO RadioProfileId: ${String(activeProfile)}`);
    }

    const headerView = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
    const msgId = headerView.getUint16(0, false);
    const { pktType } = unpackFlagsCrc6(headerView.getUint8(4));
    const l2Frame = packRobustoL2Frame(frameBytes, msgId, pktType);
    const modeSel = pickRobustoModeForFrame(frameBytes.length, activeProfile);

    const enc = this.encoder;
    const chunks: Float32Array[] = [];
    const takeAudio = (sampleCount: number) => {
      if (sampleCount > 0) {
        chunks.push(
          new Float32Array(enc.memory.buffer, enc.audio.value, sampleCount).slice(),
        );
      }
    };

    const startSamples = enc.start(modeSel.operMode);
    if (startSamples < 0) {
      throw new RobustoCodecError(`ROBUSTO encoder rejected mode ${modeSel.operMode}`);
    }
    takeAudio(startSamples);

    const payloadMem = new Uint8Array(enc.memory.buffer, enc.payload.value, l2Frame.length);
    payloadMem.set(l2Frame);
    if (enc.begin(l2Frame.length, this.callSignBigInt) < 0) {
      throw new RobustoCodecError(`ROBUSTO encoder begin() failed for ${l2Frame.length} B`);
    }

    let nextSamples: number;
    while ((nextSamples = enc.next()) > 0) {
      takeAudio(nextSamples);
    }
    takeAudio(enc.stop());

    let total48k = 0;
    for (const c of chunks) total48k += c.length;
    const nativePcm = new Float32Array(total48k);
    let writeOff = 0;
    for (const c of chunks) {
      nativePcm.set(c, writeOff);
      writeOff += c.length;
    }

    const framePcm =
      this.hardwareSampleRate !== ROBUSTO_SAMPLE_RATE
        ? resamplePcmWindowedSinc(nativePcm, ROBUSTO_SAMPLE_RATE, this.hardwareSampleRate)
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
      estimate: estimateFrameDuration(frameBytes.length, activeProfile),
    };
  }

  /**
   * Feeds 48,000 Hz samples directly into the ROBUSTO COFDM WASM decoder, returning unwrapped
   * exact-length frames (trailing 0x00 padding stripped via 8-byte Layer-2 header).
   */
  decode48kSamplesWithMeta(samples48k: Float32Array): UniversalDecodeResult {
    this.assertNotDisposed();
    if (!this.decoder) {
      throw new RobustoCodecError('ROBUSTO RX decoder not initialized in tx-only mode');
    }

    this.failedWithoutDecodeInBlock = false;
    let decodedValidFrameInBlock = false;
    const frames: Uint8Array[] = [];
    const decodedProfiles: RadioProfileId[] = [];

    if (samples48k.length === 0) {
      return {
        frames,
        decodedProfiles,
        rxStatus: this.buildRxStatus(),
      };
    }

    const dec = this.decoder;
    const maxBlock = Math.min(dec.extended_len(), ROBUSTO_EXTENDED_SYMBOL_SAMPLES);

    for (let pos = 0; pos < samples48k.length; pos += maxBlock) {
      const count = Math.min(maxBlock, samples48k.length - pos);
      const sampleView = new Float32Array(dec.memory.buffer, dec.samples.value, count);
      sampleView.set(samples48k.subarray(pos, pos + count));

      let offset = 0;
      while (offset < count) {
        const used = dec.feed(offset, count - offset);
        if (used <= 0) break;
        offset += used;

        const ev = dec.events();
        if ((ev & ROBUSTO_EVENT_FOUND_SYNC) !== 0) {
          this.syncStartedSample48k = this.totalRxSamples48k + pos + offset;
        }

        if ((ev & ROBUSTO_EVENT_DECODED_FRAME) !== 0) {
          this.syncStartedSample48k = -1;
          const payloadLen = dec.payload_length();
          if (payloadLen >= ROBUSTO_L2_HEADER_SIZE + 1) {
            const rawCopy = new Uint8Array(
              dec.memory.buffer,
              dec.payload.value,
              payloadLen,
            ).slice();
            try {
              const unpacked = unpackRobustoL2Frame(rawCopy);
              if (unpacked.payload.length >= CHUNK_HEADER_SIZE) {
                const innerView = new DataView(
                  unpacked.payload.buffer,
                  unpacked.payload.byteOffset,
                  unpacked.payload.byteLength,
                );
                const innerMsgId = innerView.getUint16(0, false);
                const { pktType: innerPktType } = unpackFlagsCrc6(innerView.getUint8(4));
                if (innerMsgId !== unpacked.msgId || innerPktType !== unpacked.pktType) {
                  throw new RobustoFramingError(
                    'INVALID_HEADER',
                    `ROBUSTO L2 header mismatch with inner 5B header (L2 msgId=${unpacked.msgId}/pktType=${unpacked.pktType}, inner msgId=${innerMsgId}/pktType=${innerPktType})`,
                  );
                }
              }
              frames.push(unpacked.payload);
              decodedProfiles.push(
                dec.mod_bits() >= 4 ? RadioProfileId.TURBO_K1 : RadioProfileId.TURBO_OFDM,
              );
              decodedValidFrameInBlock = true;
              this.failedWithoutDecodeInBlock = false;
            } catch (err) {
              if (!(err instanceof RobustoFramingError)) {
                throw err;
              }
              if (!decodedValidFrameInBlock) {
                this.failedWithoutDecodeInBlock = true;
              }
            }
          } else if (!decodedValidFrameInBlock) {
            this.failedWithoutDecodeInBlock = true;
          }
          const statsView = new Float32Array(dec.memory.buffer, dec.stats.value, 9);
          if (Number.isFinite(statsView[7])) {
            this.lastDecodedSnrDb = statsView[7]!;
          }
        } else if (
          (ev &
            (ROBUSTO_EVENT_PREAMBLE_ERROR |
              ROBUSTO_EVENT_PAYLOAD_ERROR |
              ROBUSTO_EVENT_UNSUPPORTED_CALL)) !==
          0
        ) {
          this.syncStartedSample48k = -1;
          if (!decodedValidFrameInBlock) {
            this.failedWithoutDecodeInBlock = true;
          }
        }
      }
    }

    this.totalRxSamples48k += samples48k.length;
    return {
      frames,
      decodedProfiles,
      rxStatus: this.buildRxStatus(),
    };
  }

  /**
   * Feeds hardware-rate samples (resampling to 48,000 Hz automatically when hardwareSampleRate != 48,000 Hz).
   */
  decodeSamplesWithMeta(samples: Float32Array): UniversalDecodeResult {
    this.assertNotDisposed();
    if (!this.decoder) {
      throw new RobustoCodecError('ROBUSTO RX decoder not initialized in tx-only mode');
    }
    if (samples.length === 0) {
      return this.decode48kSamplesWithMeta(samples);
    }
    if (!this.rxResampler48) {
      return this.decode48kSamplesWithMeta(samples);
    }

    const r48 = this.rxResampler48.processInto(samples, this.rxResampleBuf, this.rxResampleLen);
    this.rxResampleBuf = r48.buf;
    this.rxResampleLen = r48.len;
    if (this.rxResampleLen === 0) {
      return {
        frames: [],
        decodedProfiles: [],
        rxStatus: this.buildRxStatus(),
      };
    }

    const ready = this.rxResampleBuf.subarray(0, this.rxResampleLen);
    const result = this.decode48kSamplesWithMeta(ready);
    this.rxResampleLen = 0;
    return result;
  }

  decodeSamples(samples: Float32Array): Uint8Array[] {
    return this.decodeSamplesWithMeta(samples).frames;
  }

  /**
   * Flushes pending ROBUSTO COFDM symbols by feeding trailing silence and draining busy()
   * up to a bounded 5,000 ms (5.0 s) cap so truncated 4.373 s TURBO_K1 frames drain cleanly.
   */
  flushRxSilenceWithMeta(durationMs = 500): UniversalDecodeResult {
    this.assertNotDisposed();
    if (!this.decoder) {
      return { frames: [], decodedProfiles: [], rxStatus: this.buildRxStatus() };
    }

    const frames: Uint8Array[] = [];
    const decodedProfiles: RadioProfileId[] = [];
    const silenceBlock = generateSilence(ROBUSTO_SAMPLE_RATE, Math.max(0, durationMs));
    const initial = this.decode48kSamplesWithMeta(silenceBlock);
    frames.push(...initial.frames);
    decodedProfiles.push(...initial.decodedProfiles);
    let hadFailure = this.failedWithoutDecodeInBlock;

    const drainBlock = new Float32Array(2048);
    let maxDrainSamples = ROBUSTO_SAMPLE_RATE * 5;
    while (this.decoder.busy() !== 0 && maxDrainSamples > 0) {
      const step = this.decode48kSamplesWithMeta(drainBlock);
      frames.push(...step.frames);
      decodedProfiles.push(...step.decodedProfiles);
      if (this.failedWithoutDecodeInBlock) {
        hadFailure = true;
      }
      maxDrainSamples -= drainBlock.length;
    }

    this.failedWithoutDecodeInBlock = frames.length === 0 && hadFailure;

    return {
      frames,
      decodedProfiles,
      rxStatus: this.buildRxStatus(),
    };
  }

  flushRxSilence(durationMs = 500): Uint8Array[] {
    return this.flushRxSilenceWithMeta(durationMs).frames;
  }

  private buildRxStatus(): UniversalRxStatus {
    const busyNow = this.decoder !== null && this.decoder.busy() !== 0;
    const syncing =
      busyNow &&
      (this.syncStartedSample48k < 0 ||
        this.totalRxSamples48k - this.syncStartedSample48k >= ROBUSTO_RX_SYNC_ANNOUNCE_SAMPLES);
    return {
      syncing,
      statusMessage: syncing ? 'Syncing incoming RF frame...' : null,
      activeSlots: [],
      suppressedFalseAlarms: 0,
      failedWithoutDecode: this.failedWithoutDecodeInBlock && !busyNow,
    };
  }

  resetRxBuffer(): void {
    this.rxResampler48?.reset();
    this.rxResampleLen = 0;
    this.totalRxSamples48k = 0;
    this.syncStartedSample48k = -1;
    this.failedWithoutDecodeInBlock = false;
    this.lastDecodedSnrDb = null;
    this.decoder?.reset_decoder();
  }

  dispose(): void {
    if (this.disposed) return;
    this.encoder = null;
    this.decoder = null;
    this.rxResampler48 = null;
    this.rxResampleLen = 0;
    this.disposed = true;
  }
}
