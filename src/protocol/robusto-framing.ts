import { PacketType, ROBUSTO_MAX_FRAME } from './constants.js';

export const ROBUSTO_L2_MAGIC_0 = 0x53; // 'S'
export const ROBUSTO_L2_MAGIC_1 = 0x52; // 'R'
export const ROBUSTO_L2_VERSION = 1;
export const ROBUSTO_L2_HEADER_SIZE = 8; // 2B magic + 1B ver/pktType + 2B msgId + 2B exactByteLen + 1B crc8
export const ROBUSTO_L2_MAX_PAYLOAD = ROBUSTO_MAX_FRAME; // 3576 <= ROBUSTO_MAX_FRAME

export class RobustoFramingError extends Error {
  readonly code:
    | 'INVALID_HEADER'
    | 'INVALID_MAGIC'
    | 'UNSUPPORTED_VERSION'
    | 'INVALID_LENGTH'
    | 'CRC8_MISMATCH';

  constructor(
    code:
      | 'INVALID_HEADER'
      | 'INVALID_MAGIC'
      | 'UNSUPPORTED_VERSION'
      | 'INVALID_LENGTH'
      | 'CRC8_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'RobustoFramingError';
    this.code = code;
  }
}

/**
 * Deterministic CRC-8 (SMBUS / ATM HEC, poly 0x07, init 0x00).
 */
export function crc8Smbus(data: Uint8Array, initial = 0x00): number {
  let crc = initial & 0xff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

export function computeRobustoL2Crc8(headerPrefix7: Uint8Array, payload: Uint8Array): number {
  const afterHeader = crc8Smbus(headerPrefix7, 0x00);
  return crc8Smbus(payload, afterHeader);
}

/**
 * Wraps an application Layer-2 frame (5B chunker header + slice/control payload) inside the
 * 8-byte ROBUSTO exact-length framing header:
 *   [0]    0x53 ('S')
 *   [1]    0x52 ('R')
 *   [2]    (version << 4) | (pktType & 0x0f)
 *   [3..4] msgId (uint16 big-endian)
 *   [5..6] exactByteLen (uint16 big-endian)
 *   [7]    crc8 over bytes [0..6] || payload[0..exactByteLen-1]
 *
 * This guarantees trailing 0x00 padding emitted by stock ROBUSTO COFDM is always stripped
 * cleanly to exactByteLen while preserving any legitimate trailing 0x00 bytes inside payload.
 */
export function packRobustoL2Frame(
  payload: Uint8Array,
  msgId: number,
  pktType: PacketType,
): Uint8Array {
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xffff) {
    throw new RobustoFramingError('INVALID_HEADER', 'msgId must be a uint16 (0..65535)');
  }
  if (
    pktType !== PacketType.DATA_CHUNK &&
    pktType !== PacketType.CTRL_NACK &&
    pktType !== PacketType.CTRL_ACK &&
    pktType !== PacketType.CTRL_KEYX
  ) {
    throw new RobustoFramingError(
      'INVALID_HEADER',
      `pktType must be a valid PacketType (0..3), got ${String(pktType)}`,
    );
  }
  if (payload.length < 1 || payload.length > ROBUSTO_L2_MAX_PAYLOAD) {
    throw new RobustoFramingError(
      'INVALID_LENGTH',
      `ROBUSTO L2 payload (${payload.length} B) must be in 1..${ROBUSTO_L2_MAX_PAYLOAD}`,
    );
  }

  const out = new Uint8Array(ROBUSTO_L2_HEADER_SIZE + payload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, ROBUSTO_L2_MAGIC_0);
  view.setUint8(1, ROBUSTO_L2_MAGIC_1);
  view.setUint8(2, ((ROBUSTO_L2_VERSION & 0x0f) << 4) | (pktType & 0x0f));
  view.setUint16(3, msgId, false);
  view.setUint16(5, payload.length, false);
  view.setUint8(7, computeRobustoL2Crc8(out.subarray(0, 7), payload));
  out.set(payload, ROBUSTO_L2_HEADER_SIZE);
  return out;
}

export interface UnpackedRobustoL2Frame {
  readonly version: number;
  readonly pktType: PacketType;
  readonly msgId: number;
  readonly exactByteLen: number;
  readonly payload: Uint8Array;
}

/**
 * Validates the 8-byte ROBUSTO Layer-2 framing header and strips trailing 0x00 padding
 * down to exactByteLen.
 */
export function unpackRobustoL2Frame(rawRobustoPayload: Uint8Array): UnpackedRobustoL2Frame {
  if (rawRobustoPayload.length < ROBUSTO_L2_HEADER_SIZE + 1) {
    throw new RobustoFramingError(
      'INVALID_LENGTH',
      `ROBUSTO L2 buffer (${rawRobustoPayload.length} B) shorter than minimum 9 bytes`,
    );
  }

  const view = new DataView(
    rawRobustoPayload.buffer,
    rawRobustoPayload.byteOffset,
    rawRobustoPayload.byteLength,
  );
  if (view.getUint8(0) !== ROBUSTO_L2_MAGIC_0 || view.getUint8(1) !== ROBUSTO_L2_MAGIC_1) {
    throw new RobustoFramingError('INVALID_MAGIC', 'Missing 0x53 0x52 ROBUSTO L2 magic bytes');
  }

  const verType = view.getUint8(2);
  const version = (verType >>> 4) & 0x0f;
  if (version !== ROBUSTO_L2_VERSION) {
    throw new RobustoFramingError('UNSUPPORTED_VERSION', `Unsupported ROBUSTO L2 version ${version}`);
  }
  const pktType = (verType & 0x0f) as PacketType;
  if (
    pktType !== PacketType.DATA_CHUNK &&
    pktType !== PacketType.CTRL_NACK &&
    pktType !== PacketType.CTRL_ACK &&
    pktType !== PacketType.CTRL_KEYX
  ) {
    throw new RobustoFramingError('INVALID_HEADER', `Unsupported ROBUSTO L2 packet type ${pktType}`);
  }

  const msgId = view.getUint16(3, false);
  const exactByteLen = view.getUint16(5, false);
  if (
    exactByteLen < 1 ||
    exactByteLen > ROBUSTO_L2_MAX_PAYLOAD ||
    ROBUSTO_L2_HEADER_SIZE + exactByteLen > rawRobustoPayload.length
  ) {
    throw new RobustoFramingError(
      'INVALID_LENGTH',
      `exactByteLen=${exactByteLen} exceeds bounds (1..${ROBUSTO_L2_MAX_PAYLOAD}, buf=${rawRobustoPayload.length} B)`,
    );
  }

  const expectedCrc8 = view.getUint8(7);
  const exactSlice = rawRobustoPayload.slice(
    ROBUSTO_L2_HEADER_SIZE,
    ROBUSTO_L2_HEADER_SIZE + exactByteLen,
  );
  const actualCrc8 = computeRobustoL2Crc8(rawRobustoPayload.subarray(0, 7), exactSlice);
  if (actualCrc8 !== expectedCrc8) {
    throw new RobustoFramingError(
      'CRC8_MISMATCH',
      `ROBUSTO L2 CRC8 mismatch (got 0x${actualCrc8.toString(16)}, expected 0x${expectedCrc8.toString(16)})`,
    );
  }

  return {
    version,
    pktType,
    msgId,
    exactByteLen,
    payload: exactSlice,
  };
}
