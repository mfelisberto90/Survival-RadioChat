import { describe, expect, it } from 'vitest';
import {
  CHUNK_HEADER_SIZE,
  CRYPTO_V1_OVERHEAD_BYTES,
  MAX_CHUNK_DATA,
  MAX_CHUNKS,
  MAX_ENCRYPTED_BLOB_SIZE,
  MAX_GGWAVE_FRAME,
  MAX_PLAINTEXT_ENVELOPE_SIZE,
  PacketType,
  ROBUSTO_K1_CHUNK_DATA,
  ROBUSTO_MAX_FRAME,
  ROBUSTO_OFDM_CHUNK_DATA,
} from '../../src/protocol/constants.js';
import {
  computeChunkCrc6,
  crc6Itu,
  packFlagsCrc6,
  unpackFlagsCrc6,
} from '../../src/protocol/crc6.js';
import {
  ENVELOPE_HEADER_SIZE,
  EnvelopeError,
  FLAG_ENVELOPE_V1,
  FLAG_HAS_IMAGE,
  FLAG_HAS_TEXT,
  FLAG_TEXT_DEFLATE,
  IMAGE_FORMAT_SHIFT,
  ImageFormat,
  decodeEnvelope,
  encodeEnvelope,
  parseAndValidateImageDimensions,
} from '../../src/protocol/envelope.js';
import {
  ErasureError,
  GF256_PRIMITIVE_POLY,
  encodeParityShards,
  gfAdd,
  gfDiv,
  gfInv,
  gfMul,
  reconstructDataShards,
} from '../../src/protocol/erasure-gf256.js';
import {
  ProtocolError,
  buildAckPacket,
  buildKeyxPacket,
  buildNackPacket,
  chunkPayload,
  parseAckPacket,
  parseChunk,
  parseKeyxPacket,
  parseNackPacket,
  parseParityTrailer,
} from '../../src/protocol/chunker.js';
import {
  DEFAULT_MAX_CONCURRENT_MESSAGES,
  ReassemblyManager,
} from '../../src/protocol/reassembler.js';

function makeSyntheticWebP(bodyLen = 64, width = 128, height = 96): Uint8Array {
  const chunkPayloadLen = Math.max(10, bodyLen);
  const totalLen = 12 + 8 + chunkPayloadLen;
  const buf = new Uint8Array(totalLen);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const riffSize = totalLen - 8;
  buf[4] = riffSize & 0xff;
  buf[5] = (riffSize >> 8) & 0xff;
  buf[6] = (riffSize >> 16) & 0xff;
  buf[7] = (riffSize >> 24) & 0xff;
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  buf[16] = chunkPayloadLen & 0xff;
  buf[17] = (chunkPayloadLen >> 8) & 0xff;
  buf[18] = (chunkPayloadLen >> 16) & 0xff;
  buf[19] = (chunkPayloadLen >> 24) & 0xff;
  // VP8 keyframe tag (even) + 0x9d 0x01 0x2a start code + width/height LE
  buf[20] = 0x00;
  buf[21] = 0x00;
  buf[22] = 0x00;
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf[26] = width & 0xff;
  buf[27] = (width >> 8) & 0x3f;
  buf[28] = height & 0xff;
  buf[29] = (height >> 8) & 0x3f;
  for (let i = 30; i < buf.length; i++) {
    buf[i] = (i * 17) & 0xff;
  }
  return buf;
}

function makeSyntheticWebpVp8l(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(12 + 8 + 6);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf[4] = buf.length - 8;
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  buf[16] = 6;
  buf[20] = 0x2f; // VP8L signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf[21] = bits & 0xff;
  buf[22] = (bits >> 8) & 0xff;
  buf[23] = (bits >> 16) & 0xff;
  buf[24] = (bits >> 24) & 0xff;
  return buf;
}

function makeSyntheticWebpVp8x(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(12 + 8 + 10);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  buf[4] = buf.length - 8;
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  buf[16] = 10;
  const w1 = width - 1;
  const h1 = height - 1;
  buf[24] = w1 & 0xff;
  buf[25] = (w1 >> 8) & 0xff;
  buf[26] = (w1 >> 16) & 0xff;
  buf[27] = h1 & 0xff;
  buf[28] = (h1 >> 8) & 0xff;
  buf[29] = (h1 >> 16) & 0xff;
  return buf;
}

function makeSyntheticJpeg(bodyLen = 48, width = 128, height = 96, sofMarker = 0xc0): Uint8Array {
  const sof = new Uint8Array([
    0xff,
    sofMarker,
    0x00,
    0x0b,
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    1,
    0x11,
    0,
  ]);
  const sos = new Uint8Array([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]);
  const scan = new Uint8Array(Math.max(16, bodyLen));
  for (let i = 0; i < scan.length; i++) {
    scan[i] = (i * 31) & 0xff;
  }
  const eoi = new Uint8Array([0xff, 0xd9]);
  const buf = new Uint8Array(2 + sof.length + sos.length + scan.length + eoi.length);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  let off = 2;
  for (const part of [sof, sos, scan, eoi]) {
    buf.set(part, off);
    off += part.length;
  }
  return buf;
}

describe('CRC6-ITU & FLAGS_CRC6 packing', () => {
  it('packs and unpacks all PacketTypes and 6-bit CRC values losslessly', () => {
    for (const pktType of [
      PacketType.DATA_CHUNK,
      PacketType.CTRL_NACK,
      PacketType.CTRL_ACK,
      PacketType.CTRL_KEYX,
    ]) {
      for (const crc of [0, 1, 21, 42, 63]) {
        const packed = packFlagsCrc6(pktType, crc);
        expect(packed).toBeGreaterThanOrEqual(0);
        expect(packed).toBeLessThanOrEqual(255);
        const unpacked = unpackFlagsCrc6(packed);
        expect(unpacked.pktType).toBe(pktType);
        expect(unpacked.crc6).toBe(crc);
      }
    }
  });

  it('produces deterministic CRC6-ITU and detects every single-bit flip across header and payload', () => {
    const header4 = new Uint8Array([0x12, 0x34, 0x00, 0x03]);
    const payload = new TextEncoder().encode('Tactical checkpoint delta-7');
    const baseline = computeChunkCrc6(header4, PacketType.DATA_CHUNK, payload);

    expect(baseline).toBe(computeChunkCrc6(header4, PacketType.DATA_CHUNK, payload));
    expect(crc6Itu(new Uint8Array(0))).toBe(0);

    // Flip every bit in header4
    for (let byteIdx = 0; byteIdx < header4.length; byteIdx++) {
      for (let bit = 0; bit < 8; bit++) {
        const mutated = header4.slice();
        mutated[byteIdx] = mutated[byteIdx]! ^ (1 << bit);
        expect(computeChunkCrc6(mutated, PacketType.DATA_CHUNK, payload)).not.toBe(baseline);
      }
    }

    // Flip PacketType
    expect(computeChunkCrc6(header4, PacketType.CTRL_NACK, payload)).not.toBe(baseline);

    // Flip every bit in payload
    for (let byteIdx = 0; byteIdx < payload.length; byteIdx++) {
      for (let bit = 0; bit < 8; bit++) {
        const mutated = payload.slice();
        mutated[byteIdx] = mutated[byteIdx]! ^ (1 << bit);
        expect(computeChunkCrc6(header4, PacketType.DATA_CHUNK, mutated)).not.toBe(baseline);
      }
    }
  });
});

