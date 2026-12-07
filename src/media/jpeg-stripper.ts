export class JpegParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JpegParseError';
  }
}

export interface JpegStripResult {
  readonly bytes: Uint8Array;
  readonly strippedMarkerCodes: readonly number[];
  readonly strippedBytesCount: number;
  readonly preservedApp0: boolean;
}

const MARKER_PREFIX = 0xff;
const MARKER_SOI = 0xd8;
const MARKER_EOI = 0xd9;
const MARKER_SOS = 0xda;
const MARKER_APP0 = 0xe0;
const MARKER_APP1 = 0xe1;
const MARKER_APP15 = 0xef;
const MARKER_JPG0 = 0xf0;
const MARKER_JPG13 = 0xfd;
const MARKER_COM = 0xfe;
const MARKER_TEM = 0x01;
const MARKER_RST0 = 0xd0;
const MARKER_RST7 = 0xd7;

function isStandaloneMarker(marker: number): boolean {
  return (
    marker === MARKER_SOI ||
    marker === MARKER_EOI ||
    marker === MARKER_TEM ||
    (marker >= MARKER_RST0 && marker <= MARKER_RST7)
  );
}

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function shouldStripMarker(marker: number): boolean {
  return (
    (marker >= MARKER_APP1 && marker <= MARKER_APP15) ||
    (marker >= MARKER_JPG0 && marker <= MARKER_JPG13) ||
    marker === MARKER_COM
  );
}

/**
 * Deterministic binary JPEG parser that strips all APP1..APP15 (EXIF, GPS, XMP, ICC_PROFILE),
 * JPG0..JPG13 (0xF0..0xFD), COM (0xFFFE), JFXX, and non-JFIF APP0 segments while preserving
 * SOI, clean JFIF APP0 (zeroing thumbnail fields), DQT, SOF*, DHT, DRI, SOS + scan data, and EOI.
 *
 * Throws JpegParseError on malformed or truncated JPEG byte streams.
 */
