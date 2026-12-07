/**
 * Pure BigInt NIST P-256 (secp256r1) elliptic curve math, SEC1 point
 * compression/decompression, JWK conversion, and deterministic Master Scalar derivation.
 */

export const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
export const P256_A = P256_P - 3n;
export const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
export const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

export const MASTER_PBKDF2_SALT = 'SurvivalRadioChat:v1:master-p256';
export const MASTER_PBKDF2_ITERATIONS = 600_000;
export const COMPRESSED_POINT_BYTES = 33;

export interface AffinePoint {
  readonly x: bigint;
  readonly y: bigint;
}

interface JacobianPoint {
  readonly x: bigint;
  readonly y: bigint;
  readonly z: bigint;
}

export class P256Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'P256Error';
  }
}

export function mod(a: bigint, m: bigint = P256_P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

export function modPow(base: bigint, exp: bigint, m: bigint = P256_P): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = mod(result * b, m);
    }
    b = mod(b * b, m);
    e >>= 1n;
  }
  return result;
}

export function modInv(a: bigint, m: bigint = P256_P): bigint {
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) {
    throw new P256Error('Element is not invertible modulo prime');
  }
  return t < 0n ? t + m : t;
}

export function isOnCurve(point: AffinePoint): boolean {
  if (
    point.x < 0n ||
    point.x >= P256_P ||
    point.y < 0n ||
    point.y >= P256_P
  ) {
    return false;
  }
  const lhs = mod(point.y * point.y);
  const rhs = mod(mod(point.x * point.x * point.x) + P256_A * point.x + P256_B);
  return lhs === rhs;
}

function jacobianDouble(p: JacobianPoint): JacobianPoint {
  if (p.z === 0n || p.y === 0n) {
    return { x: 0n, y: 1n, z: 0n };
  }
  const y2 = mod(p.y * p.y);
  const s = mod(4n * p.x * y2);
  const z2 = mod(p.z * p.z);
  const m = mod(3n * p.x * p.x + P256_A * mod(z2 * z2));
  const x3 = mod(m * m - 2n * s);
  const y4 = mod(y2 * y2);
  const y3 = mod(m * (s - x3) - 8n * y4);
  const z3 = mod(2n * p.y * p.z);
  return { x: x3, y: y3, z: z3 };
}

function jacobianAdd(p: JacobianPoint, q: JacobianPoint): JacobianPoint {
  if (p.z === 0n) return q;
  if (q.z === 0n) return p;

  const z1z1 = mod(p.z * p.z);
  const z2z2 = mod(q.z * q.z);
  const u1 = mod(p.x * z2z2);
  const u2 = mod(q.x * z1z1);
  const s1 = mod(p.y * q.z * z2z2);
  const s2 = mod(q.y * p.z * z1z1);

  if (u1 === u2) {
    if (s1 !== s2) {
      return { x: 0n, y: 1n, z: 0n };
    }
    return jacobianDouble(p);
  }

  const h = mod(u2 - u1);
  const i = mod(4n * h * h);
  const j = mod(h * i);
  const r = mod(2n * (s2 - s1));
  const v = mod(u1 * i);
  const x3 = mod(r * r - j - 2n * v);
  const y3 = mod(r * (v - x3) - 2n * s1 * j);
  const z3 = mod(((p.z + q.z) * (p.z + q.z) - z1z1 - z2z2) * h);
  return { x: x3, y: y3, z: z3 };
}

