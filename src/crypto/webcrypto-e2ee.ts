import {
  COMPRESSED_POINT_BYTES,
  P256Error,
  bigIntTo32Bytes,
  compressPoint,
  decompressPoint,
  deriveMasterKeyPair,
  jwkToPoint,
  parseCompressedPublicKeyHex,
  pointToJwk,
  scalarFromUniformBytes,
  scalarMult,
  scalarMultBase,
  type AffinePoint,
} from './p256-math.js';
import {
  CRYPTO_OVERHEAD_BYTES,
  CRYPTO_V0_OVERHEAD_BYTES,
  CRYPTO_V1_OVERHEAD_BYTES,
  MAX_CHUNKS,
  MAX_CHUNK_DATA,
  MAX_PLAINTEXT_ENVELOPE_SIZE,
} from '../protocol/constants.js';

export const IV_BYTES = 12;
export const W_PEER_BYTES = 32;
export const CODE_TAG_BYTES = 2;
export const GCM_TAG_BYTES = 16;
export const BLOB_V0_HEADER_BYTES = IV_BYTES + COMPRESSED_POINT_BYTES + W_PEER_BYTES + CODE_TAG_BYTES; // 79
export const BLOB_V1_HEADER_BYTES = IV_BYTES + COMPRESSED_POINT_BYTES + CODE_TAG_BYTES; // 47
export const BLOB_HEADER_BYTES = BLOB_V1_HEADER_BYTES; // 47
export const AAD_V0_BYTES = 2 + 1 + BLOB_V0_HEADER_BYTES; // 82
export const AAD_V1_BYTES = 2 + 1 + 1 + BLOB_V1_HEADER_BYTES; // 51 (includes explicit 0x01 version byte)
export const AAD_BYTES = AAD_V1_BYTES;

export const PEER_PBKDF2_SALT = 'SurvivalRadioChat:v1:peer-pbkdf2';
export const PEER_PBKDF2_ITERATIONS = 600_000;

const INFO_MASTER_PREFIX = 'SRCv1-MASTER';
const INFO_PEER_PREFIX = 'SRCv1-PEER';
const INFO_TAG_PREFIX = 'SRCv1-TAG';
const INFO_DKEM_KEPH_PREFIX = 'SRCv1-DKEM-KEPH';
const INFO_DKEM_TAG_PREFIX = 'SRCv1-DKEM-TAG';
const INFO_DKEM_MASTER_PREFIX = 'SRCv1-DKEM-MASTER';
const INFO_KEYX_PREFIX = 'SRCv1-KEYX';
const INFO_KEYX_CONFIRM_PREFIX = 'SRCv1-KEYX-CONFIRM';
const INFO_KEYX_SAS_PREFIX = 'SRCv1-KEYX-SAS';
export const KEYX_WRAP_DOMAIN_SEPARATOR = 'SRCv1-KEYX-WRAP';

// 32 unambiguous uppercase alphanumeric characters (5 bits per character, zero modulo bias)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const KeyxOpcode = {
  KEYX_INIT: 0x01,
  KEYX_REPLY: 0x02,
  KEYX_WRAP: 0x03,
} as const;

export type KeyxOpcode = (typeof KeyxOpcode)[keyof typeof KeyxOpcode];

export class CryptoError extends Error {
  readonly code:
    | 'INVALID_CODE'
    | 'INVALID_MASTER_CODE'
    | 'INVALID_BLOB'
    | 'AUTHENTICATION_FAILED'
    | 'INVALID_KEYX';

  constructor(
    code:
      | 'INVALID_CODE'
      | 'INVALID_MASTER_CODE'
      | 'INVALID_BLOB'
      | 'AUTHENTICATION_FAILED'
      | 'INVALID_KEYX',
    message: string,
  ) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function normalizePeerCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (normalized.length < 4) {
    throw new CryptoError('INVALID_CODE', 'Encryption code must be at least 4 characters');
  }
  return normalized;
}

/**
 * Generates a fresh 60-bit tactical encryption code formatted as SRC-XXXX-XXXX-XXXX.
 */
export function generatePeerEncryptionCode(cryptoApi: Crypto = globalThis.crypto): string {
  const chars: string[] = [];
  const buf = new Uint8Array(16);
  cryptoApi.getRandomValues(buf);
  for (let i = 0; i < 12; i++) {
    // 32 symbols -> mask 0x1f gives uniform distribution over [0, 31]
    const idx = buf[i]! & 0x1f;
    chars.push(CODE_ALPHABET[idx]!);
  }
  buf.fill(0);
  return `SRC-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

function formatCodeFrom16Bytes(bytes: Uint8Array): string {
  const chars: string[] = [];
  for (let i = 0; i < 12; i++) {
    chars.push(CODE_ALPHABET[bytes[i]! & 0x1f]!);
  }
  return `SRC-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

function formatSasFromBytes(bytes: Uint8Array): string {
  let sas = '';
  for (let i = 0; i < 6; i++) {
    sas += CODE_ALPHABET[bytes[i]! & 0x1f]!;
  }
  return sas;
}

function buildInfoWithMsgId(
  prefix: string,
  msgId: number,
  extra?: Uint8Array,
  domainSeparator?: string,
): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const prefixBytes = enc.encode(prefix);
  const extraLen = extra ? extra.length : 0;
  const domainBytes = domainSeparator ? enc.encode(domainSeparator) : null;
  const domainLen = domainBytes ? domainBytes.length : 0;
  const out = new Uint8Array(new ArrayBuffer(prefixBytes.length + extraLen + 2 + domainLen));
  out.set(prefixBytes, 0);
  if (extra) {
    out.set(extra, prefixBytes.length);
  }
  const view = new DataView(out.buffer);
  view.setUint16(prefixBytes.length + extraLen, msgId, false);
  if (domainBytes) {
    out.set(domainBytes, prefixBytes.length + extraLen + 2);
  }
  return out;
}