export function inspectAndStripJpegMetadata(input: Uint8Array): JpegStripResult {
  if (input.length < 4) {
    throw new JpegParseError('Truncated JPEG: input shorter than 4 bytes');
  }
  if (input[0] !== MARKER_PREFIX || input[1] !== MARKER_SOI) {
    throw new JpegParseError('Invalid JPEG: missing SOI (0xFFD8) header');
  }

  const slices: Uint8Array[] = [input.subarray(0, 2)];
  const strippedMarkerCodes: number[] = [];
  let strippedBytesCount = 0;
  let preservedApp0 = false;
  let seenSof = false;
  let seenSos = false;
  let seenEoi = false;

  let offset = 2;

  while (offset < input.length) {
    // Advance to the next 0xFF marker prefix; ignore padding 0xFF fill bytes
    if (input[offset] !== MARKER_PREFIX) {
      throw new JpegParseError(`Invalid JPEG marker alignment at byte offset ${offset}`);
    }
    while (offset < input.length && input[offset] === MARKER_PREFIX) {
      offset++;
    }
    if (offset >= input.length) {
      throw new JpegParseError('Truncated JPEG: unexpected EOF after 0xFF marker prefix');
    }

    const marker = input[offset]!;
    offset++;

    if (marker === 0x00) {
      throw new JpegParseError(`Invalid stuffed byte 0xFF00 outside entropy scan at offset ${offset - 2}`);
    }

    if (marker === MARKER_EOI) {
      slices.push(new Uint8Array([MARKER_PREFIX, MARKER_EOI]));
      seenEoi = true;
      break;
    }

    if (isStandaloneMarker(marker)) {
      if (marker === MARKER_SOI) {
        throw new JpegParseError(`Unexpected nested SOI marker at offset ${offset - 2}`);
      }
      slices.push(new Uint8Array([MARKER_PREFIX, marker]));
      continue;
    }

    // Variable-length segment: 2-byte big-endian length includes the 2 length bytes
    if (offset + 2 > input.length) {
      throw new JpegParseError(`Truncated JPEG segment length for marker 0xFF${marker.toString(16)}`);
    }
    const segmentLength = ((input[offset]! << 8) | input[offset + 1]!) >>> 0;
    if (segmentLength < 2) {
      throw new JpegParseError(`Invalid JPEG segment length (${segmentLength}) for marker 0xFF${marker.toString(16)}`);
    }
    if (offset + segmentLength > input.length) {
      throw new JpegParseError(
        `Truncated JPEG segment payload for marker 0xFF${marker.toString(16)} (needed ${segmentLength} bytes)`,
      );
    }

    const segmentEnd = offset + segmentLength;

    if (shouldStripMarker(marker)) {
      strippedMarkerCodes.push(marker);
      strippedBytesCount += 2 + segmentLength;
      offset = segmentEnd;
      continue;
    }

    if (marker === MARKER_APP0) {
      const isJfif =
        segmentLength >= 16 &&
        input[offset + 2] === 0x4a && // J
        input[offset + 3] === 0x46 && // F
        input[offset + 4] === 0x49 && // I
        input[offset + 5] === 0x46 && // F
        input[offset + 6] === 0x00;

      if (!isJfif) {
        // Drop JFXX and any non-JFIF APP0 segment regardless of length (even <= 16 bytes)
        strippedMarkerCodes.push(MARKER_APP0);
        strippedBytesCount += 2 + segmentLength;
        offset = segmentEnd;
        continue;
      }

      const hasThumbBytes = segmentLength > 16;
      const hasNonZeroThumbDims = input[offset + 14]! !== 0 || input[offset + 15]! !== 0;

      if (hasThumbBytes || hasNonZeroThumbDims) {
        // Rewrite minimal 16-byte JFIF segment without embedded RGB thumbnail bytes or non-zero dims
        const minimalJfif = new Uint8Array(18);
        minimalJfif[0] = MARKER_PREFIX;
        minimalJfif[1] = MARKER_APP0;
        minimalJfif[2] = 0x00;
        minimalJfif[3] = 16;
        minimalJfif.set(input.subarray(offset + 2, offset + 14), 4);
        // Xthumbnail = 0, Ythumbnail = 0
        minimalJfif[16] = 0;
        minimalJfif[17] = 0;
        slices.push(minimalJfif);
        preservedApp0 = true;
        strippedMarkerCodes.push(MARKER_APP0);
        strippedBytesCount += segmentLength - 16;
        offset = segmentEnd;
        continue;
      }

      preservedApp0 = true;
    }
    if (isSofMarker(marker)) {
      seenSof = true;
    }

    // Emit canonical 2-byte marker + segment payload (collapsing any redundant 0xFF fill prefixes)
    slices.push(new Uint8Array([MARKER_PREFIX, marker]));
    slices.push(input.subarray(offset, segmentEnd));
    offset = segmentEnd;

    if (marker === MARKER_SOS) {
      seenSos = true;
      const scanStart = offset;
      let scanEnd = -1;

      while (offset < input.length) {
        const byte = input[offset]!;
        if (byte !== MARKER_PREFIX) {
          offset++;
          continue;
        }
        // Look ahead past any consecutive 0xFF fill bytes
        let lookahead = offset + 1;
        while (lookahead < input.length && input[lookahead] === MARKER_PREFIX) {
          lookahead++;
        }
        if (lookahead >= input.length) {
          throw new JpegParseError('Truncated JPEG entropy-coded scan before EOI');
        }
        const nextByte = input[lookahead]!;
        if (nextByte === 0x00 || (nextByte >= MARKER_RST0 && nextByte <= MARKER_RST7)) {
          // Byte-stuffed literal 0xFF or in-scan restart marker RSTn
          offset = lookahead + 1;
          continue;
        }
        // Found next non-scan marker at `offset`
        scanEnd = offset;
        break;
      }

      if (scanEnd < 0) {
        throw new JpegParseError('Truncated JPEG entropy-coded scan: missing terminating EOI');
      }

      if (scanEnd > scanStart) {
        slices.push(input.subarray(scanStart, scanEnd));
      }
      offset = scanEnd;
    }
  }

  if (!seenSof) {
    throw new JpegParseError('Invalid JPEG: missing SOF frame header');
  }
  if (!seenSos) {
    throw new JpegParseError('Invalid JPEG: missing SOS scan data');
  }
  if (!seenEoi) {
    throw new JpegParseError('Truncated JPEG: missing EOI (0xFFD9) terminator');
  }

  let totalLength = 0;
  for (const s of slices) {
    totalLength += s.length;
  }
  const out = new Uint8Array(totalLength);
  let writePos = 0;
  for (const s of slices) {
    out.set(s, writePos);
    writePos += s.length;
  }

  return {
    bytes: out,
    strippedMarkerCodes,
    strippedBytesCount,
    preservedApp0,
  };
}

/**
 * Strips all EXIF, GPS, XMP, ICC_PROFILE (APP1..APP15) and COM metadata from a JPEG byte stream.
 */
export function stripJpegMetadata(input: Uint8Array): Uint8Array {
  return inspectAndStripJpegMetadata(input).bytes;
}
