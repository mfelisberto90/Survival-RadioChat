import { MAX_CHUNKS } from './constants.js';

export const GF256_PRIMITIVE_POLY = 0x11d;

export class ErasureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ErasureError';
  }
}

const EXP_TABLE = new Uint8Array(512);
const LOG_TABLE = new Uint8Array(256);
const MUL_TABLES: readonly Uint8Array[] = (() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP_TABLE[i] = x;
    EXP_TABLE[i + 255] = x;
    LOG_TABLE[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) {
      x ^= GF256_PRIMITIVE_POLY;
    }
  }
  EXP_TABLE[510] = EXP_TABLE[0]!;
  EXP_TABLE[511] = EXP_TABLE[1]!;

  const rows: Uint8Array[] = new Array(256);
  for (let a = 0; a < 256; a++) {
    const row = new Uint8Array(256);
    if (a !== 0) {
      const logA = LOG_TABLE[a]!;
      for (let b = 1; b < 256; b++) {
        row[b] = EXP_TABLE[logA + LOG_TABLE[b]!]!;
      }
    }
    rows[a] = row;
  }
  return rows;
})();

export function gfAdd(a: number, b: number): number {
  return (a ^ b) & 0xff;
}

export function gfSub(a: number, b: number): number {
  return (a ^ b) & 0xff;
}

export function gfMul(a: number, b: number): number {
  return MUL_TABLES[a & 0xff]![b & 0xff]!;
}

export function gfInv(a: number): number {
  const v = a & 0xff;
  if (v === 0) {
    throw new ErasureError('Cannot invert zero in GF(256)');
  }
  return EXP_TABLE[255 - LOG_TABLE[v]!]!;
}

export function gfDiv(a: number, b: number): number {
  const va = a & 0xff;
  const vb = b & 0xff;
  if (vb === 0) {
    throw new ErasureError('Division by zero in GF(256)');
  }
  if (va === 0) return 0;
  return EXP_TABLE[LOG_TABLE[va]! + 255 - LOG_TABLE[vb]!]!;
}

function xorScaledSlice(
  dst: Uint8Array,
  src: Uint8Array,
  coeff: number,
): void {
  if (coeff === 0) return;
  const len = Math.min(dst.length, src.length);
  if (coeff === 1) {
    for (let i = 0; i < len; i++) {
      dst[i] = dst[i]! ^ src[i]!;
    }
    return;
  }
  const mulRow = MUL_TABLES[coeff]!;
  for (let i = 0; i < len; i++) {
    dst[i] = dst[i]! ^ mulRow[src[i]!]!;
  }
}

function scaleSliceInPlace(dst: Uint8Array, coeff: number): void {
  if (coeff === 1) return;
  if (coeff === 0) {
    dst.fill(0);
    return;
  }
  const mulRow = MUL_TABLES[coeff]!;
  for (let i = 0; i < dst.length; i++) {
    dst[i] = mulRow[dst[i]!]!;
  }
}

/**
 * Computes systematic Cauchy Reed-Solomon parity shards over GF(256) (poly 0x11d).
 * For K data shards (indices 0..K-1) and M parity shards (indices K..K+M-1, K+M <= 255):
 *   P[p][j] = 1 / ((K + p) ^ j) in GF(256).
 */
export function encodeParityShards(
  dataShards: readonly Uint8Array[],
  parityCount: number,
  shardSize?: number,
): Uint8Array[] {
  const k = dataShards.length;
  if (!Number.isInteger(k) || k < 1 || k > MAX_CHUNKS) {
    throw new ErasureError(`Data shard count must be in 1..${MAX_CHUNKS}`);
  }
  if (!Number.isInteger(parityCount) || parityCount < 0) {
    throw new ErasureError('parityCount must be a non-negative integer');
  }
  if (k + parityCount > MAX_CHUNKS) {
    throw new ErasureError(`Total shards K+M (${k + parityCount}) exceeds ${MAX_CHUNKS}`);
  }
  if (parityCount === 0) {
    return [];
  }

  let resolvedSize = shardSize ?? 0;
  if (resolvedSize === 0) {
    for (const s of dataShards) {
      if (s.length > resolvedSize) resolvedSize = s.length;
    }
  }
  if (!Number.isInteger(resolvedSize) || resolvedSize < 1) {
    throw new ErasureError('shardSize must be >= 1');
  }
  for (const s of dataShards) {
    if (s.length > resolvedSize) {
      throw new ErasureError(`Data shard (${s.length} B) exceeds shardSize (${resolvedSize} B)`);
    }
  }

  const parityShards: Uint8Array[] = [];
  for (let p = 0; p < parityCount; p++) {
    const out = new Uint8Array(resolvedSize);
    const x = k + p;
    for (let j = 0; j < k; j++) {
      const coeff = gfInv(x ^ j);
      xorScaledSlice(out, dataShards[j]!, coeff);
    }
    parityShards.push(out);
  }
  return parityShards;
}

