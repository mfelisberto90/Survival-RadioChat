import { describe, expect, it } from 'vitest';
import {
  JpegParseError,
  inspectAndStripJpegMetadata,
  stripJpegMetadata,
} from '../../src/media/jpeg-stripper.js';

function makeSegment(marker: number, body: Uint8Array): Uint8Array {
  const len = body.length + 2;
  const out = new Uint8Array(2 + len);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(body, 4);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function buildSyntheticJpeg(options?: {
  readonly includeMetadata?: boolean;
  readonly includeTrailingGarbage?: boolean;
}): Uint8Array {
  const includeMetadata = options?.includeMetadata ?? true;
  const enc = new TextEncoder();

  const soi = new Uint8Array([0xff, 0xd8]);
  const app0 = makeSegment(
    0xe0,
    new Uint8Array([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  );

  // Embedded EXIF with GPS coordinates and embedded thumbnail SOI..EOI inside APP1
  const app1Exif = makeSegment(
    0xe1,
    concatBytes([
      enc.encode('Exif\0\0MM\x00*\x00\x00\x00\x08GPS_LAT_55.9533_LON_-3.1883_SECRET'),
      new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]),
    ]),
  );
  const app1Xmp = makeSegment(
    0xe1,
    enc.encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>DeviceModel=TacticalPhone</x:xmpmeta>'),
  );
  const app2Icc = makeSegment(0xe2, enc.encode('ICC_PROFILE\0\x01\x01sRGB_IEC61966-2.1'));
  const app13Iptc = makeSegment(0xed, enc.encode('Photoshop 3.0\0Author=Classified'));
  const app15Vendor = makeSegment(0xef, enc.encode('VENDOR_BLOB'));
  const comMarker = makeSegment(0xfe, enc.encode('Created on field unit #42'));

  const dqt = makeSegment(0xdb, new Uint8Array(65).fill(0x10));
  // SOF0: precision=8, height=96, width=128, 3 components
  const sof0 = makeSegment(
    0xc0,
    new Uint8Array([8, 0x00, 96, 0x00, 128, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
  );
  const dht = makeSegment(0xc4, new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]));
  const dri = makeSegment(0xdd, new Uint8Array([0x00, 0x04]));
  const sos = makeSegment(0xda, new Uint8Array([3, 1, 0x00, 2, 0x11, 3, 0x11, 0x00, 0x3f, 0x00]));

  // Entropy scan containing literal 0xFF stuffed byte (0xFF 0x00) and restart marker RST0 (0xFF 0xD0)
  const entropyScan = new Uint8Array([
    0xaa, 0xbb, 0xff, 0x00, 0xcc, 0xdd, 0xff, 0xd0, 0xee, 0x12, 0x34, 0xff, 0x00, 0x99,
  ]);
  const eoi = new Uint8Array([0xff, 0xd9]);
  const trailing = options?.includeTrailingGarbage ? enc.encode('TRAILING_WATERMARK') : new Uint8Array(0);

  return concatBytes(
    includeMetadata
      ? [
          soi,
          app0,
          app1Exif,
          app1Xmp,
          app2Icc,
          app13Iptc,
          app15Vendor,
          comMarker,
          dqt,
          sof0,
          dht,
          dri,
          sos,
          entropyScan,
          eoi,
          trailing,
        ]
      : [soi, app0, dqt, sof0, dht, dri, sos, entropyScan, eoi],
  );
}

function listMarkerCodes(jpeg: Uint8Array): number[] {
  const markers: number[] = [];
  let offset = 2;
  while (offset + 1 < jpeg.length) {
    if (jpeg[offset] !== 0xff) break;
    const marker = jpeg[offset + 1]!;
    markers.push(marker);
    offset += 2;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const segLen = (jpeg[offset]! << 8) | jpeg[offset + 1]!;
    offset += segLen;
    if (marker === 0xda) {
      while (offset + 1 < jpeg.length) {
        if (jpeg[offset] === 0xff && jpeg[offset + 1] !== 0x00 && (jpeg[offset + 1]! < 0xd0 || jpeg[offset + 1]! > 0xd7)) {
          break;
        }
        offset++;
      }
    }
  }
  return markers;
}

describe('JPEG binary metadata stripper', () => {
  it('strips APP1 (EXIF/GPS/XMP), APP2 (ICC_PROFILE), APP13, APP15, COM and trailing bytes while preserving valid image structure', () => {
    const dirty = buildSyntheticJpeg({ includeMetadata: true, includeTrailingGarbage: true });
    const cleanExpected = buildSyntheticJpeg({ includeMetadata: false, includeTrailingGarbage: false });

    const result = inspectAndStripJpegMetadata(dirty);
    expect(result.preservedApp0).toBe(true);
    expect(result.strippedMarkerCodes).toEqual([0xe1, 0xe1, 0xe2, 0xed, 0xef, 0xfe]);
    expect(result.strippedBytesCount).toBeGreaterThan(100);
    expect(result.bytes).toEqual(cleanExpected);

    const decodedText = new TextDecoder('latin1').decode(result.bytes);
    expect(decodedText).not.toContain('Exif');
    expect(decodedText).not.toContain('GPS_LAT');
    expect(decodedText).not.toContain('xmpmeta');
    expect(decodedText).not.toContain('ICC_PROFILE');
    expect(decodedText).not.toContain('Photoshop');
    expect(decodedText).not.toContain('VENDOR_BLOB');
    expect(decodedText).not.toContain('field unit');
    expect(decodedText).not.toContain('TRAILING_WATERMARK');

    const markers = listMarkerCodes(result.bytes);
    expect(markers).toEqual([0xe0, 0xdb, 0xc0, 0xc4, 0xdd, 0xda, 0xd9]);

    // Idempotency check
    const secondPass = inspectAndStripJpegMetadata(result.bytes);
    expect(secondPass.strippedMarkerCodes).toEqual([]);
    expect(secondPass.strippedBytesCount).toBe(0);
    expect(stripJpegMetadata(dirty)).toEqual(result.bytes);
  });

  it('rejects non-JPEG, truncated, and structurally invalid JPEGs cleanly with JpegParseError', () => {
    expect(() => stripJpegMetadata(new Uint8Array(0))).toThrow(JpegParseError);
    expect(() => stripJpegMetadata(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toThrow(
      JpegParseError,
    );

    const valid = buildSyntheticJpeg({ includeMetadata: true });
    // Truncate mid-entropy-scan before EOI
    expect(() => stripJpegMetadata(valid.subarray(0, valid.length - 5))).toThrow(JpegParseError);

    // Truncate inside APP1 segment
    expect(() => stripJpegMetadata(valid.subarray(0, 30))).toThrow(JpegParseError);

    // Corrupt segment length < 2
    const badLen = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]);
    expect(() => stripJpegMetadata(badLen)).toThrow(JpegParseError);

    // Missing SOF0 and SOS
    const emptySos = concatBytes([new Uint8Array([0xff, 0xd8]), makeSegment(0xe0, new Uint8Array(6)), new Uint8Array([0xff, 0xd9])]);
    expect(() => stripJpegMetadata(emptySos)).toThrow(JpegParseError);
  });

  it('handles progressive multi-SOS JPEGs and redundant 0xFF fill prefixes cleanly', () => {
    const enc = new TextEncoder();
    const soi = new Uint8Array([0xff, 0xd8]);
    const app1 = makeSegment(0xe1, enc.encode('Exif\0\0SECRET'));
    const sof2 = makeSegment(0xc2, new Uint8Array([8, 0, 64, 0, 64, 1, 1, 0x11, 0]));
    const sos1 = makeSegment(0xda, new Uint8Array([1, 1, 0, 0, 0, 0]));
    const scan1 = new Uint8Array([0x11, 0xff, 0x00, 0x22]);
    // Redundant 0xFF fill byte before second SOS
    const fillPrefix = new Uint8Array([0xff]);
    const sos2 = makeSegment(0xda, new Uint8Array([1, 1, 0, 1, 63, 0]));
    const scan2 = new Uint8Array([0x33, 0xff, 0xd1, 0x44]);
    const eoi = new Uint8Array([0xff, 0xd9]);

    const progressive = concatBytes([soi, app1, sof2, sos1, scan1, fillPrefix, sos2, scan2, eoi]);
    const stripped = inspectAndStripJpegMetadata(progressive);
    expect(stripped.strippedMarkerCodes).toEqual([0xe1]);
    expect(new TextDecoder('latin1').decode(stripped.bytes)).not.toContain('SECRET');
    expect(listMarkerCodes(stripped.bytes)).toEqual([0xc2, 0xda, 0xda, 0xd9]);
  });

  it('strips oversized APP0 JFXX embedded thumbnails and JFIF RGB thumbnails cleanly', () => {
    const enc = new TextEncoder();
    const soi = new Uint8Array([0xff, 0xd8]);

    // 1. APP0 JFIF with 4x4 RGB thumbnail (48 extra bytes -> segmentLength = 16 + 48 = 64)
    const jfifThumbHeader = new Uint8Array([
      0x4a, 0x46, 0x49, 0x46, 0x00, // JFIF\0
      0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, // version + density
      4, 4, // Xthumb=4, Ythumb=4
    ]);
    const jfifThumbBody = new Uint8Array(4 * 4 * 3).fill(0xab);
    const jfifWithThumb = makeSegment(0xe0, concatBytes([jfifThumbHeader, jfifThumbBody]));

    // 2. APP0 JFXX embedded JPEG thumbnail
    const jfxxSegment = makeSegment(
      0xe0,
      concatBytes([enc.encode('JFXX\0\x10'), new Uint8Array([0xff, 0xd8, 0xde, 0xad, 0xff, 0xd9])]),
    );

    const sof0 = makeSegment(0xc0, new Uint8Array([8, 0, 64, 0, 64, 1, 1, 0x11, 0]));
    const sos = makeSegment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0]));
    const scan = new Uint8Array([0x12, 0x34, 0x56]);
    const eoi = new Uint8Array([0xff, 0xd9]);

    const dirty = concatBytes([soi, jfifWithThumb, jfxxSegment, sof0, sos, scan, eoi]);
    const res = inspectAndStripJpegMetadata(dirty);

    expect(res.preservedApp0).toBe(true);
    expect(res.strippedMarkerCodes).toEqual([0xe0, 0xe0]);
    expect(res.strippedBytesCount).toBe(48 + 2 + 14);
    expect(listMarkerCodes(res.bytes)).toEqual([0xe0, 0xc0, 0xda, 0xd9]);

    // Verify rewritten JFIF segment is minimal 16 bytes with Xthumb=0, Ythumb=0 and zero JFXX
    expect(new TextDecoder('latin1').decode(res.bytes)).not.toContain('JFXX');
    const app0SegLen = (res.bytes[4]! << 8) | res.bytes[5]!;
    expect(app0SegLen).toBe(16);
    expect(res.bytes[18]).toBe(0); // Xthumbnail
    expect(res.bytes[19]).toBe(0); // Ythumbnail
  });

  it('strips non-JFIF/non-JFXX APP0 segments even when <= 16 bytes and zeroes Xthumbnail/Ythumbnail on 16-byte JFIF APP0', () => {
    const enc = new TextEncoder();
    const soi = new Uint8Array([0xff, 0xd8]);

    // 16-byte JFIF APP0 with spoofed non-zero Xthumbnail=3, Ythumbnail=7
    const jfifNonZeroThumb = makeSegment(
      0xe0,
      new Uint8Array([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 3, 7]),
    );
    // Non-JFIF/non-JFXX APP0 <= 16 bytes (AVI1 tag, segmentLength = 10)
    const avi1App0 = makeSegment(0xe0, enc.encode('AVI1\0\x01\x02\x03'));
    // Short arbitrary APP0 <= 16 bytes (segmentLength = 6)
    const shortCustomApp0 = makeSegment(0xe0, new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    const sof0 = makeSegment(0xc0, new Uint8Array([8, 0, 32, 0, 32, 1, 1, 0x11, 0]));
    const sos = makeSegment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0]));
    const scan = new Uint8Array([0x12, 0x34, 0x56]);
    const eoi = new Uint8Array([0xff, 0xd9]);

    const dirty = concatBytes([soi, jfifNonZeroThumb, avi1App0, shortCustomApp0, sof0, sos, scan, eoi]);
    const res = inspectAndStripJpegMetadata(dirty);

    expect(res.preservedApp0).toBe(true);
    expect(res.strippedMarkerCodes).toEqual([0xe0, 0xe0, 0xe0]);
    expect(res.strippedBytesCount).toBe(12 + 8);
    expect(listMarkerCodes(res.bytes)).toEqual([0xe0, 0xc0, 0xda, 0xd9]);
    expect(new TextDecoder('latin1').decode(res.bytes)).not.toContain('AVI1');
    expect(res.bytes[18]).toBe(0);
    expect(res.bytes[19]).toBe(0);

    // Idempotent on second pass
    const second = inspectAndStripJpegMetadata(res.bytes);
    expect(second.strippedMarkerCodes).toEqual([]);
    expect(second.strippedBytesCount).toBe(0);

    // JPEG with ONLY a <= 16 B non-JFIF APP0 drops it completely (preservedApp0 = false)
    const onlyNonJfif = concatBytes([soi, avi1App0, sof0, sos, scan, eoi]);
    const strippedOnly = inspectAndStripJpegMetadata(onlyNonJfif);
    expect(strippedOnly.preservedApp0).toBe(false);
    expect(strippedOnly.strippedMarkerCodes).toEqual([0xe0]);
    expect(listMarkerCodes(strippedOnly.bytes)).toEqual([0xc0, 0xda, 0xd9]);
  });

  it('strips JPG0..JPG13 (0xF0..0xFD) JPEG extension markers', () => {
    const enc = new TextEncoder();
    const soi = new Uint8Array([0xff, 0xd8]);
    const jpg0 = makeSegment(0xf0, enc.encode('JPG0_SECRET'));
    const jpg7 = makeSegment(0xf7, enc.encode('JPG7_SECRET'));
    const jpg13 = makeSegment(0xfd, enc.encode('JPG13_SECRET'));
    const sof0 = makeSegment(0xc0, new Uint8Array([8, 0, 32, 0, 32, 1, 1, 0x11, 0]));
    const sos = makeSegment(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0]));
    const scan = new Uint8Array([0xab, 0xcd]);
    const eoi = new Uint8Array([0xff, 0xd9]);

    const dirty = concatBytes([soi, jpg0, jpg7, jpg13, sof0, sos, scan, eoi]);
    const res = inspectAndStripJpegMetadata(dirty);

    expect(res.strippedMarkerCodes).toEqual([0xf0, 0xf7, 0xfd]);
    expect(listMarkerCodes(res.bytes)).toEqual([0xc0, 0xda, 0xd9]);
    const text = new TextDecoder('latin1').decode(res.bytes);
    expect(text).not.toContain('JPG0_SECRET');
    expect(text).not.toContain('JPG7_SECRET');
    expect(text).not.toContain('JPG13_SECRET');
  });
});