function buildAadV0(
  msgId: number,
  totalChunks: number,
  iv: Uint8Array,
  ephPub: Uint8Array,
  wPeer: Uint8Array,
  codeTag: Uint8Array,
  domainSeparator?: string,
): Uint8Array<ArrayBuffer> {
  const domainBytes = domainSeparator ? new TextEncoder().encode(domainSeparator) : null;
  const aad = new Uint8Array(new ArrayBuffer(AAD_V0_BYTES + (domainBytes ? domainBytes.length : 0)));
  const view = new DataView(aad.buffer);
  view.setUint16(0, msgId, false);
  view.setUint8(2, totalChunks);
  aad.set(iv, 3);
  aad.set(ephPub, 3 + IV_BYTES);
  aad.set(wPeer, 3 + IV_BYTES + COMPRESSED_POINT_BYTES);
  aad.set(codeTag, 3 + IV_BYTES + COMPRESSED_POINT_BYTES + W_PEER_BYTES);
  if (domainBytes) {
    aad.set(domainBytes, AAD_V0_BYTES);
  }
  return aad;
}

function buildAadV1(
  msgId: number,
  totalChunks: number,
  iv: Uint8Array,
  ephPub: Uint8Array,
  codeTag: Uint8Array,
  domainSeparator?: string,
): Uint8Array<ArrayBuffer> {
  const domainBytes = domainSeparator ? new TextEncoder().encode(domainSeparator) : null;
  const aad = new Uint8Array(new ArrayBuffer(AAD_V1_BYTES + (domainBytes ? domainBytes.length : 0)));
  const view = new DataView(aad.buffer);
  view.setUint16(0, msgId, false);
  view.setUint8(2, totalChunks);
  view.setUint8(3, 0x01); // Explicit v1 version framing
  aad.set(iv, 4);
  aad.set(ephPub, 4 + IV_BYTES);
  aad.set(codeTag, 4 + IV_BYTES + COMPRESSED_POINT_BYTES);
  if (domainBytes) {
    aad.set(domainBytes, AAD_V1_BYTES);
  }
  return aad;
}

/**
 * Derives a non-extractable HKDF key from a peer encryption code via 600,000-iteration PBKDF2-HMAC-SHA-256.
 * Holding the resulting CryptoKey in volatile Worker RAM avoids re-running 600k PBKDF2 per chunk/message.
 */
export async function derivePeerIkmKey(
  peerCode: string,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<CryptoKey> {
  const normalized = normalizePeerCode(peerCode);
  const enc = new TextEncoder();
  const codeBytes = enc.encode(normalized);
  const saltBytes = enc.encode(PEER_PBKDF2_SALT);

  const pbkdf2Key = await cryptoApi.subtle.importKey(
    'raw',
    codeBytes,
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const ikmBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltBytes,
      iterations: PEER_PBKDF2_ITERATIONS,
    },
    pbkdf2Key,
    256,
  );

  const ikmBytes = new Uint8Array(ikmBits);
  try {
    return await cryptoApi.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  } finally {
    ikmBytes.fill(0);
    codeBytes.fill(0);
  }
}

async function derivePeerSlotV0(
  peerIkmKey: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  msgId: number,
  cryptoApi: Crypto,
  domainSeparator?: string,
): Promise<{ readonly kPeer: Uint8Array; readonly codeTag: Uint8Array }> {
  const kPeerBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: buildInfoWithMsgId(INFO_PEER_PREFIX, msgId, undefined, domainSeparator),
    },
    peerIkmKey,
    256,
  );
  const tagBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: buildInfoWithMsgId(INFO_TAG_PREFIX, msgId, undefined, domainSeparator),
    },
    peerIkmKey,
    16,
  );
  return {
    kPeer: new Uint8Array(kPeerBits),
    codeTag: new Uint8Array(tagBits),
  };
}

async function deriveDkemEphemeral(
  peerIkmKey: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  msgId: number,
  cryptoApi: Crypto,
  domainSeparator?: string,
): Promise<{ readonly kEph: bigint; readonly ephPub: Uint8Array<ArrayBuffer> }> {
  const bits = await cryptoApi.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: buildInfoWithMsgId(INFO_DKEM_KEPH_PREFIX, msgId, undefined, domainSeparator),
    },
    peerIkmKey,
    384,
  );
  const raw = new Uint8Array(bits);
  try {
    const kEph = scalarFromUniformBytes(raw);
    const ephPoint = scalarMultBase(kEph, cryptoApi);
    const ephPub = compressPoint(ephPoint);
    return { kEph, ephPub };
  } finally {
    raw.fill(0);
  }
}

async function deriveDkemCodeTag(
  peerIkmKey: CryptoKey,
  iv: Uint8Array<ArrayBuffer>,
  msgId: number,
  cryptoApi: Crypto,
  domainSeparator?: string,
): Promise<Uint8Array> {
  const tagBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: buildInfoWithMsgId(INFO_DKEM_TAG_PREFIX, msgId, undefined, domainSeparator),
    },
    peerIkmKey,
    16,
  );
  return new Uint8Array(tagBits);
}

async function deriveMasterCek(
  sharedSecretZ: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  ephPub: Uint8Array,
  msgId: number,
  cryptoApi: Crypto,
  version: 0 | 1,
  domainSeparator?: string,
): Promise<Uint8Array> {
  const hkdfKey = await cryptoApi.subtle.importKey('raw', sharedSecretZ, 'HKDF', false, [
    'deriveBits',
  ]);
  const prefix = version === 1 ? INFO_DKEM_MASTER_PREFIX : INFO_MASTER_PREFIX;
  const cekBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: iv,
      info: buildInfoWithMsgId(prefix, msgId, ephPub, domainSeparator),
    },
    hkdfKey,
    256,
  );
  return new Uint8Array(cekBits);
}

export function computeExpectedTotalChunks(plaintextLength: number, version: 0 | 1 = 1): number {
  const overhead = version === 1 ? CRYPTO_V1_OVERHEAD_BYTES : CRYPTO_V0_OVERHEAD_BYTES;
  const blobLength = plaintextLength + overhead;
  const totalChunks = Math.ceil(blobLength / MAX_CHUNK_DATA);
  if (totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new CryptoError(
      'INVALID_BLOB',
      `Plaintext length ${plaintextLength} results in ${totalChunks} chunks (must be 1..${MAX_CHUNKS})`,
    );
  }
  return totalChunks;
}

