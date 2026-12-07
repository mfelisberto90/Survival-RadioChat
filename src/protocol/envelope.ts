import { MAX_PLAINTEXT_ENVELOPE_SIZE } from './constants.js';

export const ENVELOPE_V0_HEADER_SIZE = 7;
export const ENVELOPE_IMAGE_HEADER_SIZE = 7;
export const ENVELOPE_HEADER_SIZE = 5; // v1 text-only header (omits TEXT_BYTE_LEN)

export const FLAG_HAS_TEXT = 0x01;
export const FLAG_HAS_IMAGE = 0x02;
export const IMAGE_FORMAT_SHIFT = 2;
export const IMAGE_FORMAT_MASK = 0x03;
export const FLAG_TEXT_DEFLATE = 0x10;
export const FLAG_ENVELOPE_V1 = 0x20;
const VERSION_MASK = 0xe0;

export const MAX_IMAGE_DIMENSION = 2048;
export const MAX_IMAGE_RGBA_BYTES = 16 * 1024 * 1024; // 16 MB
export const MAX_WEBP_ANMF_FRAMES = 64;

export const ImageFormat = {
  NONE: 0,
  WEBP: 1,
  JPEG: 2,
} as const;

export type ImageFormat = (typeof ImageFormat)[keyof typeof ImageFormat];

export interface PlaintextMessage {
  readonly text: string;
  readonly unixTimeSec: number;
  readonly imageFormat: ImageFormat;
  readonly imageBytes: Uint8Array;
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}

export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return ImageFormat.WEBP;
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ImageFormat.JPEG;
  }
  return ImageFormat.NONE;
}

function assertValidImageDimensions(width: number, height: number): ImageDimensions {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    throw new EnvelopeError(
      `Image dimensions ${width}x${height} outside allowed 1..${MAX_IMAGE_DIMENSION} px range`,
    );
  }
  if (width * height * 4 > MAX_IMAGE_RGBA_BYTES) {
    throw new EnvelopeError(
      `Image RGBA footprint (${width * height * 4} B) exceeds ${MAX_IMAGE_RGBA_BYTES} B limit`,
    );
  }
  return { width, height };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseWebpVp8Dimensions(bytes: Uint8Array, dataOff: number, chunkSize: number): ImageDimensions {
  if (chunkSize < 10) {
    throw new EnvelopeError('Truncated WebP VP8 chunk header');
  }
  const frameTag0 = bytes[dataOff]!;
  if ((frameTag0 & 0x01) !== 0) {
    throw new EnvelopeError('WebP VP8 frame is not a keyframe');
  }
  if (
    bytes[dataOff + 3] !== 0x9d ||
    bytes[dataOff + 4] !== 0x01 ||
    bytes[dataOff + 5] !== 0x2a
  ) {
    throw new EnvelopeError('Invalid WebP VP8 keyframe start code');
  }
  const width = (bytes[dataOff + 6]! | (bytes[dataOff + 7]! << 8)) & 0x3fff;
  const height = (bytes[dataOff + 8]! | (bytes[dataOff + 9]! << 8)) & 0x3fff;
  return assertValidImageDimensions(width, height);
}

function parseWebpVp8lDimensions(bytes: Uint8Array, dataOff: number, chunkSize: number): ImageDimensions {
  if (chunkSize < 5 || bytes[dataOff] !== 0x2f) {
    throw new EnvelopeError('Invalid or truncated WebP VP8L header');
  }
  const bits =
    (bytes[dataOff + 1]! |
      (bytes[dataOff + 2]! << 8) |
      (bytes[dataOff + 3]! << 16) |
      (bytes[dataOff + 4]! << 24)) >>>
    0;
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  return assertValidImageDimensions(width, height);
}

function isWebpFourCc(
  bytes: Uint8Array,
  offset: number,
  a: number,
  b: number,
  c: number,
  d: number,
): boolean {
  return (
    bytes[offset] === a &&
    bytes[offset + 1] === b &&
    bytes[offset + 2] === c &&
    bytes[offset + 3] === d
  );
}

/**
 * Header-only WebP (VP8, VP8L, VP8X, ANMF) and JPEG (SOF0..SOF15) dimension parser & validator.
 * Rejects decompression bombs (> 2048px, > 16 MB RGBA, or > 64 ANMF frames) before decoding/rendering.
 */