export function scalarMult(
  k: bigint,
  point: AffinePoint,
  cryptoApi: Crypto = globalThis.crypto,
): AffinePoint {
  if (k <= 0n || k >= P256_N) {
    throw new P256Error('Scalar must be in [1, N-1]');
  }
  if (!isOnCurve(point)) {
    throw new P256Error('Base point is not on NIST P-256 curve');
  }

  // 128-bit random scalar blinding: (k + r * N) * P = k * P on prime-order P-256.
  const rBytes = new Uint8Array(16);
  cryptoApi.getRandomValues(rBytes);
  let r = 0n;
  let blinded = 0n;

  try {
    r = bytesToBigInt(rBytes);
    blinded = k + r * P256_N;

    // Fixed-length Montgomery ladder over bits [384..0]:
    // k < 2^256 and r < 2^128 => k + r * N < 2^385.
    let r0: JacobianPoint = { x: 0n, y: 1n, z: 0n };
    let r1: JacobianPoint = { x: point.x, y: point.y, z: 1n };

    for (let bit = 384; bit >= 0; bit--) {
      const b = (blinded >> BigInt(bit)) & 1n;
      if (b === 0n) {
        r1 = jacobianAdd(r0, r1);
        r0 = jacobianDouble(r0);
      } else {
        r0 = jacobianAdd(r0, r1);
        r1 = jacobianDouble(r1);
      }
    }

    if (r0.z === 0n) {
      throw new P256Error('Scalar multiplication resulted in point at infinity');
    }
    const zInv = modInv(r0.z);
    const zInv2 = mod(zInv * zInv);
    const zInv3 = mod(zInv2 * zInv);
    const res = {
      x: mod(r0.x * zInv2),
      y: mod(r0.y * zInv3),
    };
    if (!isOnCurve(res)) {
      throw new P256Error('Result point failed curve verification');
    }
    return res;
  } finally {
    rBytes.fill(0);
    r = 0n;
    blinded = 0n;
  }
}

export function scalarMultBase(
  k: bigint,
  cryptoApi: Crypto = globalThis.crypto,
): AffinePoint {
  return scalarMult(k, { x: P256_GX, y: P256_GY }, cryptoApi);
}

export function bigIntTo32Bytes(value: bigint): Uint8Array<ArrayBuffer> {
  if (value < 0n) {
    throw new P256Error('Cannot encode negative bigint as 32-byte big-endian');
  }
  const hex = value.toString(16).padStart(64, '0');
  if (hex.length > 64) {
    throw new P256Error('Value exceeds 32-byte range');
  }
  return hexToBytes(hex);
}

export function bytesToBigInt(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  return BigInt('0x' + bytesToHex(bytes));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new P256Error('Invalid hex string');
  }
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9\-_]*={0,2}$/.test(str)) {
    throw new P256Error('Invalid base64url encoding');
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new P256Error('Invalid base64url encoding');
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function compressPoint(point: AffinePoint): Uint8Array<ArrayBuffer> {
  if (!isOnCurve(point)) {
    throw new P256Error('Cannot compress point not on NIST P-256 curve');
  }
  const out = new Uint8Array(new ArrayBuffer(COMPRESSED_POINT_BYTES));
  out[0] = (point.y & 1n) === 0n ? 0x02 : 0x03;
  out.set(bigIntTo32Bytes(point.x), 1);
  return out;
}

export function decompressPoint(compressed: Uint8Array): AffinePoint {
  if (compressed.length !== COMPRESSED_POINT_BYTES) {
    throw new P256Error(`Compressed P-256 point must be ${COMPRESSED_POINT_BYTES} bytes`);
  }
  const prefix = compressed[0];
  if (prefix !== 0x02 && prefix !== 0x03) {
    throw new P256Error('Invalid SEC1 compressed point prefix (expected 0x02 or 0x03)');
  }
  const x = bytesToBigInt(compressed.subarray(1));
  if (x >= P256_P) {
    throw new P256Error('Point x coordinate >= field prime P');
  }

  // Since P256_P ≡ 3 (mod 4), sqrt(a) = a^((P+1)/4) mod P
  const rhs = mod(mod(x * x * x) + P256_A * x + P256_B);
  const sqrtExp = (P256_P + 1n) >> 2n;
  const yCandidate = modPow(rhs, sqrtExp, P256_P);
  if (mod(yCandidate * yCandidate) !== rhs) {
    throw new P256Error('Compressed x has no square root modulo P (not on curve)');
  }

  const wantOdd = prefix === 0x03 ? 1n : 0n;
  const y = (yCandidate & 1n) === wantOdd ? yCandidate : mod(P256_P - yCandidate);
  const point = { x, y };
  if (!isOnCurve(point)) {
    throw new P256Error('Decompressed point failed curve validation');
  }
  return point;
}

export function parseCompressedPublicKeyHex(hex: string): {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly point: AffinePoint;
  readonly canonicalHex: string;
} {
  const bytes = hexToBytes(hex);
  if (bytes.length !== COMPRESSED_POINT_BYTES) {
    throw new P256Error('Channel public key must be 66 hex characters (33 bytes)');
  }
  const point = decompressPoint(bytes);
  if (point.x === 0n) {
    throw new P256Error('Degenerate x=0 placeholder public key is rejected');
  }
  return {
    bytes,
    point,
    canonicalHex: bytesToHex(bytes),
  };
}

export function pointToJwk(point: AffinePoint, d?: bigint): JsonWebKey {
  if (!isOnCurve(point)) {
    throw new P256Error('Cannot convert off-curve point to JWK');
  }
  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: base64UrlEncode(bigIntTo32Bytes(point.x)),
    y: base64UrlEncode(bigIntTo32Bytes(point.y)),
  };
  if (d !== undefined) {
    if (d <= 0n || d >= P256_N) {
      throw new P256Error('Private scalar d out of range [1, N-1]');
    }
    jwk.d = base64UrlEncode(bigIntTo32Bytes(d));
  }
  return jwk;
}