export interface EncryptMessageInput {
  readonly plaintext: Uint8Array;
  readonly msgId: number;
  readonly masterPublicKeyHex: string;
  readonly peerCode?: string;
  readonly peerIkmKey?: CryptoKey;
  readonly totalChunksOverride?: number;
  readonly version?: 0 | 1;
  readonly domainSeparator?: string;
  readonly cryptoApi?: Crypto;
}

export interface EncryptMessageResult {
  readonly blob: Uint8Array;
  readonly msgId: number;
  readonly totalChunks: number;
}

/**
 * Dual-Slot Hybrid Encryption:
 * - v1 (default, 63B overhead): Stateless Deterministic-KEM
 *     EncryptedBlob = IV(12B) | EPH_PUB(33B) | CODE_TAG(2B) | CIPHERTEXT(N) | GCM_TAG(16B)
 *     k_eph = HKDF-SHA256(peerIkmKey, IV, "SRCv1-DKEM-KEPH" || MSG_ID, 384b) mod (N-1) + 1
 *     Both Peer (using k_eph * Q_master) and Master (using d_master * EPH_PUB) derive Z statelessly.
 * - v0 (legacy, 95B overhead):
 *     EncryptedBlob = IV(12B) | EPH_PUB(33B) | W_PEER(32B) | CODE_TAG(2B) | CIPHERTEXT(N) | GCM_TAG(16B)
 */
export async function encryptMessage(input: EncryptMessageInput): Promise<EncryptMessageResult> {
  const cryptoApi = input.cryptoApi ?? globalThis.crypto;
  const version: 0 | 1 = input.version ?? 1;
  if (!Number.isInteger(input.msgId) || input.msgId < 0 || input.msgId > 0xffff) {
    throw new CryptoError('INVALID_BLOB', 'msgId must be a uint16 (0..65535)');
  }
  if (input.plaintext.length > MAX_PLAINTEXT_ENVELOPE_SIZE) {
    throw new CryptoError(
      'INVALID_BLOB',
      `Plaintext length ${input.plaintext.length} exceeds MAX_PLAINTEXT_ENVELOPE_SIZE (${MAX_PLAINTEXT_ENVELOPE_SIZE})`,
    );
  }

  const totalChunks =
    input.totalChunksOverride ?? computeExpectedTotalChunks(input.plaintext.length, version);
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new CryptoError('INVALID_BLOB', `totalChunks must be 1..${MAX_CHUNKS}`);
  }

  const masterParsed = parseCompressedPublicKeyHex(input.masterPublicKeyHex);
  const peerIkmKey =
    input.peerIkmKey ??
    (input.peerCode !== undefined
      ? await derivePeerIkmKey(input.peerCode, cryptoApi)
      : (() => {
          throw new CryptoError('INVALID_CODE', 'Either peerCode or peerIkmKey is required');
        })());

  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  cryptoApi.getRandomValues(iv);

  if (version === 0) {
    const masterPubKey = await cryptoApi.subtle.importKey(
      'jwk',
      pointToJwk(masterParsed.point),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    const ephPair = await cryptoApi.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const ephPubJwk = await cryptoApi.subtle.exportKey('jwk', ephPair.publicKey);
    const ephPoint = jwkToPoint(ephPubJwk);
    const ephPub = compressPoint(ephPoint);

    const sharedBits = await cryptoApi.subtle.deriveBits(
      { name: 'ECDH', public: masterPubKey },
      ephPair.privateKey,
      256,
    );
    const sharedBitsView = new Uint8Array(sharedBits);
    const sharedSecretZ = new Uint8Array(new ArrayBuffer(32));
    try {
      sharedSecretZ.set(sharedBitsView);
    } finally {
      sharedBitsView.fill(0);
    }

    let cekBytes: Uint8Array | null = null;
    let cekView: Uint8Array<ArrayBuffer> | null = null;
    let kPeer: Uint8Array | null = null;
    let plaintextView: Uint8Array<ArrayBuffer> | null = null;

    try {
      cekBytes = await deriveMasterCek(
        sharedSecretZ,
        iv,
        ephPub,
        input.msgId,
        cryptoApi,
        0,
        input.domainSeparator,
      );
      const peerSlot = await derivePeerSlotV0(
        peerIkmKey,
        iv,
        input.msgId,
        cryptoApi,
        input.domainSeparator,
      );
      kPeer = peerSlot.kPeer;

      const wPeer = new Uint8Array(W_PEER_BYTES);
      for (let i = 0; i < W_PEER_BYTES; i++) {
        wPeer[i] = cekBytes[i]! ^ kPeer[i]!;
      }

      const aad = buildAadV0(
        input.msgId,
        totalChunks,
        iv,
        ephPub,
        wPeer,
        peerSlot.codeTag,
        input.domainSeparator,
      );
      cekView = toArrayBufferView(cekBytes);
      const aesKey = await cryptoApi.subtle.importKey(
        'raw',
        cekView,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      );

      plaintextView = toArrayBufferView(input.plaintext);
      const ciphertextBuf = await cryptoApi.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: aad,
          tagLength: 128,
        },
        aesKey,
        plaintextView,
      );
      const ciphertextAndTag = new Uint8Array(ciphertextBuf);

      const blob = new Uint8Array(BLOB_V0_HEADER_BYTES + ciphertextAndTag.length);
      let offset = 0;
      blob.set(iv, offset);
      offset += IV_BYTES;
      blob.set(ephPub, offset);
      offset += COMPRESSED_POINT_BYTES;
      blob.set(wPeer, offset);
      offset += W_PEER_BYTES;
      blob.set(peerSlot.codeTag, offset);
      offset += CODE_TAG_BYTES;
      blob.set(ciphertextAndTag, offset);

      return {
        blob,
        msgId: input.msgId,
        totalChunks,
      };
    } finally {
      sharedSecretZ.fill(0);
      cekBytes?.fill(0);
      cekView?.fill(0);
      kPeer?.fill(0);
      plaintextView?.fill(0);
    }
  }

  // v1 Stateless Deterministic-KEM
  const { kEph, ephPub } = await deriveDkemEphemeral(
    peerIkmKey,
    iv,
    input.msgId,
    cryptoApi,
    input.domainSeparator,
  );
  const sharedPoint = scalarMult(kEph, masterParsed.point, cryptoApi);
  const sharedSecretZ = bigIntTo32Bytes(sharedPoint.x);
  let cekBytes: Uint8Array | null = null;
  let cekView: Uint8Array<ArrayBuffer> | null = null;
  let plaintextView: Uint8Array<ArrayBuffer> | null = null;

  try {
    const codeTag = await deriveDkemCodeTag(
      peerIkmKey,
      iv,
      input.msgId,
      cryptoApi,
      input.domainSeparator,
    );
    cekBytes = await deriveMasterCek(
      sharedSecretZ,
      iv,
      ephPub,
      input.msgId,
      cryptoApi,
      1,
      input.domainSeparator,
    );
    const aad = buildAadV1(
      input.msgId,
      totalChunks,
      iv,
      ephPub,
      codeTag,
      input.domainSeparator,
    );

    cekView = toArrayBufferView(cekBytes);
    const aesKey = await cryptoApi.subtle.importKey(
      'raw',
      cekView,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );

    plaintextView = toArrayBufferView(input.plaintext);
    const ciphertextBuf = await cryptoApi.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: 128,
      },
      aesKey,
      plaintextView,
    );
    const ciphertextAndTag = new Uint8Array(ciphertextBuf);

    const blob = new Uint8Array(BLOB_V1_HEADER_BYTES + ciphertextAndTag.length);
    let offset = 0;
    blob.set(iv, offset);
    offset += IV_BYTES;
    blob.set(ephPub, offset);
    offset += COMPRESSED_POINT_BYTES;
    blob.set(codeTag, offset);
    offset += CODE_TAG_BYTES;
    blob.set(ciphertextAndTag, offset);

    return {
      blob,
      msgId: input.msgId,
      totalChunks,
    };
  } finally {
    sharedSecretZ.fill(0);
    cekBytes?.fill(0);
    cekView?.fill(0);
    plaintextView?.fill(0);
  }
}