describe('Plaintext binary envelope', () => {
  it('round-trips v1 5-byte text-only (67B 1-chunk capacity), image-only (WebP & JPEG), text+image, and legacy v0 payloads', async () => {
    const textOnly = await encodeEnvelope({
      text: 'Grid 55.944 -3.188 clear. Moving north.',
      unixTimeSec: 1_764_500_000,
    });
    expect(textOnly[0]! & 0xe0).toBe(0x20);
    // Uncompressed 39B UTF-8 uses 5B v1 header -> 44B
    expect(textOnly.length).toBe(ENVELOPE_HEADER_SIZE + 39);
    const decodedText = await decodeEnvelope(textOnly);
    expect(decodedText.text).toBe('Grid 55.944 -3.188 clear. Moving north.');
    expect(decodedText.unixTimeSec).toBe(1_764_500_000);
    expect(decodedText.imageFormat).toBe(ImageFormat.NONE);
    expect(decodedText.imageBytes.length).toBe(0);

    // 67-byte UTF-8 text fits inside a single 135B chunk payload under v1 (5B env + 67B text + 63B crypto = 135B)
    const max1ChunkText = 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8S9T0U1V2W3X4Y5Z6a1b2c3d4e5f6g7h';
    expect(new TextEncoder().encode(max1ChunkText).length).toBe(67);
    const env67 = await encodeEnvelope({ text: max1ChunkText, unixTimeSec: 1_764_500_010 });
    expect(env67.length + CRYPTO_V1_OVERHEAD_BYTES).toBeLessThanOrEqual(MAX_CHUNK_DATA);
    expect((await decodeEnvelope(env67)).text).toBe(max1ChunkText);

    const webp = makeSyntheticWebP(120);
    const imgOnly = await encodeEnvelope({ imageBytes: webp, unixTimeSec: 1_764_500_111 });
    const decodedImg = await decodeEnvelope(imgOnly);
    expect(decodedImg.text).toBe('');
    expect(decodedImg.imageFormat).toBe(ImageFormat.WEBP);
    expect(decodedImg.imageBytes).toEqual(webp);

    const jpeg = makeSyntheticJpeg(90);
    const mixed = await encodeEnvelope({
      text: 'Bridge intact',
      imageBytes: jpeg,
      unixTimeSec: 1_764_500_222,
    });
    const decodedMixed = await decodeEnvelope(mixed);
    expect(decodedMixed.text).toBe('Bridge intact');
    expect(decodedMixed.imageFormat).toBe(ImageFormat.JPEG);
    expect(decodedMixed.imageBytes).toEqual(jpeg);

    // Legacy v0 (7-byte header) backward compatibility
    const legacyV0 = await encodeEnvelope({
      text: 'Legacy v0 frame',
      unixTimeSec: 1_764_500_333,
      version: 0,
    });
    expect(legacyV0.length).toBe(7 + 15);
    expect((await decodeEnvelope(legacyV0)).text).toBe('Legacy v0 frame');
  });

  it('opportunistically compresses text via DEFLATE-raw (FLAG_TEXT_DEFLATE = 0x10) and rejects > 34,330 B zip bombs', async () => {
    const repetitiveText = 'CHECKPOINT-ALPHA-CLEAR-SECTOR-7-'.repeat(12); // 384 B raw
    const encoded = await encodeEnvelope({ text: repetitiveText, unixTimeSec: 1_764_505_000 });
    expect((encoded[0]! & FLAG_TEXT_DEFLATE) !== 0).toBe(true);
    expect(encoded.length).toBeLessThan(120);
    const decoded = await decodeEnvelope(encoded);
    expect(decoded.text).toBe(repetitiveText);

    // Short text should NOT inflate with DEFLATE overhead
    const shortEncoded = await encodeEnvelope({ text: 'OK', unixTimeSec: 1_764_505_001 });
    expect((shortEncoded[0]! & FLAG_TEXT_DEFLATE) === 0).toBe(true);
    expect(shortEncoded.length).toBe(5 + 2);

    // Zip bomb (> 34,330 B decompressed) MUST abort streaming decompression and reject
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const bombInput = new Uint8Array(MAX_PLAINTEXT_ENVELOPE_SIZE + 1).fill(0x41); // 34,331 B
    const writeP = writer.write(bombInput).then(() => writer.close());
    const zChunks: Uint8Array[] = [];
    let zLen = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      zChunks.push(value);
      zLen += value.byteLength;
    }
    await writeP;
    const bombPayload = new Uint8Array(5 + zLen);
    bombPayload[0] = 0x20 | 0x01 | FLAG_TEXT_DEFLATE;
    new DataView(bombPayload.buffer).setUint32(1, 100, false);
    let zOff = 5;
    for (const c of zChunks) {
      bombPayload.set(c, zOff);
      zOff += c.byteLength;
    }
    await expect(decodeEnvelope(bombPayload)).rejects.toThrow(EnvelopeError);

    // Multi-megabyte zip bomb (2 MB zeros compressed) MUST abort streaming without OOM
    const bigCs = new CompressionStream('deflate-raw');
    const bigWriter = bigCs.writable.getWriter();
    const bigReader = bigCs.readable.getReader();
    const bigWriteP = bigWriter
      .write(new Uint8Array(2 * 1024 * 1024))
      .then(() => bigWriter.close());
    const bigChunks: Uint8Array[] = [];
    let bigLen = 0;
    while (true) {
      const { done, value } = await bigReader.read();
      if (done) break;
      bigChunks.push(value);
      bigLen += value.byteLength;
    }
    await bigWriteP;
    const bigBombPayload = new Uint8Array(5 + bigLen);
    bigBombPayload[0] = 0x20 | 0x01 | FLAG_TEXT_DEFLATE;
    new DataView(bigBombPayload.buffer).setUint32(1, 100, false);
    let bOff = 5;
    for (const c of bigChunks) {
      bigBombPayload.set(c, bOff);
      bOff += c.byteLength;
    }
    await expect(decodeEnvelope(bigBombPayload)).rejects.toThrow(EnvelopeError);

    // TX MUST also reject compressible text > 34,330 B instead of emitting a self-zip-bomb
    await expect(
      encodeEnvelope({ text: 'A'.repeat(MAX_PLAINTEXT_ENVELOPE_SIZE + 1), compress: true }),
    ).rejects.toThrow(EnvelopeError);

    // Clean fallback when CompressionStream / DecompressionStream('deflate-raw') is absent or throws
    const origCs = globalThis.CompressionStream;
    const origDs = globalThis.DecompressionStream;
    try {
      // @ts-expect-error testing missing CompressionStream fallback
      globalThis.CompressionStream = undefined;
      const uncompressed = await encodeEnvelope({ text: repetitiveText, unixTimeSec: 123 });
      expect((uncompressed[0]! & FLAG_TEXT_DEFLATE) === 0).toBe(true);
      expect((await decodeEnvelope(uncompressed)).text).toBe(repetitiveText);

      // @ts-expect-error testing throwing DecompressionStream fallback
      globalThis.DecompressionStream = class {
        constructor() {
          throw new TypeError('deflate-raw unsupported');
        }
      };
      await expect(decodeEnvelope(encoded)).rejects.toThrow(EnvelopeError);
      expect((await decodeEnvelope(uncompressed)).text).toBe(repetitiveText);
    } finally {
      globalThis.CompressionStream = origCs;
      globalThis.DecompressionStream = origDs;
    }
  });

  it('rejects WebP (VP8/VP8L/VP8X) and JPEG (SOF0..SOF15) decompression bombs before decoding', async () => {
    const valid2048 = await encodeEnvelope({
      imageBytes: makeSyntheticWebpVp8x(2048, 2048),
      unixTimeSec: 100,
    });
    expect((await decodeEnvelope(valid2048)).imageFormat).toBe(ImageFormat.WEBP);

    const bombInputs: Uint8Array[] = [
      makeSyntheticWebP(64, 2049, 64), // VP8 width > 2048
      makeSyntheticWebP(64, 0, 64), // VP8 width == 0
      makeSyntheticWebpVp8l(2049, 100), // VP8L width > 2048
      makeSyntheticWebpVp8x(100, 2049), // VP8X height > 2048
      makeSyntheticWebpVp8x(16384, 16384), // VP8X huge RGBA footprint
      makeSyntheticJpeg(32, 2049, 128, 0xc0), // JPEG SOF0 > 2048
      makeSyntheticJpeg(32, 128, 2049, 0xc2), // JPEG SOF2 > 2048
      makeSyntheticJpeg(32, 0, 128, 0xcf), // JPEG SOF15 == 0
    ];

    for (const bombImg of bombInputs) {
      // TX encodeEnvelope now rejects invalid/bomb image dimensions before transmitting
      await expect(encodeEnvelope({ imageBytes: bombImg, unixTimeSec: 100 })).rejects.toThrow(
        EnvelopeError,
      );
      // RX decodeEnvelope must also reject raw crafted envelopes containing bomb images
      const fmt = bombImg[0] === 0xff ? ImageFormat.JPEG : ImageFormat.WEBP;
      const rawEnv = new Uint8Array(7 + bombImg.length);
      rawEnv[0] = FLAG_ENVELOPE_V1 | FLAG_HAS_IMAGE | (fmt << IMAGE_FORMAT_SHIFT);
      new DataView(rawEnv.buffer).setUint32(1, 100, false);
      new DataView(rawEnv.buffer).setUint16(5, 0, false);
      rawEnv.set(bombImg, 7);
      await expect(decodeEnvelope(rawEnv)).rejects.toThrow(EnvelopeError);
    }
  });

  it('rejects empty, oversized, or corrupted envelopes', async () => {
    await expect(encodeEnvelope({})).rejects.toThrow();
    await expect(encodeEnvelope({ text: '', imageBytes: new Uint8Array(0) })).rejects.toThrow();
    await expect(
      encodeEnvelope({ imageBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]) }),
    ).rejects.toThrow();
    await expect(
      encodeEnvelope({ text: 'A'.repeat(MAX_PLAINTEXT_ENVELOPE_SIZE), compress: false }),
    ).rejects.toThrow();

    // Corrupt version bits (0x40 / 0x80)
    const valid = await encodeEnvelope({ text: 'Hello', unixTimeSec: 100 });
    const badVersion = valid.slice();
    badVersion[0] = badVersion[0]! | 0x40;
    await expect(decodeEnvelope(badVersion)).rejects.toThrow();

    // Truncated v1 header (< 5 bytes)
    await expect(decodeEnvelope(valid.subarray(0, 4))).rejects.toThrow();

    // Legacy v0 truncated header & trailing garbage when HAS_IMAGE is unset
    const validV0 = await encodeEnvelope({ text: 'Hello', unixTimeSec: 100, version: 0 });
    await expect(decodeEnvelope(validV0.subarray(0, 6))).rejects.toThrow();
    const withGarbage = new Uint8Array(validV0.length + 4);
    withGarbage.set(validV0);
    await expect(decodeEnvelope(withGarbage)).rejects.toThrow();
  });
});

