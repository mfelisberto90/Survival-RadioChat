import { resamplePcmWindowedSinc } from './ggwave-codec.js';

export class WavFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavFileError';
  }
}

export interface ParsedWavPcm {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly sourceSampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly audioFormat: number;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

export const MIN_WAV_TARGET_SAMPLE_RATE = 8_000;
export const MAX_WAV_TARGET_SAMPLE_RATE = 192_000;

// Standard Microsoft WAVE_FORMAT_EXTENSIBLE SubFormat GUIDs (little-endian Data1/Data2/Data3 + Data4)
const KSDATAFORMAT_SUBTYPE_PCM_GUID = [
  0x01, 0x00, 0x00, 0x00,
  0x00, 0x00,
  0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
] as const;

const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID = [
  0x03, 0x00, 0x00, 0x00,
  0x00, 0x00,
  0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
] as const;

function matchesGuid(view: DataView, offset: number, expected: readonly number[]): boolean {
  for (let i = 0; i < 16; i++) {
    if (view.getUint8(offset + i) !== expected[i]) {
      return false;
    }
  }
  return true;
}

function readFourCc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/**
 * Encodes Float32Array mono (or interleaved stereo) PCM samples into a standard
 * 44-byte-header RIFF/WAVE 16-bit signed little-endian PCM file.
 */
export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate: number,
  numChannels = 1,
): Uint8Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new WavFileError('sampleRate must be a positive finite number');
  }
  if (numChannels !== 1 && numChannels !== 2) {
    throw new WavFileError('numChannels must be 1 (mono) or 2 (stereo)');
  }
  if (numChannels === 2 && samples.length % 2 !== 0) {
    throw new WavFileError('Stereo PCM sample length must be even');
  }

  const rateInt = Math.round(sampleRate);
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = rateInt * blockAlign;
  const dataByteLength = samples.length * bytesPerSample;
  const totalBytes = 44 + dataByteLength;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // RIFF header
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataByteLength, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"

  // fmt subchunk
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, rateInt, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bitsPerSample

  // data subchunk
  out.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataByteLength, true);

  let writeOffset = 44;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i]!;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const pcm16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(writeOffset, Math.max(-32768, Math.min(32767, pcm16)), true);
    writeOffset += 2;
  }

  return out;
}

/**
 * Parses a RIFF/WAVE file (PCM8, PCM16, PCM24, PCM32, IEEE float32/64, and
 * WAVE_FORMAT_EXTENSIBLE), downmixes multi-channel audio to mono Float32Array,
 * and optionally resamples cleanly to targetSampleRate via windowed-sinc FIR.
 */