interface ParsedBlobBase {
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly ephPub: Uint8Array<ArrayBuffer>;
  readonly ephPoint: AffinePoint;
  readonly v1CodeTag: Uint8Array;
  readonly v1CiphertextAndTag: Uint8Array<ArrayBuffer>;
  readonly v1Aad: Uint8Array<ArrayBuffer>;
  readonly hasV0Layout: boolean;
  readonly v0WPeer: Uint8Array | null;
  readonly v0CodeTag: Uint8Array | null;
  readonly v0CiphertextAndTag: Uint8Array<ArrayBuffer> | null;
  readonly v0Aad: Uint8Array<ArrayBuffer> | null;
}

function parseEncryptedBlobBase(
  blob: Uint8Array,
  msgId: number,
  totalChunks: number,
  domainSeparator?: string,
): ParsedBlobBase {
  if (!Number.isInteger(msgId) || msgId < 0 || msgId > 0xffff) {
    throw new CryptoError('INVALID_BLOB', 'msgId must be a uint16 (0..65535)');
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new CryptoError('INVALID_BLOB', `totalChunks must be 1..${MAX_CHUNKS}`);
  }
  if (blob.length < CRYPTO_V1_OVERHEAD_BYTES) {
    throw new CryptoError(
      'INVALID_BLOB',
      `EncryptedBlob (${blob.length} B) shorter than minimum ${CRYPTO_OVERHEAD_BYTES} B`,
    );
  }
  const iv = toArrayBufferView(blob.subarray(0, IV_BYTES));
  const ephPub = toArrayBufferView(blob.subarray(IV_BYTES, IV_BYTES + COMPRESSED_POINT_BYTES));
  let ephPoint: AffinePoint;
  try {
    ephPoint = decompressPoint(ephPub);
  } catch (err) {
    throw new CryptoError(
      'INVALID_BLOB',
      err instanceof P256Error ? err.message : 'Invalid ephemeral P-256 public key',
    );
  }

  const afterEphOffset = IV_BYTES + COMPRESSED_POINT_BYTES;
  const v1CodeTag = blob.subarray(afterEphOffset, afterEphOffset + CODE_TAG_BYTES);
  const v1CiphertextAndTag = toArrayBufferView(blob.subarray(afterEphOffset + CODE_TAG_BYTES));
  const v1Aad = buildAadV1(msgId, totalChunks, iv, ephPub, v1CodeTag, domainSeparator);

  const hasV0Layout = blob.length >= CRYPTO_V0_OVERHEAD_BYTES;
  let v0WPeer: Uint8Array | null = null;
  let v0CodeTag: Uint8Array | null = null;
  let v0CiphertextAndTag: Uint8Array<ArrayBuffer> | null = null;
  let v0Aad: Uint8Array<ArrayBuffer> | null = null;

  if (hasV0Layout) {
    const v0CodeTagOffset = afterEphOffset + W_PEER_BYTES;
    const v0CtOffset = v0CodeTagOffset + CODE_TAG_BYTES;
    v0WPeer = blob.subarray(afterEphOffset, v0CodeTagOffset);
    v0CodeTag = blob.subarray(v0CodeTagOffset, v0CtOffset);
    v0CiphertextAndTag = toArrayBufferView(blob.subarray(v0CtOffset));
    v0Aad = buildAadV0(msgId, totalChunks, iv, ephPub, v0WPeer, v0CodeTag, domainSeparator);
  }

  return {
    iv,
    ephPub,
    ephPoint,
    v1CodeTag,
    v1CiphertextAndTag,
    v1Aad,
    hasV0Layout,
    v0WPeer,
    v0CodeTag,
    v0CiphertextAndTag,
    v0Aad,
  };
}

