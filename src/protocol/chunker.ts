import {
  CHUNK_HEADER_SIZE,
  MAX_CHUNKS,
  MAX_CHUNK_DATA,
  MAX_GGWAVE_FRAME,
  PacketType,
  ROBUSTO_K1_CHUNK_DATA,
  ROBUSTO_MAX_CHUNK_DATA,
  ROBUSTO_OFDM_CHUNK_DATA,
} from './constants.js';
import { computeChunkCrc6, packFlagsCrc6, unpackFlagsCrc6 } from './crc6.js';
import { encodeParityShards } from './erasure-gf256.js';

export const RS_DATA_CHUNK_SIZE = MAX_CHUNK_DATA - 1; // 134 bytes when RS parity is enabled (reserves 1B lastChunkLen in parity frames)

const VALID_MULTI_CHUNK_PARITY_LENGTHS = new Set<number>([
  MAX_CHUNK_DATA,
  ROBUSTO_OFDM_CHUNK_DATA,
  ROBUSTO_K1_CHUNK_DATA,
]);

/**
 * Validates and parses the 1-byte (shardSize <= 255 -> total <= 256 B) or
 * 2-byte BE (shardSize >= 256 -> total >= 258 B) parity trailer emitted by `chunkPayload`.
 * For multi-chunk payloads (`totalChunks >= 2`), only the protocol shard lengths
 * (135 B ggwave, 1011 B ROBUSTO OFDM, 3571 B ROBUSTO K1) are accepted.
 */
export function parseParityTrailer(
  buf: Uint8Array,
  totalChunks: number,
): { readonly shardSize: number; readonly lastChunkLen: number } | null {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    return null;
  }

  if (totalChunks === 1) {
    if (buf.length >= 2 && buf.length <= 256) {
      const sSize = buf.length - 1;
      const lLen = buf[sSize]!;
      return lLen === sSize ? { shardSize: sSize, lastChunkLen: lLen } : null;
    }
    if (buf.length >= 258 && buf.length <= ROBUSTO_MAX_CHUNK_DATA) {
      const sSize = buf.length - 2;
      const lLen = ((buf[sSize]! << 8) | buf[sSize + 1]!) >>> 0;
      return lLen === sSize ? { shardSize: sSize, lastChunkLen: lLen } : null;
    }
    return null;
  }

  if (!VALID_MULTI_CHUNK_PARITY_LENGTHS.has(buf.length)) {
    return null;
  }

  if (buf.length <= 256) {
    const sSize = buf.length - 1;
    const lLen = buf[sSize]!;
    return lLen >= 1 && lLen <= sSize ? { shardSize: sSize, lastChunkLen: lLen } : null;
  }

  const sSize = buf.length - 2;
  const lLen = ((buf[sSize]! << 8) | buf[sSize + 1]!) >>> 0;
  return lLen >= 1 && lLen <= sSize ? { shardSize: sSize, lastChunkLen: lLen } : null;
}

export interface ParsedChunk {
  readonly msgId: number;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly pktType: PacketType;
  readonly crc6: number;
  readonly payload: Uint8Array;
}

export class ProtocolError extends Error {
  readonly code: 'INVALID_FRAME_SIZE' | 'CRC_MISMATCH' | 'INVALID_HEADER' | 'INVALID_PAYLOAD';

  constructor(
    code: 'INVALID_FRAME_SIZE' | 'CRC_MISMATCH' | 'INVALID_HEADER' | 'INVALID_PAYLOAD',
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

function buildFrame(
  msgId: number,
  chunkIndex: number,
  totalChunks: number,
  pktType: PacketType,
  payload: Uint8Array,
  maxChunkData: number = MAX_CHUNK_DATA,
): Uint8Array {
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xffff) {
    throw new ProtocolError('INVALID_HEADER', 'msgId must be a uint16 (0..65535)');
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new ProtocolError('INVALID_HEADER', `totalChunks must be in 1..${MAX_CHUNKS}`);
  }
  const maxAllowedIdx = pktType === PacketType.DATA_CHUNK ? MAX_CHUNKS - 1 : totalChunks - 1;
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > maxAllowedIdx) {
    throw new ProtocolError(
      'INVALID_HEADER',
      pktType === PacketType.DATA_CHUNK
        ? `chunkIndex must be in 0..${MAX_CHUNKS - 1}`
        : 'chunkIndex must be in 0..totalChunks-1',
    );
  }
  if (payload.length > maxChunkData) {
    throw new ProtocolError('INVALID_FRAME_SIZE', `Chunk payload exceeds ${maxChunkData} bytes`);
  }