export function parseAndValidateImageDimensions(
  bytes: Uint8Array,
  declaredFormat?: ImageFormat,
): ImageDimensions {
  const format = declaredFormat ?? detectImageFormat(bytes);

  if (format === ImageFormat.WEBP) {
    if (detectImageFormat(bytes) !== ImageFormat.WEBP) {
      throw new EnvelopeError('Invalid WebP magic header');
    }
    const riffSize =
      (bytes[4]! | (bytes[5]! << 8) | (bytes[6]! << 16) | (bytes[7]! << 24)) >>> 0;
    if (riffSize < 4 || riffSize !== bytes.length - 8) {
      throw new EnvelopeError('Inconsistent WebP RIFF container size');
    }

    let offset = 12;
    let firstValidated: ImageDimensions | null = null;
    let vp8xHasAnimationFlag = false;
    let anmfCount = 0;
    let totalAnmfRgbaBytes = 0;

    while (offset + 8 <= bytes.length) {
      const chunkSize =
        (bytes[offset + 4]! |
          (bytes[offset + 5]! << 8) |
          (bytes[offset + 6]! << 16) |
          (bytes[offset + 7]! << 24)) >>>
        0;
      const dataOff = offset + 8;
      if (chunkSize > bytes.length - dataOff) {
        throw new EnvelopeError('Truncated WebP RIFF chunk');
      }

      if (isWebpFourCc(bytes, offset, 0x56, 0x50, 0x38, 0x20)) {
        // "VP8 " (lossy keyframe)
        firstValidated ??= parseWebpVp8Dimensions(bytes, dataOff, chunkSize);
      } else if (isWebpFourCc(bytes, offset, 0x56, 0x50, 0x38, 0x4c)) {
        // "VP8L" (lossless)
        firstValidated ??= parseWebpVp8lDimensions(bytes, dataOff, chunkSize);
      } else if (isWebpFourCc(bytes, offset, 0x56, 0x50, 0x38, 0x58)) {
        // "VP8X" (extended canvas)
        if (chunkSize < 10) {
          throw new EnvelopeError('Truncated WebP VP8X header');
        }
        vp8xHasAnimationFlag = (bytes[dataOff]! & 0x02) !== 0;
        const width =
          ((bytes[dataOff + 4]! | (bytes[dataOff + 5]! << 8) | (bytes[dataOff + 6]! << 16)) >>>
            0) +
          1;
        const height =
          ((bytes[dataOff + 7]! | (bytes[dataOff + 8]! << 8) | (bytes[dataOff + 9]! << 16)) >>>
            0) +
          1;
        firstValidated ??= assertValidImageDimensions(width, height);
      } else if (isWebpFourCc(bytes, offset, 0x41, 0x4e, 0x4d, 0x46)) {
        // "ANMF" (animation frame)
        if (chunkSize < 16) {
          throw new EnvelopeError('Truncated WebP ANMF chunk header');
        }
        anmfCount++;
        if (anmfCount > MAX_WEBP_ANMF_FRAMES) {
          throw new EnvelopeError(
            `WebP ANMF frame count exceeds maximum ${MAX_WEBP_ANMF_FRAMES} frames`,
          );
        }
        const frameWidth =
          ((bytes[dataOff + 6]! |
            (bytes[dataOff + 7]! << 8) |
            (bytes[dataOff + 8]! << 16)) >>>
            0) +
          1;
        const frameHeight =
          ((bytes[dataOff + 9]! |
            (bytes[dataOff + 10]! << 8) |
            (bytes[dataOff + 11]! << 16)) >>>
            0) +
          1;
        const frameDims = assertValidImageDimensions(frameWidth, frameHeight);
        totalAnmfRgbaBytes += frameDims.width * frameDims.height * 4;
        if (totalAnmfRgbaBytes > MAX_IMAGE_RGBA_BYTES) {
          throw new EnvelopeError(
            `WebP animated frame RGBA footprint (${totalAnmfRgbaBytes} B) exceeds ${MAX_IMAGE_RGBA_BYTES} B limit`,
          );
        }

        const anmfEnd = dataOff + chunkSize;
        let subOff = dataOff + 16;
        let sawFrameBitstream = false;
        while (subOff + 8 <= anmfEnd) {
          const subSize =
            (bytes[subOff + 4]! |
              (bytes[subOff + 5]! << 8) |
              (bytes[subOff + 6]! << 16) |
              (bytes[subOff + 7]! << 24)) >>>
            0;
          const subDataOff = subOff + 8;
          if (subSize > anmfEnd - subDataOff) {
            throw new EnvelopeError('Truncated WebP ANMF nested chunk');
          }
          if (isWebpFourCc(bytes, subOff, 0x56, 0x50, 0x38, 0x20)) {
            parseWebpVp8Dimensions(bytes, subDataOff, subSize);
            sawFrameBitstream = true;
          } else if (isWebpFourCc(bytes, subOff, 0x56, 0x50, 0x38, 0x4c)) {
            parseWebpVp8lDimensions(bytes, subDataOff, subSize);
            sawFrameBitstream = true;
          } else if (isWebpFourCc(bytes, subOff, 0x41, 0x4c, 0x50, 0x48)) {
            if (subSize < 1) {
              throw new EnvelopeError('Truncated WebP ALPH sub-chunk');
            }
          }
          const subPadded = subSize + (subSize & 1);
          if (subPadded > anmfEnd - subDataOff) {
            break;
          }
          subOff = subDataOff + subPadded;
        }
        if (!sawFrameBitstream) {
          throw new EnvelopeError('WebP ANMF chunk missing nested VP8/VP8L frame bitstream');
        }
        firstValidated ??= frameDims;
      }

      const paddedSize = chunkSize + (chunkSize & 1);
      if (paddedSize > bytes.length - dataOff) {
        // Last odd-sized chunk may omit trailing padding byte in some encoders, or stop cleanly
        offset = dataOff + chunkSize;
        break;
      }
      offset = dataOff + paddedSize;
    }

    if (vp8xHasAnimationFlag && anmfCount === 0) {
      throw new EnvelopeError('WebP VP8X animation flag set without ANMF frames');
    }
    if (!firstValidated) {
      throw new EnvelopeError('WebP image missing VP8/VP8L/VP8X/ANMF dimension header');
    }
    return firstValidated;
  }

  if (format === ImageFormat.JPEG) {
    if (detectImageFormat(bytes) !== ImageFormat.JPEG) {
      throw new EnvelopeError('Invalid JPEG SOI header');
    }
    let offset = 2;
    let firstValidated: ImageDimensions | null = null;

    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        throw new EnvelopeError('Invalid JPEG marker alignment');
      }
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset++;
      }
      if (offset >= bytes.length) {
        throw new EnvelopeError('Truncated JPEG marker');
      }
      const marker = bytes[offset++]!;
      if (marker === 0x00 || marker === 0xd8) {
        throw new EnvelopeError('Invalid JPEG marker inside header');
      }
      if (marker === 0xd9) {
        // EOI reached
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > bytes.length) {
        throw new EnvelopeError('Truncated JPEG segment length');
      }
      const segLen = ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
      if (segLen < 2 || offset + segLen > bytes.length) {
        throw new EnvelopeError('Invalid or truncated JPEG segment');
      }
      if (marker === 0xda) {
        // SOS: skip scan header, then advance through entropy-coded data so any subsequent
        // hierarchical/progressive SOF frames or EOI are still inspected.
        offset += segLen;
        let hitEoi = false;
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xff) {
            offset++;
            continue;
          }
          const markerPos = offset;
          while (offset < bytes.length && bytes[offset] === 0xff) {
            offset++;
          }
          if (offset >= bytes.length) {
            break;
          }
          const next = bytes[offset++]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || (next >= 0x02 && next < 0xc0)) {
            continue;
          }
          if (next === 0xd9) {
            hitEoi = true;
            break;
          }
          // Valid marker following scan (e.g. SOF, DHT, SOS, APPn): rewind to 0xff for main loop
          offset = markerPos;
          break;
        }
        if (hitEoi) break;
        continue;
      }
      if (isJpegSofMarker(marker)) {
        if (segLen < 8) {
          throw new EnvelopeError('Truncated JPEG SOF frame header');
        }
        const numComponents = bytes[offset + 7]!;
        if (numComponents < 1 || segLen < 8 + 3 * numComponents) {
          throw new EnvelopeError('Invalid JPEG SOF component table length');
        }
        const height = ((bytes[offset + 3]! << 8) | bytes[offset + 4]!) >>> 0;
        const width = ((bytes[offset + 5]! << 8) | bytes[offset + 6]!) >>> 0;
        const dims = assertValidImageDimensions(width, height);
        firstValidated ??= dims;
      }
      offset += segLen;
    }

    if (!firstValidated) {
      throw new EnvelopeError('JPEG image missing SOF0..SOF15 dimension header');
    }
    return firstValidated;
  }

  throw new EnvelopeError('Unsupported image format for dimension validation');
}