export async function decryptWithPeerCode(
  blob: Uint8Array,
  options: {
    readonly msgId: number;
    readonly totalChunks: number;
    readonly peerCode?: string;
    readonly peerIkmKey?: CryptoKey;
    readonly masterPublicKeyHex?: string;
    readonly allowLegacyV0?: boolean;
    readonly domainSeparator?: string;
    readonly cryptoApi?: Crypto;
  },
): Promise<Uint8Array> {
  const cryptoApi = options.cryptoApi ?? globalThis.crypto;
  const allowLegacyV0 = options.allowLegacyV0 === true;
  const parsed = parseEncryptedBlobBase(
    blob,
    options.msgId,
    options.totalChunks,
    options.domainSeparator,
  );

  const peerIkmKey =
    options.peerIkmKey ??
    (options.peerCode !== undefined
      ? await derivePeerIkmKey(options.peerCode, cryptoApi)
      : (() => {
          throw new CryptoError('INVALID_CODE', 'Either peerCode or peerIkmKey is required');
        })());

  let kPeerV0: Uint8Array | null = null;
  let cekBytes: Uint8Array<ArrayBuffer> | null = null;
  let sharedSecretZ: Uint8Array<ArrayBuffer> | null = null;

  try {
    // 1. Check v1 Stateless Deterministic-KEM (fast CODE_TAG filter -> EPH_PUB verification)
    const v1TagExpected = await deriveDkemCodeTag(
      peerIkmKey,
      parsed.iv,
      options.msgId,
      cryptoApi,
      options.domainSeparator,
    );
    if (constantTimeEqual(parsed.v1CodeTag, v1TagExpected)) {
      const { kEph, ephPub: expectedEphPub } = await deriveDkemEphemeral(
        peerIkmKey,
        parsed.iv,
        options.msgId,
        cryptoApi,
        options.domainSeparator,
      );
      if (constantTimeEqual(parsed.ephPub, expectedEphPub)) {
        if (!options.masterPublicKeyHex) {
          throw new CryptoError(
            'INVALID_BLOB',
            'Channel public key is required to decrypt v1 Deterministic-KEM payloads',
          );
        }
        const masterParsed = parseCompressedPublicKeyHex(options.masterPublicKeyHex);
        const sharedPoint = scalarMult(kEph, masterParsed.point, cryptoApi);
        sharedSecretZ = bigIntTo32Bytes(sharedPoint.x);
        const rawCek = await deriveMasterCek(
          sharedSecretZ,
          parsed.iv,
          parsed.ephPub,
          options.msgId,
          cryptoApi,
          1,
          options.domainSeparator,
        );
        cekBytes = toArrayBufferView(rawCek);
        rawCek.fill(0);

        const aesKey = await cryptoApi.subtle.importKey(
          'raw',
          cekBytes,
          { name: 'AES-GCM', length: 256 },
          false,
          ['decrypt'],
        );
        const plaintextBuf = await cryptoApi.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: parsed.iv,
            additionalData: parsed.v1Aad,
            tagLength: 128,
          },
          aesKey,
          parsed.v1CiphertextAndTag,
        );
        return new Uint8Array(plaintextBuf);
      }
    }

    // 2. Legacy v0 (95B overhead) unescrowed fallback: REJECTED unless allowLegacyV0: true
    if (parsed.hasV0Layout && parsed.v0WPeer && parsed.v0CodeTag && parsed.v0CiphertextAndTag && parsed.v0Aad) {
      const slot = await derivePeerSlotV0(
        peerIkmKey,
        parsed.iv,
        options.msgId,
        cryptoApi,
        options.domainSeparator,
      );
      kPeerV0 = slot.kPeer;
      if (constantTimeEqual(parsed.v0CodeTag, slot.codeTag)) {
        if (!allowLegacyV0) {
          throw new CryptoError(
            'INVALID_BLOB',
            'Legacy v0 payload rejected (enable allowLegacyV0 to opt in)',
          );
        }
        cekBytes = new Uint8Array(new ArrayBuffer(W_PEER_BYTES));
        for (let i = 0; i < W_PEER_BYTES; i++) {
          cekBytes[i] = parsed.v0WPeer[i]! ^ kPeerV0[i]!;
        }
        const aesKey = await cryptoApi.subtle.importKey(
          'raw',
          cekBytes,
          { name: 'AES-GCM', length: 256 },
          false,
          ['decrypt'],
        );
        const plaintextBuf = await cryptoApi.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: parsed.iv,
            additionalData: parsed.v0Aad,
            tagLength: 128,
          },
          aesKey,
          parsed.v0CiphertextAndTag,
        );
        return new Uint8Array(plaintextBuf);
      }
    }

    throw new CryptoError('INVALID_CODE', 'Encryption code does not match message key tag');
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError(
      'AUTHENTICATION_FAILED',
      'Peer decryption failed authentication (wrong encryption code or tampered frame)',
    );
  } finally {
    sharedSecretZ?.fill(0);
    kPeerV0?.fill(0);
    cekBytes?.fill(0);
  }
}

export interface MasterKeySession {
  readonly privateKey: CryptoKey;
  readonly publicKeyHex: string;
}

/**
 * Derives and imports a non-extractable ECDH Master Private CryptoKey from MASTER_UNLOCK_CODE,
 * verifying that compress(d_master * G) strictly matches VITE_MASTER_PUBLIC_KEY.
 */