describe('Chunker & control frames', () => {
  it('chunks boundary sizes into <= 140B frames and parses them back', () => {
    for (const size of [1, MAX_CHUNK_DATA, MAX_CHUNK_DATA + 1, 1500, MAX_ENCRYPTED_BLOB_SIZE]) {
      const blob = new Uint8Array(size);
      for (let i = 0; i < size; i++) blob[i] = (i * 7 + 3) & 0xff;

      const frames = chunkPayload(blob, 0x4a2f);
      expect(frames.length).toBe(Math.ceil(size / MAX_CHUNK_DATA));
      for (const frame of frames) {
        expect(frame.length).toBeGreaterThan(CHUNK_HEADER_SIZE);
        expect(frame.length).toBeLessThanOrEqual(MAX_GGWAVE_FRAME);
        const parsed = parseChunk(frame);
        expect(parsed.msgId).toBe(0x4a2f);
        expect(parsed.totalChunks).toBe(frames.length);
        expect(parsed.pktType).toBe(PacketType.DATA_CHUNK);
      }
    }
  });

  it('rejects empty/oversized blobs and corrupted frames', () => {
    expect(() => chunkPayload(new Uint8Array(0), 1)).toThrow(ProtocolError);
    expect(() => chunkPayload(new Uint8Array(MAX_ENCRYPTED_BLOB_SIZE + 1), 1)).toThrow(
      ProtocolError,
    );

    const [frame] = chunkPayload(new Uint8Array([1, 2, 3, 4]), 77);
    expect(frame).toBeDefined();

    // Flip CRC bit inside byte 4
    const badCrc = frame!.slice();
    badCrc[4] = badCrc[4]! ^ 0x01;
    expect(() => parseChunk(badCrc)).toThrowError(/CRC6 mismatch/);

    // Too short / too long frames
    expect(() => parseChunk(new Uint8Array(4))).toThrow(ProtocolError);
    expect(() => parseChunk(new Uint8Array(141))).toThrow(ProtocolError);
  });

  it('builds and parses CTRL_ACK, CTRL_NACK, and CTRL_KEYX frames', () => {
    const ack = buildAckPacket(0x1122, 12);
    expect(ack.length).toBeLessThanOrEqual(MAX_GGWAVE_FRAME);
    expect(parseAckPacket(parseChunk(ack))).toEqual({ msgId: 0x1122, totalChunksAcked: 12 });

    const nack = buildNackPacket(0x1122, 12, [9, 2, 9, 4]);
    expect(nack.length).toBeLessThanOrEqual(MAX_GGWAVE_FRAME);
    expect(parseNackPacket(parseChunk(nack))).toEqual({
      msgId: 0x1122,
      totalChunks: 12,
      missingIndices: [2, 4, 9],
    });

    const keyx = buildKeyxPacket(0x3344, new Uint8Array([0x01, 0xaa, 0xbb]));
    expect(keyx.length).toBeLessThanOrEqual(MAX_GGWAVE_FRAME);
    expect(parseKeyxPacket(parseChunk(keyx))).toEqual({
      msgId: 0x3344,
      keyxPayload: new Uint8Array([0x01, 0xaa, 0xbb]),
    });
  });
});