  const frame = new Uint8Array(CHUNK_HEADER_SIZE + payload.length);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint16(0, msgId, false);
  view.setUint8(2, chunkIndex);
  view.setUint8(3, totalChunks);

  const crc6 = computeChunkCrc6(frame.subarray(0, 4), pktType, payload);
  view.setUint8(4, packFlagsCrc6(pktType, crc6));
  frame.set(payload, CHUNK_HEADER_SIZE);
  return frame;
}

/**
 * Splits an EncryptedBlob into frames with 5-byte headers:
 *   MSG_ID (2B BE) | CHUNK_INDEX (1B) | TOTAL_CHUNKS (1B) | FLAGS_CRC6 (1B) | PAYLOAD (<= maxChunkData)
 *
 * Defaults to ggwave's 135 B data ceiling (140 B frame), and supports larger ROBUSTO COFDM
 * chunks (e.g. 1,011 B for Turbo OFDM or 3,571 B for Turbo K1).
 *
 * When `parityChunks > 0`, appends M systematic Cauchy GF(256) parity frames at indices K..K+M-1
 * with `totalChunks = K` (`K + M <= 255`) carrying `[parityBytes(shardSize) | lastChunkLen(1B or 2B BE)]`.
 */
export function chunkPayload(
  blob: Uint8Array,
  msgId: number,
  pktType: PacketType = PacketType.DATA_CHUNK,
  parityChunks = 0,
  maxChunkData: number = MAX_CHUNK_DATA,
): Uint8Array[] {
  if (blob.length === 0) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Cannot chunk an empty payload');
  }
  if (!Number.isInteger(maxChunkData) || maxChunkData < 2 || maxChunkData > ROBUSTO_MAX_CHUNK_DATA) {
    throw new ProtocolError(
      'INVALID_HEADER',
      `maxChunkData must be an integer in 2..${ROBUSTO_MAX_CHUNK_DATA}`,
    );
  }
  if (!Number.isInteger(parityChunks) || parityChunks < 0 || parityChunks >= MAX_CHUNKS) {
    throw new ProtocolError('INVALID_HEADER', `parityChunks must be an integer in 0..${MAX_CHUNKS - 1}`);
  }
  if (parityChunks > 0 && pktType !== PacketType.DATA_CHUNK) {
    throw new ProtocolError('INVALID_HEADER', 'Parity chunks are only supported for DATA_CHUNK packets');
  }

  const maxTotalBlob = MAX_CHUNKS * maxChunkData;
  if (parityChunks === 0) {
    if (blob.length > maxTotalBlob) {
      throw new ProtocolError(
        'INVALID_PAYLOAD',
        `Payload (${blob.length} B) exceeds maximum ${maxTotalBlob} B`,
      );
    }

    const totalChunks = Math.ceil(blob.length / maxChunkData);
    const frames: Uint8Array[] = [];

    for (let i = 0; i < totalChunks; i++) {
      const start = i * maxChunkData;
      const end = Math.min(start + maxChunkData, blob.length);
      const slice = blob.subarray(start, end);
      frames.push(buildFrame(msgId, i, totalChunks, pktType, slice, maxChunkData));
    }
    return frames;
  }

  const trailerBytes = maxChunkData > 255 ? 2 : 1;
  const rsDataSize = maxChunkData - trailerBytes;
  const totalChunks = Math.ceil(blob.length / rsDataSize);
  if (totalChunks + parityChunks > MAX_CHUNKS) {
    throw new ProtocolError(
      'INVALID_PAYLOAD',
      `Data chunks (${totalChunks}) + parity chunks (${parityChunks}) exceeds ${MAX_CHUNKS}`,
    );
  }

  const dataShards: Uint8Array[] = [];
  const frames: Uint8Array[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const start = i * rsDataSize;
    const end = Math.min(start + rsDataSize, blob.length);
    const slice = blob.subarray(start, end);
    dataShards.push(slice);
    frames.push(buildFrame(msgId, i, totalChunks, pktType, slice, maxChunkData));
  }

  const shardSize = totalChunks === 1 ? blob.length : rsDataSize;
  const lastChunkLen = dataShards[totalChunks - 1]!.length;
  const shardTrailerBytes = shardSize > 255 ? 2 : 1;
  const parityShards = encodeParityShards(dataShards, parityChunks, shardSize);

  for (let p = 0; p < parityChunks; p++) {
    const parityPayload = new Uint8Array(shardSize + shardTrailerBytes);
    parityPayload.set(parityShards[p]!, 0);
    if (shardTrailerBytes === 2) {
      parityPayload[shardSize] = (lastChunkLen >>> 8) & 0xff;
      parityPayload[shardSize + 1] = lastChunkLen & 0xff;
    } else {
      parityPayload[shardSize] = lastChunkLen;
    }
    frames.push(buildFrame(msgId, totalChunks + p, totalChunks, pktType, parityPayload, maxChunkData));
  }
  return frames;
}