export async function importMasterPrivateKey(
  masterCode: string,
  expectedMasterPubHex: string,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<MasterKeySession> {
  const expected = parseCompressedPublicKeyHex(expectedMasterPubHex);
  const derived = await deriveMasterKeyPair(masterCode, cryptoApi);

  if (derived.publicKeyHex !== expected.canonicalHex) {
    throw new CryptoError(
      'INVALID_MASTER_CODE',
      'Key phrase does not match channel public key',
    );
  }

  const privateKey = await cryptoApi.subtle.importKey(
    'jwk',
    derived.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );

  // Best-effort clear of mutable JWK fields after import
  delete derived.privateJwk.d;

  return {
    privateKey,
    publicKeyHex: derived.publicKeyHex,
  };
}

export async function decryptWithMasterKey(
  blob: Uint8Array,
  options: {
    readonly msgId: number;
    readonly totalChunks: number;
    readonly masterPrivateKey: CryptoKey;
    readonly domainSeparator?: string;
    readonly cryptoApi?: Crypto;
  },
): Promise<Uint8Array> {
  const cryptoApi = options.cryptoApi ?? globalThis.crypto;
  const parsed = parseEncryptedBlobBase(
    blob,
    options.msgId,
    options.totalChunks,
    options.domainSeparator,
  );

  const ephCryptoPub = await cryptoApi.subtle.importKey(
    'jwk',
    pointToJwk(parsed.ephPoint),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const sharedBits = await cryptoApi.subtle.deriveBits(
    { name: 'ECDH', public: ephCryptoPub },
    options.masterPrivateKey,
    256,
  );
  const sharedBitsView = new Uint8Array(sharedBits);
  const sharedSecretZ = new Uint8Array(new ArrayBuffer(32));
  try {
    sharedSecretZ.set(sharedBitsView);
  } finally {
    sharedBitsView.fill(0);
  }

  let cekV1: Uint8Array | null = null;
  let cekV1View: Uint8Array<ArrayBuffer> | null = null;
  let cekV0: Uint8Array | null = null;
  let cekV0View: Uint8Array<ArrayBuffer> | null = null;
  try {
    // 1. Try v1 (63B overhead)
    cekV1 = await deriveMasterCek(
      sharedSecretZ,
      parsed.iv,
      parsed.ephPub,
      options.msgId,
      cryptoApi,
      1,
      options.domainSeparator,
    );
    cekV1View = toArrayBufferView(cekV1);
    const aesKeyV1 = await cryptoApi.subtle.importKey(
      'raw',
      cekV1View,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
    try {
      const plaintextBuf = await cryptoApi.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: parsed.iv,
          additionalData: parsed.v1Aad,
          tagLength: 128,
        },
        aesKeyV1,
        parsed.v1CiphertextAndTag,
      );
      return new Uint8Array(plaintextBuf);
    } catch {
      // Fall through to legacy v0 auto-detection if blob is >= 95B
    }

    // 2. Fallback to v0 (95B overhead)
    if (parsed.hasV0Layout && parsed.v0CiphertextAndTag && parsed.v0Aad) {
      cekV0 = await deriveMasterCek(
        sharedSecretZ,
        parsed.iv,
        parsed.ephPub,
        options.msgId,
        cryptoApi,
        0,
        options.domainSeparator,
      );
      cekV0View = toArrayBufferView(cekV0);
      const aesKeyV0 = await cryptoApi.subtle.importKey(
        'raw',
        cekV0View,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt'],
      );
      const plaintextBuf = await cryptoApi.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: parsed.iv,
          additionalData: parsed.v0Aad,
          tagLength: 128,
        },
        aesKeyV0,
        parsed.v0CiphertextAndTag,
      );
      return new Uint8Array(plaintextBuf);
    }

    throw new CryptoError(
      'AUTHENTICATION_FAILED',
      'Session decryption failed authentication (invalid key or tampered frame)',
    );
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError(
      'AUTHENTICATION_FAILED',
      'Session decryption failed authentication (invalid key or tampered frame)',
    );
  } finally {
    sharedSecretZ.fill(0);
    cekV1?.fill(0);
    cekV1View?.fill(0);
    cekV0?.fill(0);
    cekV0View?.fill(0);
  }
}

export async function decryptWithMasterCode(
  blob: Uint8Array,
  options: {
    readonly msgId: number;
    readonly totalChunks: number;
    readonly masterCode: string;
    readonly expectedMasterPubHex: string;
    readonly cryptoApi?: Crypto;
  },
): Promise<Uint8Array> {
  const cryptoApi = options.cryptoApi ?? globalThis.crypto;
  const session = await importMasterPrivateKey(
    options.masterCode,
    options.expectedMasterPubHex,
    cryptoApi,
  );
  return decryptWithMasterKey(blob, {
    msgId: options.msgId,
    totalChunks: options.totalChunks,
    masterPrivateKey: session.privateKey,
    cryptoApi,
  });
}

// ============================================================================
// Over-the-Air Encryption Code Exchange (KEYX_INIT / KEYX_REPLY / KEYX_WRAP)
// ============================================================================

export interface KeyxInitiatorState {
  readonly sessionId: Uint8Array<ArrayBuffer>;
  readonly ephPubA: Uint8Array<ArrayBuffer>;
  readonly privateKey: CryptoKey;
  readonly packet: Uint8Array; // 38 bytes (43 bytes with 5B chunk header <= 78B)
}

export async function createKeyxInit(
  cryptoApi: Crypto = globalThis.crypto,
): Promise<KeyxInitiatorState> {
  const sessionId = new Uint8Array(new ArrayBuffer(4));
  cryptoApi.getRandomValues(sessionId);

  const ephPair = await cryptoApi.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  const pubJwk = await cryptoApi.subtle.exportKey('jwk', ephPair.publicKey);
  const ephPubA = compressPoint(jwkToPoint(pubJwk));

  const packet = new Uint8Array(1 + 4 + COMPRESSED_POINT_BYTES); // 38 bytes
  packet[0] = KeyxOpcode.KEYX_INIT;
  packet.set(sessionId, 1);
  packet.set(ephPubA, 5);

  return {
    sessionId,
    ephPubA,
    privateKey: ephPair.privateKey,
    packet,
  };
}

