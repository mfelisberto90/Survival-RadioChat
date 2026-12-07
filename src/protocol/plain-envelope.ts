import { MAX_PLAINTEXT_ENVELOPE_SIZE } from './constants.js';

/**
 * Plaintext transmission marker.
 *
 * A plaintext message is the normal PlaintextPayload envelope prefixed with the 2-byte magic "SP".
 * Encrypted blobs start with a random 12-byte IV, so they match the magic with probability ~1/65,536,
 * and the receiver also validates the envelope before trusting it. Plaintext is NOT authenticated:
 * anyone on the frequency can send one.
 */
export const PLAIN_MAGIC_0 = 0x53; // 'S'
export const PLAIN_MAGIC_1 = 0x50; // 'P'
export const PLAIN_MAGIC_SIZE = 2;

export function wrapPlainEnvelope(envelope: Uint8Array): Uint8Array {
  if (envelope.length === 0 || envelope.length > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new RangeError(
      `Plaintext envelope must be 1..${MAX_PLAINTEXT_ENVELOPE_SIZE} bytes (got ${envelope.length})`,
    );
  }
  const out = new Uint8Array(PLAIN_MAGIC_SIZE + envelope.length);
  out[0] = PLAIN_MAGIC_0;
  out[1] = PLAIN_MAGIC_1;
  out.set(envelope, PLAIN_MAGIC_SIZE);
  return out;
}

/**
 * Returns the inner envelope when the blob carries the plaintext marker and fits the size bound,
 * otherwise null. Never throws on untrusted input.
 */
export function unwrapPlainEnvelope(blob: Uint8Array): Uint8Array | null {
  if (blob.length <= PLAIN_MAGIC_SIZE) return null;
  if (blob[0] !== PLAIN_MAGIC_0 || blob[1] !== PLAIN_MAGIC_1) return null;
  const body = blob.subarray(PLAIN_MAGIC_SIZE);
  if (body.length > MAX_PLAINTEXT_ENVELOPE_SIZE) return null;
  return body;
}