describe('ReassemblyManager anti-DoS and out-of-order recovery', () => {
  it('reassembles out-of-order chunks, tolerates duplicates, and tracks missing indices', () => {
    const payload = new Uint8Array(600);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const frames = chunkPayload(payload, 501);
    expect(frames.length).toBe(5);

    const mgr = new ReassemblyManager();
    const order = [4, 1, 1, 3, 0];
    for (const idx of order) {
      const progress = mgr.ingestChunk(parseChunk(frames[idx]!));
      expect(progress.complete).toBe(false);
    }

    expect(mgr.getMissingIndices(501)).toEqual([2]);
    const finalProgress = mgr.ingestChunk(parseChunk(frames[2]!));
    expect(finalProgress.complete).toBe(true);
    expect(finalProgress.duplicateCount).toBe(1);
    expect(mgr.assemblePrimary(501)).toEqual(payload);
  });

  it('caps concurrent sessions at 8 and expires sessions after 15-minute TTL', () => {
    let clockMs = 1_000_000;
    const mgr = new ReassemblyManager({
      maxConcurrentMessages: 8,
      ttlMs: 15 * 60 * 1000,
      now: () => clockMs,
    });

    for (let id = 1; id <= 9; id++) {
      const frames = chunkPayload(new Uint8Array(200), id);
      mgr.ingestChunk(parseChunk(frames[0]!));
    }

    expect(mgr.activeMessageCount).toBe(8);
    expect(mgr.getProgress(1)).toBeNull(); // Evicted oldest
    expect(mgr.getProgress(9)).not.toBeNull();

    // Advance clock past 15-minute TTL
    clockMs += 15 * 60 * 1000 + 1;
    expect(mgr.activeMessageCount).toBe(0);
    expect(mgr.getProgress(9)).toBeNull();
  });

  it('caps conflicting candidates per chunk index at 2 and supports candidate variant assembly', () => {
    const legitimate = new Uint8Array(200).fill(0x41);
    const spoof1 = new Uint8Array(200).fill(0x42);
    const spoof2 = new Uint8Array(200).fill(0x43);

    const legFrames = chunkPayload(legitimate, 88);
    const spoof1Frames = chunkPayload(spoof1, 88);
    const spoof2Frames = chunkPayload(spoof2, 88);

    const mgr = new ReassemblyManager({ maxCandidatesPerIndex: 2 });
    // Spoof arrives before legitimate on chunk 0, then 2nd spoof arrives (must be dropped)
    mgr.ingestChunk(parseChunk(spoof1Frames[0]!));
    mgr.ingestChunk(parseChunk(legFrames[0]!));
    const p = mgr.ingestChunk(parseChunk(spoof2Frames[0]!));
    expect(p.ignoredSpoofCount).toBe(1);

    mgr.ingestChunk(parseChunk(legFrames[1]!));

    const variants = mgr.assembleCandidateVariants(88);
    expect(variants.length).toBe(2);
    expect(variants.some((v) => v.every((b, i) => b === legitimate[i]))).toBe(true);
  });

  it('does not refresh LRU on spoofed totalChunks and preserves all-latest variant under truncation', () => {
    const mgr = new ReassemblyManager({ maxConcurrentMessages: 2, maxCandidatesPerIndex: 2 });

    // Create msgId=1 and msgId=2
    const leg1 = chunkPayload(new Uint8Array(200).fill(0x11), 1);
    const leg2 = chunkPayload(new Uint8Array(200).fill(0x22), 2);
    mgr.ingestChunk(parseChunk(leg1[0]!));
    mgr.ingestChunk(parseChunk(leg2[0]!));

    // Spoofed chunk for msgId=1 with wrong totalChunks=10 must NOT refresh msgId=1 LRU recency
    const spoofWrongTotal = chunkPayload(new Uint8Array(1200).fill(0xaa), 1)[0]!;
    const pSpoof = mgr.ingestChunk(parseChunk(spoofWrongTotal));
    expect(pSpoof.ignoredSpoofCount).toBe(1);

    // Insert msgId=3 -> must evict msgId=1 (oldest valid), NOT msgId=2
    const leg3 = chunkPayload(new Uint8Array(200).fill(0x33), 3);
    mgr.ingestChunk(parseChunk(leg3[0]!));
    expect(mgr.getProgress(1)).toBeNull();
    expect(mgr.getProgress(2)).not.toBeNull();

    // Multi-chunk spoof before legitimate across 5 indices (2^5 = 32 > maxCombinations=16)
    const msg5 = new Uint8Array(600).fill(0x5a);
    const spoof5 = new Uint8Array(600).fill(0x0f);
    const leg5Frames = chunkPayload(msg5, 50);
    const spoof5Frames = chunkPayload(spoof5, 50);
    const mgr5 = new ReassemblyManager({ maxCandidatesPerIndex: 2 });
    for (let i = 0; i < leg5Frames.length; i++) {
      mgr5.ingestChunk(parseChunk(spoof5Frames[i]!)); // spoof arrives first
      mgr5.ingestChunk(parseChunk(leg5Frames[i]!)); // legitimate arrives second
    }
    const truncatedVariants = mgr5.assembleCandidateVariants(50, 16);
    expect(truncatedVariants.length).toBe(16);
    expect(truncatedVariants.some((v) => v.every((b, i) => b === msg5[i]))).toBe(true);
    expect(() => mgr5.assembleCandidateVariants(50, 0)).toThrow(RangeError);
  });
});