async function deriveKeyxSessionMaterials(
  sharedSecretZ: Uint8Array<ArrayBuffer>,
  sessionId: Uint8Array<ArrayBuffer>,
  ephPubA: Uint8Array,
  ephPubB: Uint8Array,
  cryptoApi: Crypto,
): Promise<{
  readonly peerCode: string;
  readonly confirmMac: Uint8Array;
  readonly sasCode: string;
}> {
  const hkdfKey = await cryptoApi.subtle.importKey('raw', sharedSecretZ, 'HKDF', false, [
    'deriveBits',
  ]);

  const contextBytes = new Uint8Array(COMPRESSED_POINT_BYTES * 2);
  contextBytes.set(ephPubA, 0);
  contextBytes.set(ephPubB, COMPRESSED_POINT_BYTES);

  const enc = new TextEncoder();
  const keyxPrefix = enc.encode(INFO_KEYX_PREFIX);
  const keyxInfo = new Uint8Array(new ArrayBuffer(keyxPrefix.length + contextBytes.length));
  keyxInfo.set(keyxPrefix, 0);
  keyxInfo.set(contextBytes, keyxPrefix.length);

  const confirmPrefix = enc.encode(INFO_KEYX_CONFIRM_PREFIX);
  const confirmInfo = new Uint8Array(new ArrayBuffer(confirmPrefix.length + contextBytes.length));
  confirmInfo.set(confirmPrefix, 0);
  confirmInfo.set(contextBytes, confirmPrefix.length);

  const sasPrefix = enc.encode(INFO_KEYX_SAS_PREFIX);
  const sasInfo = new Uint8Array(new ArrayBuffer(sasPrefix.length + contextBytes.length));
  sasInfo.set(sasPrefix, 0);
  sasInfo.set(contextBytes, sasPrefix.length);

  let codeBytes: Uint8Array | null = null;
  let sasBytes: Uint8Array | null = null;
  try {
    const codeBits = await cryptoApi.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: sessionId, info: keyxInfo },
      hkdfKey,
      128,
    );
    const confirmBits = await cryptoApi.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: sessionId, info: confirmInfo },
      hkdfKey,
      64,
    );
    const sasBits = await cryptoApi.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: sessionId, info: sasInfo },
      hkdfKey,
      64,
    );

    codeBytes = new Uint8Array(codeBits);
    sasBytes = new Uint8Array(sasBits);
    return {
      peerCode: formatCodeFrom16Bytes(codeBytes),
      confirmMac: new Uint8Array(confirmBits),
      sasCode: formatSasFromBytes(sasBytes),
    };
  } finally {
    contextBytes.fill(0);
    codeBytes?.fill(0);
    sasBytes?.fill(0);
  }
}