async function tryDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') {
    return null;
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();

    let writeFailed = false;
    const writePromise = (async () => {
      try {
        await writer.write(toArrayBufferView(input));
        await writer.close();
      } catch {
        writeFailed = true;
      }
    })();

    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      await writePromise;
    }

    if (writeFailed) return null;

    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

async function inflateRawBounded(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new EnvelopeError('DecompressionStream deflate-raw is unavailable in this environment');
  }
  let ds: DecompressionStream;
  try {
    ds = new DecompressionStream('deflate-raw');
  } catch {
    throw new EnvelopeError('DecompressionStream deflate-raw is unavailable in this environment');
  }
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let writeError: unknown = null;
  let abortedForSize = false;
  const writePromise = (async () => {
    try {
      await writer.write(toArrayBufferView(compressed));
      await writer.close();
    } catch (err) {
      writeError = err;
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        abortedForSize = true;
        await reader.cancel('Decompressed payload exceeds MAX_PLAINTEXT_ENVELOPE_SIZE').catch(() => {});
        await writer.abort().catch(() => {});
        throw new EnvelopeError(
          `Decompressed text payload exceeds maximum ${maxBytes} B cap (zip bomb rejected)`,
        );
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    if (err instanceof EnvelopeError) throw err;
    throw new EnvelopeError('Invalid DEFLATE-raw text payload');
  } finally {
    await writePromise;
  }

  if (!abortedForSize && writeError) {
    throw new EnvelopeError('Invalid DEFLATE-raw text payload');
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Encodes a tactical message into a PlaintextPayload binary envelope:
 * - v1 text-only (5B header, default when HAS_IMAGE === 0):
 *     META_FLAGS(1B: 0x20 | flags) | UNIX_TIME(4B BE) | TEXT_PAYLOAD
 *   with opportunistic DEFLATE-raw (FLAG_TEXT_DEFLATE = 0x10) when smaller.
 * - v1 image / mixed (7B header):
 *     META_FLAGS(1B: 0x20 | flags) | UNIX_TIME(4B BE) | TEXT_BYTE_LEN(2B BE) | TEXT_PAYLOAD | IMAGE_BYTES
 * - v0 legacy (7B header, version: 0):
 *     META_FLAGS(1B: 0x00 | flags) | UNIX_TIME(4B BE) | TEXT_BYTE_LEN(2B BE) | TEXT_UTF8 | IMAGE_BYTES
 */
export async function encodeEnvelope(input: {
  readonly text?: string;
  readonly unixTimeSec?: number;
  readonly imageBytes?: Uint8Array;
  readonly imageFormat?: ImageFormat;
  readonly version?: 0 | 1;
  readonly compress?: boolean;
}): Promise<Uint8Array> {
  const text = input.text ?? '';
  const imageBytes = input.imageBytes ?? new Uint8Array(0);
  const unixTimeSec = input.unixTimeSec ?? Math.floor(Date.now() / 1000);
  const version: 0 | 1 = input.version ?? 1;
  const allowCompress = version === 1 && (input.compress ?? true);

  if (!Number.isInteger(unixTimeSec) || unixTimeSec < 0 || unixTimeSec > 0xffffffff) {
    throw new EnvelopeError('unixTimeSec must be an unsigned 32-bit integer');
  }

  const encoder = new TextEncoder();
  const rawTextBytes = encoder.encode(text);
  const hasText = rawTextBytes.length > 0;
  const hasImage = imageBytes.length > 0;

  if (!hasText && !hasImage) {
    throw new EnvelopeError('Envelope must contain non-empty text or image bytes');
  }
  if (rawTextBytes.length > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new EnvelopeError(
      `TEXT_UTF8 (${rawTextBytes.length} B) exceeds maximum ${MAX_PLAINTEXT_ENVELOPE_SIZE} B cap`,
    );
  }
  if (rawTextBytes.length + imageBytes.length > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new EnvelopeError(
      `Combined text (${rawTextBytes.length} B) + image (${imageBytes.length} B) exceeds maximum ${MAX_PLAINTEXT_ENVELOPE_SIZE} B cap`,
    );
  }

  let textPayload: Uint8Array = rawTextBytes;
  let textDeflated = false;
  if (hasText && allowCompress) {
    const deflated = await tryDeflateRaw(rawTextBytes);
    if (deflated && deflated.length > 0 && deflated.length < rawTextBytes.length) {
      textPayload = deflated;
      textDeflated = true;
    }
  }

  if (textPayload.length > 0xffff) {
    throw new EnvelopeError('TEXT_UTF8 exceeds uint16 maximum length');
  }

  let imageFormat: ImageFormat = ImageFormat.NONE;
  if (hasImage) {
    const detected = detectImageFormat(imageBytes);
    imageFormat = input.imageFormat ?? detected;
    if (imageFormat === ImageFormat.NONE) {
      throw new EnvelopeError('Unsupported or invalid image magic bytes (expected WebP or JPEG)');
    }
    if (detected !== imageFormat) {
      throw new EnvelopeError('Image bytes magic signature does not match declared imageFormat');
    }
    parseAndValidateImageDimensions(imageBytes, imageFormat);
  } else if (input.imageFormat !== undefined && input.imageFormat !== ImageFormat.NONE) {
    throw new EnvelopeError('imageFormat declared without imageBytes');
  }

  const headerSize =
    version === 1 && !hasImage ? ENVELOPE_HEADER_SIZE : ENVELOPE_V0_HEADER_SIZE;
  const totalSize = headerSize + textPayload.length + imageBytes.length;
  if (totalSize > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new EnvelopeError(
      `Envelope size (${totalSize} B) exceeds maximum ${MAX_PLAINTEXT_ENVELOPE_SIZE} B radio payload`,
    );
  }

  const out = new Uint8Array(totalSize);
  let metaFlags = version === 1 ? FLAG_ENVELOPE_V1 : 0;
  if (hasText) metaFlags |= FLAG_HAS_TEXT;
  if (hasImage) metaFlags |= FLAG_HAS_IMAGE;
  if (textDeflated) metaFlags |= FLAG_TEXT_DEFLATE;
  metaFlags |= (imageFormat & IMAGE_FORMAT_MASK) << IMAGE_FORMAT_SHIFT;

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, metaFlags);
  view.setUint32(1, unixTimeSec, false);
  if (headerSize === ENVELOPE_V0_HEADER_SIZE) {
    view.setUint16(5, textPayload.length, false);
  }
  out.set(textPayload, headerSize);
  out.set(imageBytes, headerSize + textPayload.length);
  return out;
}

/**
 * Decodes and strictly validates both v1 (5B text-only / 7B image, optional DEFLATE-raw)
 * and legacy v0 (7B header) PlaintextPayload envelopes, enforcing the 34,330 B zip-bomb cap
 * and header-only WebP/JPEG dimension bounds (1..2048 px, <= 16 MB RGBA).
 */
export async function decodeEnvelope(payload: Uint8Array): Promise<PlaintextMessage> {
  if (payload.length < ENVELOPE_HEADER_SIZE) {
    throw new EnvelopeError('Plaintext payload shorter than 5-byte envelope header');
  }

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const metaFlags = view.getUint8(0);
  const versionBits = metaFlags & VERSION_MASK;
  if (versionBits !== 0x00 && versionBits !== FLAG_ENVELOPE_V1) {
    throw new EnvelopeError('Unsupported envelope protocol version');
  }
  const isV1 = versionBits === FLAG_ENVELOPE_V1;

  const hasText = (metaFlags & FLAG_HAS_TEXT) !== 0;
  const hasImage = (metaFlags & FLAG_HAS_IMAGE) !== 0;
  const isDeflated = (metaFlags & FLAG_TEXT_DEFLATE) !== 0;
  const imageFormat = ((metaFlags >> IMAGE_FORMAT_SHIFT) & IMAGE_FORMAT_MASK) as ImageFormat;

  if (!hasText && !hasImage) {
    throw new EnvelopeError('Envelope flags indicate neither text nor image');
  }
  if (!hasText && isDeflated) {
    throw new EnvelopeError('FLAG_TEXT_DEFLATE cannot be set when HAS_TEXT flag is unset');
  }
  if (!isV1 && isDeflated) {
    throw new EnvelopeError('FLAG_TEXT_DEFLATE is not supported in v0 envelope');
  }

  const unixTimeSec = view.getUint32(1, false);
  const headerSize = isV1 && !hasImage ? ENVELOPE_HEADER_SIZE : ENVELOPE_V0_HEADER_SIZE;
  if (payload.length < headerSize) {
    throw new EnvelopeError(`Plaintext payload shorter than ${headerSize}-byte envelope header`);
  }

  let textByteLen: number;
  if (headerSize === ENVELOPE_HEADER_SIZE) {
    textByteLen = payload.length - headerSize;
    if (hasText && textByteLen === 0) {
      throw new EnvelopeError('Text payload cannot be empty when HAS_TEXT flag is set');
    }
  } else {
    textByteLen = view.getUint16(5, false);
    if (!hasText && textByteLen !== 0) {
      throw new EnvelopeError('TEXT_BYTE_LEN must be 0 when HAS_TEXT flag is unset');
    }
    if (hasText && textByteLen === 0) {
      throw new EnvelopeError('TEXT_BYTE_LEN cannot be 0 when HAS_TEXT flag is set');
    }
  }

  const textEnd = headerSize + textByteLen;
  if (textEnd > payload.length) {
    throw new EnvelopeError('TEXT_BYTE_LEN exceeds envelope payload bounds');
  }

  const imageBytesLen = payload.length - textEnd;
  const maxTextBytes = MAX_PLAINTEXT_ENVELOPE_SIZE - imageBytesLen;
  if (maxTextBytes < 0) {
    throw new EnvelopeError(
      `Envelope image bytes (${imageBytesLen} B) exceed maximum ${MAX_PLAINTEXT_ENVELOPE_SIZE} B cap`,
    );
  }

  const rawTextSlice = payload.subarray(headerSize, textEnd);
  let textBytesToDecode = rawTextSlice;
  if (hasText && isDeflated) {
    textBytesToDecode = await inflateRawBounded(rawTextSlice, maxTextBytes);
    if (textBytesToDecode.length === 0) {
      throw new EnvelopeError('Decompressed TEXT_UTF8 cannot be empty when HAS_TEXT flag is set');
    }
  }
  if (textBytesToDecode.length + imageBytesLen > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new EnvelopeError(
      `Decoded text + image (${textBytesToDecode.length + imageBytesLen} B) exceeds maximum ${MAX_PLAINTEXT_ENVELOPE_SIZE} B cap`,
    );
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    text = hasText ? decoder.decode(textBytesToDecode) : '';
  } catch {
    throw new EnvelopeError('Invalid UTF-8 sequence in TEXT_UTF8');
  }

  const imageBytes = payload.slice(textEnd);
  if (hasImage) {
    if (imageBytes.length === 0) {
      throw new EnvelopeError('HAS_IMAGE flag is set but IMAGE_BYTES is empty');
    }
    if (imageFormat !== ImageFormat.WEBP && imageFormat !== ImageFormat.JPEG) {
      throw new EnvelopeError('Invalid image format identifier in META_FLAGS');
    }
    if (detectImageFormat(imageBytes) !== imageFormat) {
      throw new EnvelopeError('IMAGE_BYTES magic bytes mismatch META_FLAGS format');
    }
    parseAndValidateImageDimensions(imageBytes, imageFormat);
  } else {
    if (imageFormat !== ImageFormat.NONE) {
      throw new EnvelopeError('Image format bits set while HAS_IMAGE flag is unset');
    }
    if (imageBytes.length !== 0) {
      throw new EnvelopeError('Unexpected trailing IMAGE_BYTES when HAS_IMAGE flag is unset');
    }
  }

  return {
    text,
    unixTimeSec,
    imageFormat,
    imageBytes,
  };
}