describe('Systematic Cauchy Reed-Solomon GF(256) erasure coding & recovery', () => {
  it('satisfies GF(256) field axioms with primitive polynomial 0x11d', () => {
    expect(GF256_PRIMITIVE_POLY).toBe(0x11d);
    expect(gfAdd(0x53, 0xca)).toBe(0x53 ^ 0xca);
    expect(gfMul(0x80, 0x02)).toBe(0x1d); // x^8 mod (x^8 + x^4 + x^3 + x^2 + 1) === 0x1d
    expect(gfMul(0x57, 0x83)).toBe(0x31);
    for (let a = 1; a < 256; a++) {
      const inv = gfInv(a);
      expect(gfMul(a, inv)).toBe(1);
      expect(gfDiv(a, a)).toBe(1);
      expect(gfDiv(0, a)).toBe(0);
    }
    expect(() => gfInv(0)).toThrow(ErasureError);
    expect(() => gfDiv(1, 0)).toThrow(ErasureError);
  });

  it('recovers exact EncryptedBlob across ALL C(K+M, K) erasure patterns including data-only and last-chunk losses', () => {
    // Test K=4 (501B -> [134, 134, 134, 99]), M=3 (total 7 shards, C(7,4)=35 subsets)
    const blob = new Uint8Array(501);
    for (let i = 0; i < blob.length; i++) {
      blob[i] = (i * 29 + 7) & 0xff;
    }
    const msgId = 0x77aa;
    const K = 4;
    const M = 3;
    const frames = chunkPayload(blob, msgId, PacketType.DATA_CHUNK, M);
    expect(frames.length).toBe(K + M);

    // Every frame (data and parity) carries totalChunks = K
    for (let i = 0; i < frames.length; i++) {
      const parsed = parseChunk(frames[i]!);
      expect(parsed.chunkIndex).toBe(i);
      expect(parsed.totalChunks).toBe(K);
    }

    // Enumerate ALL 35 subsets of size K=4 out of 7 shards
    const indices = [0, 1, 2, 3, 4, 5, 6];
    const subsets: number[][] = [];
    for (let a = 0; a < 7; a++) {
      for (let b = a + 1; b < 7; b++) {
        for (let c = b + 1; c < 7; c++) {
          for (let d = c + 1; d < 7; d++) {
            subsets.push([indices[a]!, indices[b]!, indices[c]!, indices[d]!]);
          }
        }
      }
    }
    expect(subsets.length).toBe(35);

    for (const subset of subsets) {
      const mgr = new ReassemblyManager();
      for (let pos = 0; pos < subset.length; pos++) {
        const prog = mgr.ingestChunk(parseChunk(frames[subset[pos]!]!));
        expect(prog.complete).toBe(pos === subset.length - 1);
        expect(prog.total).toBe(K);
      }
      const recovered = mgr.assemblePrimary(msgId);
      expect(recovered, `Failed subset [${subset.join(',')}]`).toEqual(blob);
    }
  });

  it('recovers K=1 + M=2 single-chunk payloads, enforces K+M <= 255 bounds, and decodes in < 1 ms', () => {
    const smallBlob = new Uint8Array(72).map((_, i) => (i * 11 + 5) & 0xff);
    const smallFrames = chunkPayload(smallBlob, 0x1234, PacketType.DATA_CHUNK, 2);
    expect(smallFrames.length).toBe(3);

    // Drop data chunk 0 -> recover solely from parity shard 2
    const mgrSmall = new ReassemblyManager();
    const pSmall = mgrSmall.ingestChunk(parseChunk(smallFrames[2]!));
    expect(pSmall.complete).toBe(true);
    expect(mgrSmall.assemblePrimary(0x1234)).toEqual(smallBlob);

    // Enforce K + M <= 255
    const maxData = Array.from({ length: 254 }, () => new Uint8Array([1, 2, 3, 4]));
    expect(encodeParityShards(maxData, 1).length).toBe(1);
    expect(() => encodeParityShards(maxData, 2)).toThrow(ErasureError);
    expect(() =>
      chunkPayload(new Uint8Array(254 * 134), 1, PacketType.DATA_CHUNK, 2),
    ).toThrow(ProtocolError);
    expect(() => parseChunk(new Uint8Array([0, 1, MAX_CHUNKS, 1, 0]))).toThrow(ProtocolError);

    // Performance sanity: K=12, M=4 with 4 lost data shards reconstructs in < 1 ms (after JIT warmup)
    const shards = Array.from({ length: 12 }, (_, idx) =>
      new Uint8Array(134).map((__, b) => (idx * 19 + b * 7) & 0xff),
    );
    const parity = encodeParityShards(shards, 4, 134);
    const shardMap = new Map<number, Uint8Array>();
    for (let i = 4; i < 12; i++) shardMap.set(i, shards[i]!);
    for (let p = 0; p < 4; p++) shardMap.set(12 + p, parity[p]!);

    // Warmup + average over 20 runs
    reconstructDataShards(12, shardMap, 134);
    const t0 = performance.now();
    for (let r = 0; r < 20; r++) {
      const rec = reconstructDataShards(12, shardMap, 134);
      if (rec.length !== 12) throw new Error('unexpected length');
    }
    const avgMs = (performance.now() - t0) / 20;
    expect(avgMs).toBeLessThan(1.0);
  });

  it('rejects malformed parity shard lengths and bypasses incompatible spoofed parity shards', () => {
    const blob = new Uint8Array(200); // K=2 ([134, 66]), M=2
    for (let i = 0; i < blob.length; i++) blob[i] = (i * 17 + 3) & 0xff;
    const msgId = 0x55aa;
    const frames = chunkPayload(blob, msgId, PacketType.DATA_CHUNK, 2);
    expect(frames.length).toBe(4);

    // 1. Short parity shard for K >= 2 must be discarded safely (non-throwing) on first ingest and ignored on subsequent ingest
    const mgr = new ReassemblyManager();
    const firstBad = mgr.ingestChunk({
      msgId,
      chunkIndex: 2,
      totalChunks: 2,
      pktType: PacketType.DATA_CHUNK,
      crc6: 0,
      payload: new Uint8Array([1, 2, 3, 4, 4]),
    });
    expect(firstBad.complete).toBe(false);
    expect(firstBad.received).toBe(0);
    expect(firstBad.ignoredSpoofCount).toBe(1);
    expect(mgr.activeMessageCount).toBe(0);

    // Ingest valid data[1] (66 B)
    mgr.ingestChunk(parseChunk(frames[1]!));
    // Short spoof parity[2] is ignored as spoof without poisoning progress
    const afterShortSpoof = mgr.ingestChunk({
      msgId,
      chunkIndex: 2,
      totalChunks: 2,
      pktType: PacketType.DATA_CHUNK,
      crc6: 0,
      payload: new Uint8Array([1, 2, 3, 4, 4]),
    });
    expect(afterShortSpoof.complete).toBe(false);
    expect(afterShortSpoof.ignoredSpoofCount).toBe(1);

    // 2. Spoof parity[2] with 135 B but wrong lastChunkLen=10 arrives before valid parity[3] (lastChunkLen=66)
    const badLastLenParity = new Uint8Array(135).fill(0xee);
    badLastLenParity[134] = 10; // mismatches data[1] (66 B)
    mgr.ingestChunk({
      msgId,
      chunkIndex: 2,
      totalChunks: 2,
      pktType: PacketType.DATA_CHUNK,
      crc6: 0,
      payload: badLastLenParity,
    });
    // Valid parity[3] arrives -> selectRecoveryIndices skips incompatible parity[2] and uses [1, 3]!
    const finalProg = mgr.ingestChunk(parseChunk(frames[3]!));
    expect(finalProg.complete).toBe(true);
    expect(mgr.assemblePrimary(msgId)).toEqual(blob);
  });

  it('rejects malformed parity frames at parseChunk boundary and never throws in ingestChunk', () => {
    // Build a raw frame with valid CRC6 but invalid 50B parity payload for totalChunks=3
    const badParityFrame = new Uint8Array(CHUNK_HEADER_SIZE + 50);
    badParityFrame[0] = 0x12;
    badParityFrame[1] = 0x34;
    badParityFrame[2] = 3; // parity index >= totalChunks
    badParityFrame[3] = 3; // totalChunks = 3
    badParityFrame.fill(0xaa, CHUNK_HEADER_SIZE);
    badParityFrame[badParityFrame.length - 1] = 20;
    const crc6 = computeChunkCrc6(
      badParityFrame.subarray(0, 4),
      PacketType.DATA_CHUNK,
      badParityFrame.subarray(CHUNK_HEADER_SIZE),
    );
    badParityFrame[4] = packFlagsCrc6(PacketType.DATA_CHUNK, crc6);
    expect(() => parseChunk(badParityFrame)).toThrow(ProtocolError);

    // Even if passed directly to ingestChunk, malformed parity / out-of-range frames must not throw
    const mgr = new ReassemblyManager();
    for (const badChunk of [
      {
        msgId: 0x1234,
        chunkIndex: 3,
        totalChunks: 3,
        pktType: PacketType.DATA_CHUNK,
        crc6: 0,
        payload: badParityFrame.subarray(CHUNK_HEADER_SIZE),
      },
      {
        msgId: 0x1235,
        chunkIndex: 2,
        totalChunks: 2,
        pktType: PacketType.DATA_CHUNK,
        crc6: 0,
        payload: new Uint8Array(602).fill(0x55), // invalid non-profile ROBUSTO length
      },
      {
        msgId: 0x1236,
        chunkIndex: 1,
        totalChunks: 1,
        pktType: PacketType.DATA_CHUNK,
        crc6: 0,
        payload: new Uint8Array(257).fill(0x11), // impossible 257B parity length
      },
      {
        msgId: 0x1237,
        chunkIndex: MAX_CHUNKS,
        totalChunks: 2,
        pktType: PacketType.DATA_CHUNK,
        crc6: 0,
        payload: new Uint8Array(10),
      },
    ]) {
      const p = mgr.ingestChunk(badChunk);
      expect(p.complete).toBe(false);
      expect(p.ignoredSpoofCount).toBe(1);
    }
    expect(mgr.activeMessageCount).toBe(0);
  });

  it('enforces exact 255/256/257/258 and ROBUSTO (1011/3571) parity trailer boundaries', () => {
    // 1. totalChunks=1: shardSize=255 -> 1B trailer (total 256B); shardSize=256 -> 2B trailer (total 258B)
    const blob255 = new Uint8Array(255).map((_, i) => (i * 13 + 1) & 0xff);
    const frames255 = chunkPayload(blob255, 0x2550, PacketType.DATA_CHUNK, 1, ROBUSTO_OFDM_CHUNK_DATA);
    const parity255 = parseChunk(frames255[1]!, ROBUSTO_MAX_FRAME);
    expect(parity255.payload.length).toBe(256);
    expect(parseParityTrailer(parity255.payload, 1)).toEqual({ shardSize: 255, lastChunkLen: 255 });

    const mgr255 = new ReassemblyManager();
    mgr255.ingestChunk(parity255);
    expect(mgr255.assemblePrimary(0x2550)).toEqual(blob255);

    const blob256 = new Uint8Array(256).map((_, i) => (i * 19 + 3) & 0xff);
    const frames256 = chunkPayload(blob256, 0x2560, PacketType.DATA_CHUNK, 1, ROBUSTO_OFDM_CHUNK_DATA);
    const parity256 = parseChunk(frames256[1]!, ROBUSTO_MAX_FRAME);
    expect(parity256.payload.length).toBe(258);
    expect(parseParityTrailer(parity256.payload, 1)).toEqual({ shardSize: 256, lastChunkLen: 256 });

    const mgr256 = new ReassemblyManager();
    mgr256.ingestChunk(parity256);
    expect(mgr256.assemblePrimary(0x2560)).toEqual(blob256);

    // 257B parity payload is invalid for both 1B (<=255) and 2B (>=256) trailers
    const impossible257 = new Uint8Array(257);
    impossible257[255] = 0x00;
    impossible257[256] = 255;
    expect(parseParityTrailer(impossible257, 1)).toBeNull();

    // 2. Multi-chunk ROBUSTO_OFDM (1011B) and ROBUSTO_K1 (3571B) parity trailers
    for (const [msgId, maxChunkData, blobSize] of [
      [0x3001, ROBUSTO_OFDM_CHUNK_DATA, 2500],
      [0x3002, ROBUSTO_K1_CHUNK_DATA, 8000],
    ] as const) {
      const blob = new Uint8Array(blobSize).map((_, i) => (i * 23 + 9) & 0xff);
      const frames = chunkPayload(blob, msgId, PacketType.DATA_CHUNK, 1, maxChunkData);
      const parity = parseChunk(frames[frames.length - 1]!, ROBUSTO_MAX_FRAME);
      expect(parity.payload.length).toBe(maxChunkData);
      const mgr = new ReassemblyManager();
      // Drop chunk 0 and recover from remaining data + ROBUSTO parity
      for (let i = 1; i < frames.length; i++) {
        mgr.ingestChunk(parseChunk(frames[i]!, ROBUSTO_MAX_FRAME));
      }
      expect(mgr.assemblePrimary(msgId)).toEqual(blob);
    }
  });

  it('breaks CRC6-collision FEC parity deadlock via assembleCandidateVariants and skips invalid parity in reconstructDataShards', () => {
    const blob = new Uint8Array(501).map((_, i) => (i * 31 + 5) & 0xff);
    const msgId = 0x77cc;
    const K = 4;
    const M = 2;
    const frames = chunkPayload(blob, msgId, PacketType.DATA_CHUNK, M);
    expect(frames.length).toBe(K + M);

    // Craft a real 63-bit-separated 2-bit flip on data chunk 1 that yields IDENTICAL CRC6-ITU!
    const badFrame1 = frames[1]!.slice();
    const parsedGood1 = parseChunk(frames[1]!);
    badFrame1[10] = badFrame1[10]! ^ 0x80;
    badFrame1[17] = badFrame1[17]! ^ 0x01; // 7*8 + 7 = 63 bits apart
    const parsedBad1 = parseChunk(badFrame1); // Passes CRC6 silently!
    expect(parsedBad1.crc6).toBe(parsedGood1.crc6);
    expect(parsedBad1.payload).not.toEqual(parsedGood1.payload);

    // All 4 data chunks (with chunk 1 CRC6-corrupted) + parity 4 arrive
    const mgr = new ReassemblyManager();
    mgr.ingestChunk(parseChunk(frames[0]!));
    mgr.ingestChunk(parsedBad1);
    mgr.ingestChunk(parseChunk(frames[2]!));
    mgr.ingestChunk(parseChunk(frames[3]!));
    mgr.ingestChunk(parseChunk(frames[4]!));

    // assemblePrimary returns corrupted data, but assembleCandidateVariants substitutes parity 4 and recovers intact blob!
    expect(mgr.assemblePrimary(msgId)).not.toEqual(blob);
    const variants = mgr.assembleCandidateVariants(msgId, 16);
    expect(variants.length).toBeGreaterThan(1);
    expect(variants.length).toBeLessThanOrEqual(16);
    expect(variants.some((v) => v.length === blob.length && v.every((b, i) => b === blob[i]))).toBe(
      true,
    );

    // Also test 2 simultaneous CRC6-corrupted data chunks (0 and 2) with M=2 parity shards (4 and 5)
    const badFrame0 = frames[0]!.slice();
    badFrame0[10] = badFrame0[10]! ^ 0x80;
    badFrame0[17] = badFrame0[17]! ^ 0x01;
    const badFrame2 = frames[2]!.slice();
    badFrame2[10] = badFrame2[10]! ^ 0x80;
    badFrame2[17] = badFrame2[17]! ^ 0x01;

    const mgr2 = new ReassemblyManager();
    mgr2.ingestChunk(parseChunk(badFrame0));
    mgr2.ingestChunk(parseChunk(frames[1]!));
    mgr2.ingestChunk(parseChunk(badFrame2));
    mgr2.ingestChunk(parseChunk(frames[3]!));
    mgr2.ingestChunk(parseChunk(frames[4]!));
    mgr2.ingestChunk(parseChunk(frames[5]!));
    const variants2 = mgr2.assembleCandidateVariants(msgId, 16);
    expect(
      variants2.some((v) => v.length === blob.length && v.every((b, i) => b === blob[i])),
    ).toBe(true);

    // reconstructDataShards skips wrong-length parity entries cleanly if enough valid shards exist
    const shards = [
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8]),
      new Uint8Array([9, 10, 11, 12]),
    ];
    const [p0] = encodeParityShards(shards, 1, 4);
    const shardMap = new Map<number, Uint8Array>([
      [1, shards[1]!],
      [2, shards[2]!],
      [3, new Uint8Array([0xff, 0xee])], // invalid length parity
      [4, p0!], // Wait: p0 is index 3! Let's encode 2 parity shards and pass invalid at 3, valid p1 at 4
    ]);
    const [_, p1] = encodeParityShards(shards, 2, 4);
    shardMap.set(4, p1!);
    const recovered = reconstructDataShards(3, shardMap, 4);
    expect(recovered).toEqual(shards);
  });

  it('protects active multi-chunk transfers from 1-chunk LRU DoS and enforces CTRL_NACK/KEYX headers', () => {
    expect(DEFAULT_MAX_CONCURRENT_MESSAGES).toBe(16);

    const mgr = new ReassemblyManager();
    // Active 4-chunk transfer with 2 chunks received so far
    const activeBlob = new Uint8Array(500).fill(0x5c);
    const activeFrames = chunkPayload(activeBlob, 0x9999);
    expect(activeFrames.length).toBe(4);
    mgr.ingestChunk(parseChunk(activeFrames[0]!));
    mgr.ingestChunk(parseChunk(activeFrames[1]!));

    // Flood with 24 single-chunk noise messages (exceeding 16-slot capacity)
    for (let i = 1; i <= 24; i++) {
      const noise = chunkPayload(new Uint8Array([i]), 0x1000 + i);
      mgr.ingestChunk(parseChunk(noise[0]!));
    }

    // Active multi-chunk transfer MUST survive noise flood and complete cleanly
    expect(mgr.activeMessageCount).toBe(16);
    expect(mgr.getProgress(0x9999)).not.toBeNull();
    mgr.ingestChunk(parseChunk(activeFrames[2]!));
    const doneProg = mgr.ingestChunk(parseChunk(activeFrames[3]!));
    expect(doneProg.complete).toBe(true);
    expect(mgr.assemblePrimary(0x9999)).toEqual(activeBlob);

    // CTRL_NACK and CTRL_KEYX must enforce chunkIndex=0 && totalChunks=1
    const nackValid = parseChunk(buildNackPacket(0x1111, 4, [2]));
    expect(() => parseNackPacket({ ...nackValid, chunkIndex: 1 })).toThrow(ProtocolError);
    expect(() => parseNackPacket({ ...nackValid, totalChunks: 2 })).toThrow(ProtocolError);

    const keyxValid = parseChunk(buildKeyxPacket(0x2222, new Uint8Array([1, 2, 3])));
    expect(() => parseKeyxPacket({ ...keyxValid, chunkIndex: 1 })).toThrow(ProtocolError);
    expect(() => parseKeyxPacket({ ...keyxValid, totalChunks: 2 })).toThrow(ProtocolError);
  });
});