export async function acceptKeyxInitAndCreateReply(
  initPacket: Uint8Array,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<{
  readonly packet: Uint8Array;
  readonly peerCode: string;
  readonly sessionId: Uint8Array;
  readonly sasCode: string;
}> {
  if (initPacket.length !== 1 + 4 + COMPRESSED_POINT_BYTES || initPacket[0] !== KeyxOpcode.KEYX_INIT) {
    throw new CryptoError('INVALID_KEYX', 'Malformed KEYX_INIT packet');
  }

  const sessionId = toArrayBufferView(initPacket.subarray(1, 5));
  const ephPubA = initPacket.subarray(5, 5 + COMPRESSED_POINT_BYTES);

  let pointA: AffinePoint;
  try {
    pointA = decompressPoint(ephPubA);
  } catch {
    throw new CryptoError('INVALID_KEYX', 'Invalid P-256 point in KEYX_INIT');
  }

  const pubKeyA = await cryptoApi.subtle.importKey(
    'jwk',
    pointToJwk(pointA),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const ephPairB = await cryptoApi.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  const pubJwkB = await cryptoApi.subtle.exportKey('jwk', ephPairB.publicKey);
  const ephPubB = compressPoint(jwkToPoint(pubJwkB));

  const sharedBits = await cryptoApi.subtle.deriveBits(
    { name: 'ECDH', public: pubKeyA },
    ephPairB.privateKey,
    256,
  );
  const sharedBitsView = new Uint8Array(sharedBits);
  const sharedSecretZ = new Uint8Array(new ArrayBuffer(32));
  try {
    sharedSecretZ.set(sharedBitsView);
  } finally {
    sharedBitsView.fill(0);
  }

  try {
    const { peerCode, confirmMac, sasCode } = await deriveKeyxSessionMaterials(
      sharedSecretZ,
      sessionId,
      ephPubA,
      ephPubB,
      cryptoApi,
    );

    // KEYX_REPLY: opcode(1B) | sessionId(4B) | ephPubB(33B) | confirmMac(8B) = 46B (51B with 5B chunk hdr <= 78B)
    const packet = new Uint8Array(1 + 4 + COMPRESSED_POINT_BYTES + 8);
    packet[0] = KeyxOpcode.KEYX_REPLY;
    packet.set(sessionId, 1);
    packet.set(ephPubB, 5);
    packet.set(confirmMac, 5 + COMPRESSED_POINT_BYTES);

    return { packet, peerCode, sessionId, sasCode };
  } finally {
    sharedSecretZ.fill(0);
  }
}

export async function completeKeyxReplyWithSas(
  replyPacket: Uint8Array,
  initiator: KeyxInitiatorState,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<{ readonly peerCode: string; readonly sasCode: string }> {
  const expectedLen = 1 + 4 + COMPRESSED_POINT_BYTES + 8; // 46 bytes
  if (replyPacket.length !== expectedLen || replyPacket[0] !== KeyxOpcode.KEYX_REPLY) {
    throw new CryptoError('INVALID_KEYX', 'Malformed KEYX_REPLY packet');
  }

  const sessionId = replyPacket.subarray(1, 5);
  if (!constantTimeEqual(sessionId, initiator.sessionId)) {
    throw new CryptoError('INVALID_KEYX', 'KEYX_REPLY sessionId mismatch');
  }

  const ephPubB = replyPacket.subarray(5, 5 + COMPRESSED_POINT_BYTES);
  const confirmMac = replyPacket.subarray(5 + COMPRESSED_POINT_BYTES);

  let pointB: AffinePoint;
  try {
    pointB = decompressPoint(ephPubB);
  } catch {
    throw new CryptoError('INVALID_KEYX', 'Invalid P-256 point in KEYX_REPLY');
  }

  const pubKeyB = await cryptoApi.subtle.importKey(
    'jwk',
    pointToJwk(pointB),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const sharedBits = await cryptoApi.subtle.deriveBits(
    { name: 'ECDH', public: pubKeyB },
    initiator.privateKey,
    256,
  );
  const sharedBitsView = new Uint8Array(sharedBits);
  const sharedSecretZ = new Uint8Array(new ArrayBuffer(32));
  try {
    sharedSecretZ.set(sharedBitsView);
  } finally {
    sharedBitsView.fill(0);
  }

  try {
    const { peerCode, confirmMac: expectedMac, sasCode } = await deriveKeyxSessionMaterials(
      sharedSecretZ,
      initiator.sessionId,
      initiator.ephPubA,
      ephPubB,
      cryptoApi,
    );

    if (!constantTimeEqual(confirmMac, expectedMac)) {
      throw new CryptoError('INVALID_KEYX', 'KEYX_REPLY confirmation MAC failed');
    }
    return { peerCode, sasCode };
  } finally {
    sharedSecretZ.fill(0);
  }
}

export async function completeKeyxReply(
  replyPacket: Uint8Array,
  initiator: KeyxInitiatorState,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<string> {
  const res = await completeKeyxReplyWithSas(replyPacket, initiator, cryptoApi);
  return res.peerCode;
}

/**
 * Creates a Master-escrowed, PIN-wrapped code dispatch packet (KEYX_WRAP) fitting in 1 ggwave frame (<= 135B).
 * Binds explicit domain separation ("SRCv1-KEYX-WRAP") in both HKDF info and AES-GCM AAD.
 */
export async function createKeyxWrap(options: {
  readonly dispatchedPeerCode: string;
  readonly channelPin: string;
  readonly masterPublicKeyHex: string;
  readonly msgId: number;
  readonly version?: 0 | 1;
  readonly cryptoApi?: Crypto;
}): Promise<Uint8Array> {
  const version: 0 | 1 = options.version ?? 1;
  const overhead = version === 1 ? CRYPTO_V1_OVERHEAD_BYTES : CRYPTO_V0_OVERHEAD_BYTES;
  const normalizedCode = normalizePeerCode(options.dispatchedPeerCode);
  const codeBytes = new TextEncoder().encode(normalizedCode);
  try {
    if (codeBytes.length > MAX_CHUNK_DATA - 1 - overhead) {
      throw new CryptoError(
        'INVALID_KEYX',
        `Dispatched code exceeds single-frame KEYX_WRAP capacity (${MAX_CHUNK_DATA - 1 - overhead} bytes)`,
      );
    }

    const encrypted = await encryptMessage({
      plaintext: codeBytes,
      msgId: options.msgId,
      masterPublicKeyHex: options.masterPublicKeyHex,
      peerCode: options.channelPin,
      totalChunksOverride: 1,
      version,
      domainSeparator: KEYX_WRAP_DOMAIN_SEPARATOR,
      ...(options.cryptoApi ? { cryptoApi: options.cryptoApi } : {}),
    });

    const packet = new Uint8Array(1 + encrypted.blob.length);
    packet[0] = KeyxOpcode.KEYX_WRAP;
    packet.set(encrypted.blob, 1);
    return packet;
  } finally {
    codeBytes.fill(0);
  }
}

export async function unwrapKeyxWithPin(
  wrapPacket: Uint8Array,
  options: {
    readonly channelPin: string;
    readonly msgId: number;
    readonly masterPublicKeyHex?: string;
    readonly allowLegacyV0?: boolean;
    readonly cryptoApi?: Crypto;
  },
): Promise<string> {
  if (wrapPacket.length < 1 + CRYPTO_OVERHEAD_BYTES + 4 || wrapPacket[0] !== KeyxOpcode.KEYX_WRAP) {
    throw new CryptoError('INVALID_KEYX', 'Malformed KEYX_WRAP packet');
  }
  const blob = wrapPacket.subarray(1);
  let plain: Uint8Array | null = null;
  try {
    plain = await decryptWithPeerCode(blob, {
      msgId: options.msgId,
      totalChunks: 1,
      peerCode: options.channelPin,
      domainSeparator: KEYX_WRAP_DOMAIN_SEPARATOR,
      ...(options.allowLegacyV0 !== undefined ? { allowLegacyV0: options.allowLegacyV0 } : {}),
      ...(options.masterPublicKeyHex !== undefined
        ? { masterPublicKeyHex: options.masterPublicKeyHex }
        : {}),
      ...(options.cryptoApi ? { cryptoApi: options.cryptoApi } : {}),
    });
    return normalizePeerCode(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } finally {
    plain?.fill(0);
  }
}

export async function unwrapKeyxWithMasterKey(
  wrapPacket: Uint8Array,
  options: {
    readonly masterPrivateKey: CryptoKey;
    readonly msgId: number;
    readonly cryptoApi?: Crypto;
  },
): Promise<string> {
  if (wrapPacket.length < 1 + CRYPTO_OVERHEAD_BYTES + 4 || wrapPacket[0] !== KeyxOpcode.KEYX_WRAP) {
    throw new CryptoError('INVALID_KEYX', 'Malformed KEYX_WRAP packet');
  }
  const blob = wrapPacket.subarray(1);
  let plain: Uint8Array | null = null;
  try {
    plain = await decryptWithMasterKey(blob, {
      msgId: options.msgId,
      totalChunks: 1,
      masterPrivateKey: options.masterPrivateKey,
      domainSeparator: KEYX_WRAP_DOMAIN_SEPARATOR,
      ...(options.cryptoApi ? { cryptoApi: options.cryptoApi } : {}),
    });
    return normalizePeerCode(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } finally {
    plain?.fill(0);
  }
}

export async function unwrapKeyxWithMasterCode(
  wrapPacket: Uint8Array,
  options: {
    readonly masterCode: string;
    readonly expectedMasterPubHex: string;
    readonly msgId: number;
    readonly cryptoApi?: Crypto;
  },
): Promise<string> {
  const cryptoApi = options.cryptoApi ?? globalThis.crypto;
  const session = await importMasterPrivateKey(
    options.masterCode,
    options.expectedMasterPubHex,
    cryptoApi,
  );
  return unwrapKeyxWithMasterKey(wrapPacket, {
    masterPrivateKey: session.privateKey,
    msgId: options.msgId,
    cryptoApi,
  });
}
