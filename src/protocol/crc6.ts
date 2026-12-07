import { PacketType } from './constants.js';

const CRC6_POLY = 0x03; // x^6 + x + 1 (CRC-6-ITU)
const CRC6_MASK = 0x3f;

/**
 * Computes deterministic 6-bit CRC6-ITU (polynomial 0x03, init 0x00, MSB-first).
 */
export function crc6Itu(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i]!;
    for (let bit = 7; bit >= 0; bit--) {
      const inBit = (byte >> bit) & 1;
      const topBit = (crc >> 5) & 1;
      crc = (crc << 1) & CRC6_MASK;
      if ((topBit ^ inBit) !== 0) {
        crc ^= CRC6_POLY;
      }
    }
  }
  return crc & CRC6_MASK;
}

/**
 * Packs 2-bit PacketType (bits 7..6) and 6-bit CRC6 (bits 5..0) into byte 4 (FLAGS_CRC6).
 */
export function packFlagsCrc6(pktType: PacketType, crc6: number): number {
  return ((pktType & 0x03) << 6) | (crc6 & CRC6_MASK);
}

/**
 * Unpacks byte 4 (FLAGS_CRC6) into 2-bit PacketType and 6-bit CRC6.
 */
export function unpackFlagsCrc6(flagsCrc6: number): { pktType: PacketType; crc6: number } {
  const pktType = ((flagsCrc6 >> 6) & 0x03) as PacketType;
  const crc6 = flagsCrc6 & CRC6_MASK;
  return { pktType, crc6 };
}

/**
 * Computes CRC6 over the first 4 header bytes (MSG_ID[0..1], CHUNK_INDEX, TOTAL_CHUNKS),
 * the 2-bit PacketType in bits 7..6, and the entire chunk payload.
 */
export function computeChunkCrc6(
  headerFirst4: Uint8Array,
  pktType: PacketType,
  payload: Uint8Array,
): number {
  if (headerFirst4.length < 4) {
    throw new RangeError('headerFirst4 must contain at least 4 bytes');
  }
  const input = new Uint8Array(5 + payload.length);
  input[0] = headerFirst4[0]!;
  input[1] = headerFirst4[1]!;
  input[2] = headerFirst4[2]!;
  input[3] = headerFirst4[3]!;
  input[4] = (pktType & 0x03) << 6;
  input.set(payload, 5);
  return crc6Itu(input);
}