export function parseWavPcm(wavBytes: Uint8Array, targetSampleRate?: number): ParsedWavPcm {
  if (wavBytes.byteLength < 44) {
    throw new WavFileError('WAV file too small (< 44 bytes)');
  }
  if (targetSampleRate !== undefined && (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0)) {
    throw new WavFileError('targetSampleRate must be a positive finite number');
  }

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  if (readFourCc(view, 0) !== 'RIFF' || readFourCc(view, 8) !== 'WAVE') {
    throw new WavFileError('Invalid RIFF/WAVE header');
  }

  let audioFormat = 0;
  let channels = 0;
  let sourceSampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let foundFmt = false;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= wavBytes.byteLength) {
    const chunkId = readFourCc(view, pos);
    const chunkSize = view.getUint32(pos + 4, true);
    const payloadOffset = pos + 8;

    if (payloadOffset + chunkSize > wavBytes.byteLength && chunkId !== 'data') {
      throw new WavFileError(`Truncated WAV chunk "${chunkId}"`);
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        throw new WavFileError('Invalid WAV fmt chunk (< 16 bytes)');
      }
      audioFormat = view.getUint16(payloadOffset, true);
      channels = view.getUint16(payloadOffset + 2, true);
      sourceSampleRate = view.getUint32(payloadOffset + 4, true);
      blockAlign = view.getUint16(payloadOffset + 12, true);
      bitsPerSample = view.getUint16(payloadOffset + 14, true);

      if (audioFormat === WAVE_FORMAT_EXTENSIBLE) {
        if (chunkSize < 40) {
          throw new WavFileError('Truncated WAVE_FORMAT_EXTENSIBLE fmt chunk');
        }
        const cbSize = view.getUint16(payloadOffset + 16, true);
        if (cbSize < 22) {
          throw new WavFileError(`Invalid WAVE_FORMAT_EXTENSIBLE cbSize (${cbSize}; expected >= 22)`);
        }
        const validBitsPerSample = view.getUint16(payloadOffset + 18, true);
        if (validBitsPerSample < 1 || validBitsPerSample > bitsPerSample) {
          throw new WavFileError(
            `Invalid WAVE_FORMAT_EXTENSIBLE wValidBitsPerSample (${validBitsPerSample}) for ${bitsPerSample}-bit container`,
          );
        }
        const subFormatOffset = payloadOffset + 24;
        if (matchesGuid(view, subFormatOffset, KSDATAFORMAT_SUBTYPE_PCM_GUID)) {
          audioFormat = WAVE_FORMAT_PCM;
        } else if (matchesGuid(view, subFormatOffset, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_GUID)) {
          audioFormat = WAVE_FORMAT_IEEE_FLOAT;
        } else {
          throw new WavFileError(
            'Unsupported WAVE_FORMAT_EXTENSIBLE SubFormat GUID; expected PCM or IEEE float',
          );
        }
      }
      foundFmt = true;
      if (dataOffset >= 0) {
        break;
      }
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataSize = Math.min(chunkSize, wavBytes.byteLength - payloadOffset);
      if (foundFmt) {
        break;
      }
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const nextPos = payloadOffset + paddedSize;
    if (nextPos <= pos) {
      break;
    }
    pos = nextPos;
  }

  if (!foundFmt || dataOffset < 0) {
    throw new WavFileError('WAV file missing required fmt or data subchunk');
  }
  if (channels < 1 || channels > 16) {
    throw new WavFileError(`Unsupported WAV channel count: ${channels}`);
  }
  if (sourceSampleRate < 4_000 || sourceSampleRate > 384_000) {
    throw new WavFileError(`Unsupported WAV sample rate: ${sourceSampleRate}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  if (!Number.isInteger(bytesPerSample) || bytesPerSample < 1) {
    throw new WavFileError(`Unsupported WAV bit depth: ${bitsPerSample}`);
  }
  const frameSize = blockAlign >= channels * bytesPerSample ? blockAlign : channels * bytesPerSample;
  const frameCount = Math.floor(dataSize / frameSize);
  const mono = new Float32Array(frameCount);

  if (audioFormat === WAVE_FORMAT_PCM) {
    if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
      throw new WavFileError(`Unsupported PCM bit depth: ${bitsPerSample}`);
    }
    for (let f = 0; f < frameCount; f++) {
      let acc = 0;
      const frameBase = dataOffset + f * frameSize;
      for (let ch = 0; ch < channels; ch++) {
        const off = frameBase + ch * bytesPerSample;
        let val = 0;
        if (bitsPerSample === 8) {
          val = (view.getUint8(off) - 128) / 128;
        } else if (bitsPerSample === 16) {
          val = view.getInt16(off, true) / 32768;
        } else if (bitsPerSample === 24) {
          const b0 = view.getUint8(off);
          const b1 = view.getUint8(off + 1);
          const b2 = view.getUint8(off + 2);
          let signed = b0 | (b1 << 8) | (b2 << 16);
          if ((signed & 0x800000) !== 0) {
            signed |= ~0xffffff;
          }
          val = signed / 8388608;
        } else {
          val = view.getInt32(off, true) / 2147483648;
        }
        acc += val;
      }
      mono[f] = acc / channels;
    }
  } else if (audioFormat === WAVE_FORMAT_IEEE_FLOAT) {
    if (bitsPerSample !== 32 && bitsPerSample !== 64) {
      throw new WavFileError(`Unsupported IEEE float bit depth: ${bitsPerSample}`);
    }
    for (let f = 0; f < frameCount; f++) {
      let acc = 0;
      const frameBase = dataOffset + f * frameSize;
      for (let ch = 0; ch < channels; ch++) {
        const off = frameBase + ch * bytesPerSample;
        const raw =
          bitsPerSample === 32 ? view.getFloat32(off, true) : view.getFloat64(off, true);
        acc += Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
      }
      mono[f] = acc / channels;
    }
  } else {
    throw new WavFileError(`Unsupported WAV audioFormat (${audioFormat}); expected PCM or IEEE float`);
  }

  const clampedTargetRate =
    targetSampleRate !== undefined
      ? Math.min(
          MAX_WAV_TARGET_SAMPLE_RATE,
          Math.max(MIN_WAV_TARGET_SAMPLE_RATE, Math.round(targetSampleRate)),
        )
      : undefined;
  const outSampleRate = clampedTargetRate ?? sourceSampleRate;
  const samples =
    outSampleRate !== sourceSampleRate
      ? resamplePcmWindowedSinc(mono, sourceSampleRate, outSampleRate)
      : mono;

  return {
    samples,
    sampleRate: outSampleRate,
    sourceSampleRate,
    channels,
    bitsPerSample,
    audioFormat,
  };
}