describe('Envelope ANMF WebP bombs, JPEG SOF parsing, and combined size cap', () => {
  function makeAnimatedWebP(options: {
    canvasWidth: number;
    canvasHeight: number;
    frames: ReadonlyArray<{
      frameWidth: number;
      frameHeight: number;
      bitstreamWidth: number;
      bitstreamHeight: number;
    }>;
  }): Uint8Array {
    const vp8x = new Uint8Array(8 + 10);
    vp8x.set([0x56, 0x50, 0x38, 0x58], 0); // VP8X
    vp8x[4] = 10;
    vp8x[8] = 0x02; // animation flag
    const cw = options.canvasWidth - 1;
    const ch = options.canvasHeight - 1;
    vp8x[12] = cw & 0xff;
    vp8x[13] = (cw >> 8) & 0xff;
    vp8x[14] = (cw >> 16) & 0xff;
    vp8x[15] = ch & 0xff;
    vp8x[16] = (ch >> 8) & 0xff;
    vp8x[17] = (ch >> 16) & 0xff;

    const anmfChunks: Uint8Array[] = [];
    for (const f of options.frames) {
      // Nested VP8L (even-sized 6B payload -> 14B chunk)
      const vp8lSub = new Uint8Array(8 + 6);
      vp8lSub.set([0x56, 0x50, 0x38, 0x4c], 0);
      vp8lSub[4] = 6;
      vp8lSub[8] = 0x2f;
      const bits = ((f.bitstreamWidth - 1) & 0x3fff) | (((f.bitstreamHeight - 1) & 0x3fff) << 14);
      vp8lSub[9] = bits & 0xff;
      vp8lSub[10] = (bits >> 8) & 0xff;
      vp8lSub[11] = (bits >> 16) & 0xff;
      vp8lSub[12] = (bits >> 24) & 0xff;

      const payloadLen = 16 + vp8lSub.length;
      const anmf = new Uint8Array(8 + payloadLen);
      anmf.set([0x41, 0x4e, 0x4d, 0x46], 0); // ANMF
      anmf[4] = payloadLen & 0xff;
      anmf[5] = (payloadLen >> 8) & 0xff;
      const fw = f.frameWidth - 1;
      const fh = f.frameHeight - 1;
      anmf[8 + 6] = fw & 0xff;
      anmf[8 + 7] = (fw >> 8) & 0xff;
      anmf[8 + 8] = (fw >> 16) & 0xff;
      anmf[8 + 9] = fh & 0xff;
      anmf[8 + 10] = (fh >> 8) & 0xff;
      anmf[8 + 11] = (fh >> 16) & 0xff;
      anmf.set(vp8lSub, 8 + 16);
      anmfChunks.push(anmf);
    }

    const totalLen = 12 + vp8x.length + anmfChunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(totalLen);
    out.set([0x52, 0x49, 0x46, 0x46], 0);
    const riffSize = totalLen - 8;
    out[4] = riffSize & 0xff;
    out[5] = (riffSize >> 8) & 0xff;
    out[6] = (riffSize >> 16) & 0xff;
    out[7] = (riffSize >> 24) & 0xff;
    out.set([0x57, 0x45, 0x42, 0x50], 8);
    let off = 12;
    out.set(vp8x, off);
    off += vp8x.length;
    for (const c of anmfChunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  it('validates animated WebP ANMF frames, rejects ANMF dimension/RGBA/count bombs, and checks RIFF size', async () => {
    const validAnim = makeAnimatedWebP({
      canvasWidth: 128,
      canvasHeight: 96,
      frames: [{ frameWidth: 128, frameHeight: 96, bitstreamWidth: 128, bitstreamHeight: 96 }],
    });
    const encoded = await encodeEnvelope({ imageBytes: validAnim, unixTimeSec: 100 });
    expect((await decodeEnvelope(encoded)).imageFormat).toBe(ImageFormat.WEBP);

    // 1. VP8X canvas 100x100 hiding an ANMF frame > 2048 px
    const anmfHeaderBomb = makeAnimatedWebP({
      canvasWidth: 100,
      canvasHeight: 100,
      frames: [{ frameWidth: 2049, frameHeight: 100, bitstreamWidth: 100, bitstreamHeight: 100 }],
    });
    expect(() => parseAndValidateImageDimensions(anmfHeaderBomb, ImageFormat.WEBP)).toThrow(
      EnvelopeError,
    );
    await expect(encodeEnvelope({ imageBytes: anmfHeaderBomb })).rejects.toThrow(EnvelopeError);

    // 2. VP8X & ANMF header 100x100 hiding a nested VP8L > 2048 px
    const nestedBomb = makeAnimatedWebP({
      canvasWidth: 100,
      canvasHeight: 100,
      frames: [{ frameWidth: 100, frameHeight: 100, bitstreamWidth: 2049, bitstreamHeight: 100 }],
    });
    expect(() => parseAndValidateImageDimensions(nestedBomb, ImageFormat.WEBP)).toThrow(
      EnvelopeError,
    );

    // 3. Multiple 2048x2048 ANMF frames exceeding 16 MB cumulative RGBA footprint
    const cumulativeRgbaBomb = makeAnimatedWebP({
      canvasWidth: 2048,
      canvasHeight: 2048,
      frames: [
        { frameWidth: 2048, frameHeight: 2048, bitstreamWidth: 2048, bitstreamHeight: 2048 },
        { frameWidth: 2048, frameHeight: 2048, bitstreamWidth: 2048, bitstreamHeight: 2048 },
      ],
    });
    expect(() => parseAndValidateImageDimensions(cumulativeRgbaBomb, ImageFormat.WEBP)).toThrow(
      EnvelopeError,
    );

    // 4. > 64 ANMF frames rejected
    const tooManyFrames = makeAnimatedWebP({
      canvasWidth: 32,
      canvasHeight: 32,
      frames: Array.from({ length: 65 }, () => ({
        frameWidth: 32,
        frameHeight: 32,
        bitstreamWidth: 32,
        bitstreamHeight: 32,
      })),
    });
    expect(() => parseAndValidateImageDimensions(tooManyFrames, ImageFormat.WEBP)).toThrow(
      EnvelopeError,
    );

    // 5. Inconsistent RIFF length rejected
    const badRiff = makeSyntheticWebP(64, 128, 96);
    badRiff[4] = (badRiff[4]! + 4) & 0xff;
    expect(() => parseAndValidateImageDimensions(badRiff, ImageFormat.WEBP)).toThrow(EnvelopeError);
  });

  it('inspects JPEG SOF headers past SOS, enforces segLen >= 8 + 3*Nf, and bounds combined text+image cap', async () => {
    // 1. JPEG with valid SOF0 100x100 before SOS, and bomb SOF2 2049x2049 AFTER SOS
    const sofValid = new Uint8Array([0xff, 0xc0, 0x00, 0x0b, 8, 0, 100, 0, 100, 1, 1, 0x11, 0]);
    const sos = new Uint8Array([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0x00, 0x34]);
    const sofBomb = new Uint8Array([
      0xff,
      0xc2,
      0x00,
      0x0b,
      8,
      (2049 >> 8) & 0xff,
      2049 & 0xff,
      0,
      100,
      1,
      1,
      0x11,
      0,
    ]);
    const eoi = new Uint8Array([0xff, 0xd9]);
    const multiScanBomb = new Uint8Array(2 + sofValid.length + sos.length + sofBomb.length + eoi.length);
    multiScanBomb[0] = 0xff;
    multiScanBomb[1] = 0xd8;
    let p = 2;
    for (const part of [sofValid, sos, sofBomb, eoi]) {
      multiScanBomb.set(part, p);
      p += part.length;
    }
    expect(() => parseAndValidateImageDimensions(multiScanBomb, ImageFormat.JPEG)).toThrow(
      EnvelopeError,
    );

    // 2. JPEG SOF with segLen < 8 + 3*Nf (Nf=2 requires >= 14, give segLen=11)
    const badNfJpeg = makeSyntheticJpeg(32, 128, 96, 0xc0);
    badNfJpeg[11] = 2; // Nf = 2 while segLen = 11 (< 14)
    expect(() => parseAndValidateImageDimensions(badNfJpeg, ImageFormat.JPEG)).toThrow(EnvelopeError);

    // 3. Combined decompressed textBytes + imageBytes > MAX_PLAINTEXT_ENVELOPE_SIZE rejected
    const img = makeSyntheticWebP(1000, 128, 96);
    const bigText = 'X'.repeat(MAX_PLAINTEXT_ENVELOPE_SIZE - img.length + 100);
    await expect(encodeEnvelope({ text: bigText, imageBytes: img })).rejects.toThrow(EnvelopeError);

    // Craft compressed envelope whose wire size < 34,330 B but decompressed text + image > 34,330 B
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const writeP = writer.write(new TextEncoder().encode(bigText)).then(() => writer.close());
    const zChunks: Uint8Array[] = [];
    let zLen = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      zChunks.push(value);
      zLen += value.byteLength;
    }
    await writeP;
    const rawCombined = new Uint8Array(7 + zLen + img.length);
    rawCombined[0] =
      FLAG_ENVELOPE_V1 |
      FLAG_HAS_TEXT |
      FLAG_HAS_IMAGE |
      FLAG_TEXT_DEFLATE |
      (ImageFormat.WEBP << IMAGE_FORMAT_SHIFT);
    new DataView(rawCombined.buffer).setUint32(1, 100, false);
    new DataView(rawCombined.buffer).setUint16(5, zLen, false);
    let zOff = 7;
    for (const c of zChunks) {
      rawCombined.set(c, zOff);
      zOff += c.byteLength;
    }
    rawCombined.set(img, 7 + zLen);
    await expect(decodeEnvelope(rawCombined)).rejects.toThrow(EnvelopeError);
  });
});