/**
 * Reconstructs all K data shards from any K distinct data/parity shards (0 <= idx < 255)
 * using reduced Schur-complement Gaussian elimination over GF(256).
 */
export function reconstructDataShards(
  totalDataShards: number,
  shards: ReadonlyMap<number, Uint8Array>,
  shardSize?: number,
): Uint8Array[] {
  const k = totalDataShards;
  if (!Number.isInteger(k) || k < 1 || k > MAX_CHUNKS) {
    throw new ErasureError(`totalDataShards must be in 1..${MAX_CHUNKS}`);
  }

  const presentData: number[] = [];
  const missingData: number[] = [];
  for (let j = 0; j < k; j++) {
    if (shards.has(j)) {
      presentData.push(j);
    } else {
      missingData.push(j);
    }
  }

  let resolvedSize = shardSize ?? 0;
  if (resolvedSize === 0) {
    // When all data shards are present (s === 0), determine shardSize strictly from data shards
    // so stray/corrupt parity entries cannot force extra zero-padding.
    const maxSearchIdx = missingData.length === 0 ? k : MAX_CHUNKS;
    for (const [idx, buf] of shards.entries()) {
      if (idx >= 0 && idx < maxSearchIdx && buf.length > resolvedSize) {
        resolvedSize = buf.length;
      }
    }
  }
  if (!Number.isInteger(resolvedSize) || resolvedSize < 1) {
    throw new ErasureError('Cannot determine positive shardSize from provided shards');
  }

  const result = new Array<Uint8Array>(k);
  for (const j of presentData) {
    const src = shards.get(j)!;
    if (src.length > resolvedSize) {
      throw new ErasureError(`Data shard ${j} (${src.length} B) exceeds shardSize (${resolvedSize} B)`);
    }
    const copy = new Uint8Array(resolvedSize);
    copy.set(src);
    result[j] = copy;
  }

  const s = missingData.length;
  if (s === 0) {
    return result;
  }

  const usedParity: number[] = [];
  for (const [idx, buf] of shards.entries()) {
    if (idx >= k && idx < MAX_CHUNKS) {
      if (buf.length !== resolvedSize) {
        continue;
      }
      usedParity.push(idx);
      if (usedParity.length === s) break;
    }
  }

  if (usedParity.length < s) {
    throw new ErasureError(
      `Need ${s} valid parity shard(s) of length ${resolvedSize} B to recover missing data shards, got ${usedParity.length}`,
    );
  }

  // Build s x s Cauchy submatrix A and RHS parity vectors (with present data subtracted)
  const matrix: Uint8Array[] = new Array(s);
  const rhs: Uint8Array[] = new Array(s);

  for (let r = 0; r < s; r++) {
    const pIdx = usedParity[r]!;
    const pBuf = new Uint8Array(resolvedSize);
    pBuf.set(shards.get(pIdx)!);

    for (const j of presentData) {
      const coeff = gfInv(pIdx ^ j);
      xorScaledSlice(pBuf, result[j]!, coeff);
    }
    rhs[r] = pBuf;

    const row = new Uint8Array(s);
    for (let c = 0; c < s; c++) {
      row[c] = gfInv(pIdx ^ missingData[c]!);
    }
    matrix[r] = row;
  }

  // Gauss-Jordan elimination over GF(256)
  for (let col = 0; col < s; col++) {
    let pivotRow = -1;
    for (let r = col; r < s; r++) {
      if (matrix[r]![col] !== 0) {
        pivotRow = r;
        break;
      }
    }
    if (pivotRow < 0) {
      throw new ErasureError('Singular Cauchy submatrix during GF(256) elimination');
    }
    if (pivotRow !== col) {
      const tmpRow = matrix[col]!;
      matrix[col] = matrix[pivotRow]!;
      matrix[pivotRow] = tmpRow;

      const tmpRhs = rhs[col]!;
      rhs[col] = rhs[pivotRow]!;
      rhs[pivotRow] = tmpRhs;
    }

    const pivotVal = matrix[col]![col]!;
    if (pivotVal !== 1) {
      const invPivot = gfInv(pivotVal);
      const pivotRowArr = matrix[col]!;
      for (let kCol = col; kCol < s; kCol++) {
        pivotRowArr[kCol] = gfMul(invPivot, pivotRowArr[kCol]!);
      }
      scaleSliceInPlace(rhs[col]!, invPivot);
    }

    const pivotRowArr = matrix[col]!;
    const pivotRhs = rhs[col]!;
    for (let r = 0; r < s; r++) {
      if (r === col) continue;
      const rowArr = matrix[r]!;
      const factor = rowArr[col]!;
      if (factor === 0) continue;
      for (let kCol = col; kCol < s; kCol++) {
        rowArr[kCol] = rowArr[kCol]! ^ gfMul(factor, pivotRowArr[kCol]!);
      }
      xorScaledSlice(rhs[r]!, pivotRhs, factor);
    }
  }

  for (let c = 0; c < s; c++) {
    result[missingData[c]!] = rhs[c]!;
  }

  return result;
}