export function jwkToPoint(jwk: JsonWebKey): AffinePoint {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new P256Error('Invalid P-256 JWK');
  }
  const xBytes = base64UrlDecode(jwk.x);
  const yBytes = base64UrlDecode(jwk.y);
  if (xBytes.length !== 32 || yBytes.length !== 32) {
    throw new P256Error('P-256 JWK coordinates must be 32 bytes each');
  }
  const point = {
    x: bytesToBigInt(xBytes),
    y: bytesToBigInt(yBytes),
  };
  if (!isOnCurve(point)) {
    throw new P256Error('JWK point is not on NIST P-256 curve');
  }
  return point;
}

/**
 * Deterministically derives a P-256 private scalar d in [1, N-1] from the offline
 * MASTER_UNLOCK_CODE using PBKDF2-HMAC-SHA-256 (600,000 iterations).
 */
export async function deriveMasterScalar(
  masterCode: string,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<bigint> {
  const normalized = masterCode.trim();
  if (normalized.length < 16) {
    throw new P256Error('Key phrase must be at least 16 characters');
  }
  const enc = new TextEncoder();
  const codeBytes = enc.encode(normalized);
  const saltBytes = enc.encode(MASTER_PBKDF2_SALT);

  const keyMaterial = await cryptoApi.subtle.importKey(
    'raw',
    codeBytes,
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const derivedBits = await cryptoApi.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltBytes,
      iterations: MASTER_PBKDF2_ITERATIONS,
    },
    keyMaterial,
    256,
  );

  const rawBytes = new Uint8Array(derivedBits);
  try {
    return scalarFromUniformBytes(rawBytes);
  } finally {
    rawBytes.fill(0);
    codeBytes.fill(0);
  }
}

/**
 * Reduces uniform random/HKDF bytes (e.g., 48 bytes / 384 bits) into a valid
 * NIST P-256 private scalar in [1, P256_N - 1] via (raw % (P256_N - 1)) + 1.
 */
export function scalarFromUniformBytes(bytes: Uint8Array): bigint {
  if (bytes.length < 32) {
    throw new P256Error('At least 32 uniform bytes are required to derive a P-256 scalar');
  }
  const rawScalar = bytesToBigInt(bytes);
  return (rawScalar % (P256_N - 1n)) + 1n;
}

export async function deriveMasterKeyPair(
  masterCode: string,
  cryptoApi: Crypto = globalThis.crypto,
): Promise<{
  readonly d: bigint;
  readonly point: AffinePoint;
  readonly publicKeyHex: string;
  readonly privateJwk: JsonWebKey;
  readonly publicJwk: JsonWebKey;
}> {
  const d = await deriveMasterScalar(masterCode, cryptoApi);
  const point = scalarMultBase(d, cryptoApi);
  const compressed = compressPoint(point);
  return {
    d,
    point,
    publicKeyHex: bytesToHex(compressed),
    privateJwk: pointToJwk(point, d),
    publicJwk: pointToJwk(point),
  };
}