/**
 * Parses and CRC6-validates a raw application frame (<= maxFrameSize, default 140 bytes).
 */
export function parseChunk(
  frame: Uint8Array,
  maxFrameSize: number = MAX_GGWAVE_FRAME,
): ParsedChunk {
  if (frame.length < CHUNK_HEADER_SIZE || frame.length > maxFrameSize) {
    throw new ProtocolError(
      'INVALID_FRAME_SIZE',
      `Frame length (${frame.length}) must be within ${CHUNK_HEADER_SIZE}..${maxFrameSize} bytes`,
    );
  }

  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const msgId = view.getUint16(0, false);
  const chunkIndex = view.getUint8(2);
  const totalChunks = view.getUint8(3);
  const flagsCrc6 = view.getUint8(4);
  const { pktType, crc6 } = unpackFlagsCrc6(flagsCrc6);
  const payload = frame.slice(CHUNK_HEADER_SIZE);

  const expectedCrc6 = computeChunkCrc6(frame.subarray(0, 4), pktType, payload);
  if (crc6 !== expectedCrc6) {
    throw new ProtocolError(
      'CRC_MISMATCH',
      `CRC6 mismatch on msgId=${msgId} chunk=${chunkIndex} (got ${crc6}, expected ${expectedCrc6})`,
    );
  }

  if (totalChunks < 1) {
    throw new ProtocolError('INVALID_HEADER', 'totalChunks must be >= 1');
  }
  if (pktType === PacketType.DATA_CHUNK) {
    if (chunkIndex >= MAX_CHUNKS) {
      throw new ProtocolError('INVALID_HEADER', `DATA_CHUNK chunkIndex must be < ${MAX_CHUNKS}`);
    }
    if (payload.length === 0) {
      throw new ProtocolError('INVALID_PAYLOAD', 'DATA_CHUNK payload cannot be empty');
    }
    if (chunkIndex >= totalChunks && parseParityTrailer(payload, totalChunks) === null) {
      throw new ProtocolError('INVALID_PAYLOAD', 'Invalid parity DATA_CHUNK payload or trailer');
    }
  } else if (chunkIndex >= totalChunks) {
    throw new ProtocolError('INVALID_HEADER', 'chunkIndex must be < totalChunks');
  }

  return {
    msgId,
    chunkIndex,
    totalChunks,
    pktType,
    crc6,
    payload,
  };
}

/**
 * Builds a CTRL_ACK frame acknowledging receipt of all chunks for msgId.
 */
export function buildAckPacket(msgId: number, totalChunks: number): Uint8Array {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new ProtocolError('INVALID_HEADER', 'totalChunks must be in 1..255');
  }
  const payload = new Uint8Array([totalChunks, 0x01]);
  return buildFrame(msgId, 0, 1, PacketType.CTRL_ACK, payload);
}

export function parseAckPacket(chunk: ParsedChunk): { msgId: number; totalChunksAcked: number } {
  if (chunk.pktType !== PacketType.CTRL_ACK) {
    throw new ProtocolError('INVALID_HEADER', 'Expected CTRL_ACK packet type');
  }
  if (chunk.chunkIndex !== 0 || chunk.totalChunks !== 1) {
    throw new ProtocolError('INVALID_HEADER', 'CTRL_ACK must have chunkIndex=0 and totalChunks=1');
  }
  if (chunk.payload.length !== 2 || chunk.payload[1] !== 0x01) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Malformed CTRL_ACK payload');
  }
  const totalChunksAcked = chunk.payload[0]!;
  if (totalChunksAcked < 1) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Invalid totalChunksAcked in CTRL_ACK');
  }
  return { msgId: chunk.msgId, totalChunksAcked };
}

/**
 * Builds a CTRL_NACK frame requesting selective retransmission of missing chunk indices.
 * Up to 134 missing chunk indices fit in a single CTRL_NACK frame (1B totalChunks + 134B indices).
 */
export function buildNackPacket(
  msgId: number,
  totalChunks: number,
  missingIndices: readonly number[],
): Uint8Array {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new ProtocolError('INVALID_HEADER', 'totalChunks must be in 1..255');
  }
  const uniqueSorted = Array.from(new Set(missingIndices)).sort((a, b) => a - b);
  if (uniqueSorted.length === 0) {
    throw new ProtocolError('INVALID_PAYLOAD', 'CTRL_NACK requires at least 1 missing index');
  }
  for (const idx of uniqueSorted) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) {
      throw new ProtocolError('INVALID_PAYLOAD', `Missing index ${idx} out of range 0..${totalChunks - 1}`);
    }
  }
  const capped = uniqueSorted.slice(0, MAX_CHUNK_DATA - 1);
  const payload = new Uint8Array(1 + capped.length);
  payload[0] = totalChunks;
  for (let i = 0; i < capped.length; i++) {
    payload[1 + i] = capped[i]!;
  }
  return buildFrame(msgId, 0, 1, PacketType.CTRL_NACK, payload);
}

export function parseNackPacket(chunk: ParsedChunk): {
  msgId: number;
  totalChunks: number;
  missingIndices: number[];
} {
  if (chunk.pktType !== PacketType.CTRL_NACK) {
    throw new ProtocolError('INVALID_HEADER', 'Expected CTRL_NACK packet type');
  }
  if (chunk.chunkIndex !== 0 || chunk.totalChunks !== 1) {
    throw new ProtocolError('INVALID_HEADER', 'CTRL_NACK must have chunkIndex=0 and totalChunks=1');
  }
  if (chunk.payload.length < 2) {
    throw new ProtocolError('INVALID_PAYLOAD', 'CTRL_NACK payload too short');
  }
  const totalChunks = chunk.payload[0]!;
  if (totalChunks < 1) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Invalid totalChunks in CTRL_NACK');
  }
  const missingSet = new Set<number>();
  for (let i = 1; i < chunk.payload.length; i++) {
    const idx = chunk.payload[i]!;
    if (idx >= totalChunks) {
      throw new ProtocolError('INVALID_PAYLOAD', 'NACK index exceeds declared totalChunks');
    }
    missingSet.add(idx);
  }
  return {
    msgId: chunk.msgId,
    totalChunks,
    missingIndices: Array.from(missingSet).sort((a, b) => a - b),
  };
}

/**
 * Wraps an over-the-air key exchange packet (KEYX_INIT / KEYX_REPLY / KEYX_WRAP) in a CTRL_KEYX frame.
 */
export function buildKeyxPacket(msgId: number, keyxPayload: Uint8Array): Uint8Array {
  if (keyxPayload.length === 0 || keyxPayload.length > MAX_CHUNK_DATA) {
    throw new ProtocolError(
      'INVALID_PAYLOAD',
      `KEYX payload (${keyxPayload.length} B) must be 1..${MAX_CHUNK_DATA} bytes`,
    );
  }
  return buildFrame(msgId, 0, 1, PacketType.CTRL_KEYX, keyxPayload);
}

export function parseKeyxPacket(chunk: ParsedChunk): { msgId: number; keyxPayload: Uint8Array } {
  if (chunk.pktType !== PacketType.CTRL_KEYX) {
    throw new ProtocolError('INVALID_HEADER', 'Expected CTRL_KEYX packet type');
  }
  if (chunk.chunkIndex !== 0 || chunk.totalChunks !== 1) {
    throw new ProtocolError('INVALID_HEADER', 'CTRL_KEYX must have chunkIndex=0 and totalChunks=1');
  }
  if (chunk.payload.length === 0) {
    throw new ProtocolError('INVALID_PAYLOAD', 'Empty CTRL_KEYX payload');
  }
  return {
    msgId: chunk.msgId,
    keyxPayload: chunk.payload.slice(),
  };
}
