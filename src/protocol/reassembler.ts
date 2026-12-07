import {
  MAX_CHUNKS,
  MAX_CHUNK_DATA,
  PacketType,
  ROBUSTO_K1_CHUNK_DATA,
  ROBUSTO_MAX_CHUNK_DATA,
  ROBUSTO_OFDM_CHUNK_DATA,
} from './constants.js';
import { type ParsedChunk, parseParityTrailer } from './chunker.js';
import { reconstructDataShards } from './erasure-gf256.js';

export const DEFAULT_MAX_CONCURRENT_MESSAGES = 16;
export const DEFAULT_MESSAGE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_CANDIDATES_PER_INDEX = 2;

const VALID_RS_SHARD_SIZES = new Set<number>([
  MAX_CHUNK_DATA - 1,
  ROBUSTO_OFDM_CHUNK_DATA - 2,
  ROBUSTO_K1_CHUNK_DATA - 2,
]);

export interface ReassemblyProgress {
  readonly msgId: number;
  readonly received: number;
  readonly total: number;
  readonly complete: boolean;
  readonly missingIndices: readonly number[];
  readonly duplicateCount: number;
  readonly ignoredSpoofCount: number;
}

interface MessageSlot {
  readonly msgId: number;
  readonly totalChunks: number;
  readonly createdAtMs: number;
  duplicateCount: number;
  ignoredSpoofCount: number;
  readonly candidatesByIndex: Map<number, Uint8Array[]>;
}

/**
 * Anti-DoS bounded Map with deterministic FIFO/LRU eviction order.
 */
export class BoundedMap<K, V> {
  private readonly store = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('BoundedMap maxEntries must be >= 1');
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.store.size;
  }

  has(key: K): boolean {
    return this.store.has(key);
  }

  get(key: K): V | undefined {
    return this.store.get(key);
  }

  set(key: K, value: V): K | undefined {
    let evictedKey: K | undefined;
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next();
      if (!oldest.done) {
        evictedKey = oldest.value;
        this.store.delete(evictedKey);
      }
    }
    this.store.set(key, value);
    return evictedKey;
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  entries(): IterableIterator<[K, V]> {
    return this.store.entries();
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ReassemblyManagerOptions {
  readonly maxConcurrentMessages?: number;
  readonly ttlMs?: number;
  readonly maxCandidatesPerIndex?: number;
  readonly now?: () => number;
}

function pushUniqueAssembly(out: Uint8Array[], candidate: Uint8Array | null): void {
  if (!candidate) return;
  if (!out.some((existing) => bytesEqual(existing, candidate))) {
    out.push(candidate);
  }
}

function* generateCombinations<T>(
  items: readonly T[],
  chooseCount: number,
  start = 0,
  chosen: T[] = [],
): Generator<readonly T[]> {
  if (chosen.length === chooseCount) {
    yield chosen.slice();
    return;
  }
  const need = chooseCount - chosen.length;
  for (let i = start; i <= items.length - need; i++) {
    chosen.push(items[i]!);
    yield* generateCombinations(items, chooseCount, i + 1, chosen);
    chosen.pop();
  }
}

/**
 * Bounded, TTL-enforced chunk reassembler resistant to memory exhaustion and chunk-spoofing DoS.
 */
export class ReassemblyManager {
  private readonly sessions: BoundedMap<number, MessageSlot>;
  private readonly maxConcurrentMessages: number;
  private readonly ttlMs: number;
  private readonly maxCandidatesPerIndex: number;
  private readonly now: () => number;

  constructor(options: ReassemblyManagerOptions = {}) {
    const maxMessages = options.maxConcurrentMessages ?? DEFAULT_MAX_CONCURRENT_MESSAGES;
    this.maxConcurrentMessages = maxMessages;
    this.ttlMs = options.ttlMs ?? DEFAULT_MESSAGE_TTL_MS;
    this.maxCandidatesPerIndex =
      options.maxCandidatesPerIndex ?? DEFAULT_MAX_CANDIDATES_PER_INDEX;
    this.now = options.now ?? (() => Date.now());

    if (this.ttlMs <= 0 || !Number.isFinite(this.ttlMs)) {
      throw new RangeError('ttlMs must be a positive finite number');
    }
    if (!Number.isInteger(this.maxCandidatesPerIndex) || this.maxCandidatesPerIndex < 1) {
      throw new RangeError('maxCandidatesPerIndex must be >= 1');
    }
    this.sessions = new BoundedMap<number, MessageSlot>(maxMessages);
  }

  get activeMessageCount(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  pruneExpired(nowMs: number = this.now()): number {
    let removed = 0;
    const toDelete: number[] = [];
    for (const [msgId, slot] of this.sessions.entries()) {
      if (nowMs - slot.createdAtMs >= this.ttlMs) {
        toDelete.push(msgId);
      }
    }
    for (const msgId of toDelete) {
      if (this.sessions.delete(msgId)) {
        removed++;
      }
    }
    return removed;
  }

  private evictForNewSlot(): void {
    if (this.sessions.size < this.maxConcurrentMessages) return;

    let tier1Victim: number | undefined; // Completed or 1-chunk noise slots
    let tier2Victim: number | undefined; // Multi-chunk slots with <= 1 received chunk
    let tier3Victim: number | undefined; // Oldest active multi-chunk slot

    for (const [id, slot] of this.sessions.entries()) {
      tier3Victim ??= id;
      const isCompletedOrSingleChunk =
        slot.totalChunks === 1 || slot.candidatesByIndex.size >= slot.totalChunks;
      if (isCompletedOrSingleChunk) {
        tier1Victim = id;
        break;
      }
      if (tier2Victim === undefined && slot.candidatesByIndex.size <= 1) {
        tier2Victim = id;
      }
    }

    const victim = tier1Victim ?? tier2Victim ?? tier3Victim;
    if (victim !== undefined) {
      this.sessions.delete(victim);
    }
  }

  ingestChunk(chunk: ParsedChunk): ReassemblyProgress {
    if (chunk.pktType !== PacketType.DATA_CHUNK) {
      throw new Error('ReassemblyManager only ingests DATA_CHUNK packets');
    }

    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const validTotal =
      Number.isInteger(chunk.totalChunks) &&
      chunk.totalChunks >= 1 &&
      chunk.totalChunks <= MAX_CHUNKS;
    const validIndex =
      Number.isInteger(chunk.chunkIndex) &&
      chunk.chunkIndex >= 0 &&
      chunk.chunkIndex < MAX_CHUNKS;
    const validLen =
      chunk.payload.length > 0 && chunk.payload.length <= ROBUSTO_MAX_CHUNK_DATA;
    const isParity = validTotal && validIndex && chunk.chunkIndex >= chunk.totalChunks;
    const isValidParityPayload =
      !isParity || parseParityTrailer(chunk.payload, chunk.totalChunks) !== null;
    const structurallyValid = validTotal && validIndex && validLen && isValidParityPayload;

    let slot = this.sessions.get(chunk.msgId);
    if (!slot) {
      if (!structurallyValid) {
        const safeTotal = validTotal ? chunk.totalChunks : 1;
        return {
          msgId: chunk.msgId,
          received: 0,
          total: safeTotal,
          complete: false,
          missingIndices: Array.from({ length: safeTotal }, (_, i) => i),
          duplicateCount: 0,
          ignoredSpoofCount: 1,
        };
      }
      this.evictForNewSlot();
      slot = {
        msgId: chunk.msgId,
        totalChunks: chunk.totalChunks,
        createdAtMs: nowMs,
        duplicateCount: 0,
        ignoredSpoofCount: 0,
        candidatesByIndex: new Map<number, Uint8Array[]>(),
      };
      this.sessions.set(chunk.msgId, slot);
    } else if (!structurallyValid || chunk.totalChunks !== slot.totalChunks) {
      // Do not refresh LRU recency on mismatched/spoofed/malformed chunks
      slot.ignoredSpoofCount++;
      return this.buildProgress(slot);
    } else {
      // Refresh LRU order in BoundedMap only on structurally valid chunks
      this.sessions.set(chunk.msgId, slot);
    }

    const existingList = slot.candidatesByIndex.get(chunk.chunkIndex);
    if (!existingList) {
      slot.candidatesByIndex.set(chunk.chunkIndex, [chunk.payload.slice()]);
    } else {
      const isDuplicate = existingList.some((candidate) => bytesEqual(candidate, chunk.payload));
      if (isDuplicate) {
        slot.duplicateCount++;
      } else if (existingList.length < this.maxCandidatesPerIndex) {
        existingList.push(chunk.payload.slice());
      } else {
        slot.ignoredSpoofCount++;
      }
    }

    return this.buildProgress(slot);
  }

  getProgress(msgId: number): ReassemblyProgress | null {
    this.pruneExpired();
    const slot = this.sessions.get(msgId);
    return slot ? this.buildProgress(slot) : null;
  }

  getMissingIndices(msgId: number): number[] {
    const progress = this.getProgress(msgId);
    return progress ? [...progress.missingIndices] : [];
  }

  getCandidates(msgId: number, chunkIndex: number): readonly Uint8Array[] {
    this.pruneExpired();
    const slot = this.sessions.get(msgId);
    if (!slot) return [];
    return slot.candidatesByIndex.get(chunkIndex) ?? [];
  }

  private selectRecoveryIndices(slot: MessageSlot): number[] | null {
    if (slot.candidatesByIndex.size < slot.totalChunks) {
      return null;
    }
    const k = slot.totalChunks;
    const chosen: number[] = [];
    for (let i = 0; i < k; i++) {
      if (slot.candidatesByIndex.has(i)) {
        chosen.push(i);
      }
    }
    if (chosen.length < k) {
      const lastDataCands = slot.candidatesByIndex.get(k - 1);
      let expectedShardSize: number | null = null;
      if (k >= 2) {
        for (let i = 0; i < k - 1; i++) {
          const cands = slot.candidatesByIndex.get(i);
          if (cands && cands.length > 0) {
            const validMatch = cands.find((c) => VALID_RS_SHARD_SIZES.has(c.length));
            if (validMatch) {
              expectedShardSize = validMatch.length;
              break;
            }
            expectedShardSize ??= cands[0]!.length;
          }
        }
      }
      const parityIndices = Array.from(slot.candidatesByIndex.keys())
        .filter((idx) => idx >= k)
        .sort((a, b) => a - b);

      const compatibleParity: number[] = [];
      const fallbackParity: number[] = [];

      for (const pIdx of parityIndices) {
        const pList = slot.candidatesByIndex.get(pIdx) ?? [];
        const hasCompatible = pList.some((buf) => {
          const parsed = parseParityTrailer(buf, k);
          if (!parsed) return false;
          if (expectedShardSize !== null && parsed.shardSize !== expectedShardSize) return false;
          if (lastDataCands && !lastDataCands.some((d) => d.length === parsed.lastChunkLen)) {
            return false;
          }
          return true;
        });
        if (hasCompatible) {
          compatibleParity.push(pIdx);
        } else {
          fallbackParity.push(pIdx);
        }
      }

      for (const pIdx of [...compatibleParity, ...fallbackParity]) {
        chosen.push(pIdx);
        if (chosen.length === k) break;
      }
    }
    return chosen.length === k ? chosen : null;
  }

  private assembleFromShardMap(slot: MessageSlot, chosen: ReadonlyMap<number, Uint8Array>): Uint8Array | null {
    const k = slot.totalChunks;
    let allDataPresent = true;
    for (let i = 0; i < k; i++) {
      if (!chosen.has(i)) {
        allDataPresent = false;
        break;
      }
    }

    if (allDataPresent) {
      let totalBytes = 0;
      const parts: Uint8Array[] = [];
      for (let i = 0; i < k; i++) {
        const part = chosen.get(i)!;
        parts.push(part);
        totalBytes += part.length;
      }
      const assembled = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of parts) {
        assembled.set(part, offset);
        offset += part.length;
      }
      return assembled;
    }

    // Systematic Cauchy RS GF(256) reconstruction
    let shardSize = -1;
    let lastChunkLen = -1;
    const rsShards = new Map<number, Uint8Array>();

    for (const [idx, buf] of chosen.entries()) {
      if (idx >= k) {
        const parsed = parseParityTrailer(buf, k);
        if (!parsed) return null;
        if (shardSize === -1) {
          shardSize = parsed.shardSize;
          lastChunkLen = parsed.lastChunkLen;
        } else if (shardSize !== parsed.shardSize || lastChunkLen !== parsed.lastChunkLen) {
          return null;
        }
        rsShards.set(idx, buf.subarray(0, parsed.shardSize));
      }
    }

    if (shardSize < 1 || lastChunkLen < 1) {
      return null;
    }

    for (const [idx, buf] of chosen.entries()) {
      if (idx < k) {
        const expectedLen = idx === k - 1 ? lastChunkLen : shardSize;
        if (buf.length !== expectedLen) {
          return null;
        }
        rsShards.set(idx, buf);
      }
    }

    try {
      const recovered = reconstructDataShards(k, rsShards, shardSize);
      const totalBytes = (k - 1) * shardSize + lastChunkLen;
      const assembled = new Uint8Array(totalBytes);
      let offset = 0;
      for (let i = 0; i < k - 1; i++) {
        const shard = recovered[i]!;
        assembled.set(shard, offset);
        offset += shard.length;
      }
      const lastShard = recovered[k - 1]!.subarray(0, lastChunkLen);
      assembled.set(lastShard, offset);
      return assembled;
    } catch {
      return null;
    }
  }

  assemblePrimary(msgId: number): Uint8Array | null {
    this.pruneExpired();
    const slot = this.sessions.get(msgId);
    if (!slot) return null;
    const indices = this.selectRecoveryIndices(slot);
    if (!indices) return null;

    const chosen = new Map<number, Uint8Array>();
    for (const idx of indices) {
      const primary = slot.candidatesByIndex.get(idx)?.[0];
      if (!primary) return null;
      chosen.set(idx, primary);
    }
    return this.assembleFromShardMap(slot, chosen);
  }

  /**
   * Returns up to `maxCombinations` candidate assemblies when spoofed/colliding
   * duplicate candidates or parity recovery shards exist, allowing AES-GCM
   * decryption downstream to recover the intact blob even under CRC6 collisions.
   */
  assembleCandidateVariants(msgId: number, maxCombinations = 16): Uint8Array[] {
    if (!Number.isInteger(maxCombinations) || maxCombinations < 1) {
      throw new RangeError('maxCombinations must be a positive integer >= 1');
    }
    this.pruneExpired();
    const slot = this.sessions.get(msgId);
    if (!slot) return [];
    const indices = this.selectRecoveryIndices(slot);
    if (!indices) return [];

    const k = slot.totalChunks;
    const usableParity = Array.from(slot.candidatesByIndex.keys())
      .filter((idx) => idx >= k)
      .sort((a, b) => a - b);

    const perIndex: Uint8Array[][] = [];
    let hasMultiple = false;
    for (const idx of indices) {
      const list = slot.candidatesByIndex.get(idx);
      if (!list || list.length === 0) return [];
      if (list.length > 1) hasMultiple = true;
      perIndex.push(list);
    }

    const primaryCap =
      usableParity.length > 0 && maxCombinations > 1
        ? Math.max(2, Math.ceil(maxCombinations / 2))
        : maxCombinations;

    let combinations: Uint8Array[][] = [[]];
    let truncated = false;
    for (const options of perIndex) {
      const next: Uint8Array[][] = [];
      for (const prefix of combinations) {
        for (const opt of options) {
          next.push([...prefix, opt]);
          if (next.length >= primaryCap) {
            truncated = true;
            break;
          }
        }
        if (next.length >= primaryCap) break;
      }
      combinations = next;
    }

    if (truncated && hasMultiple && primaryCap >= 2) {
      // Ensure the all-latest candidate path (e.g. when spoofs arrived before legitimate chunks
      // across >4 indices) is always included even when Cartesian product truncates.
      const allLatest = perIndex.map((list) => list[list.length - 1]!);
      const alreadyPresent = combinations.some((parts) =>
        parts.every((p, idx) => bytesEqual(p, allLatest[idx]!)),
      );
      if (!alreadyPresent) {
        combinations[combinations.length - 1] = allLatest;
      }
    }

    const assembled: Uint8Array[] = [];
    for (const parts of combinations) {
      const map = new Map<number, Uint8Array>();
      for (let i = 0; i < indices.length; i++) {
        map.set(indices[i]!, parts[i]!);
      }
      pushUniqueAssembly(assembled, this.assembleFromShardMap(slot, map));
      if (assembled.length >= maxCombinations) {
        return assembled;
      }
    }

    if (usableParity.length === 0 || assembled.length >= maxCombinations) {
      return assembled;
    }

    // Generate bounded parity substitution combinations to break CRC6-collision deadlocks
    // where corrupted data chunks occupy 0..K-1 while valid parity shards >= K exist.
    const presentData: number[] = [];
    for (let i = 0; i < k; i++) {
      if (slot.candidatesByIndex.has(i)) {
        presentData.push(i);
      }
    }

    let modeShardSize: number | null = null;
    let modeLastLen: number | null = null;
    for (const pIdx of usableParity) {
      for (const pBuf of slot.candidatesByIndex.get(pIdx) ?? []) {
        const parsed = parseParityTrailer(pBuf, k);
        if (parsed) {
          modeShardSize = parsed.shardSize;
          modeLastLen = parsed.lastChunkLen;
          break;
        }
      }
      if (modeShardSize !== null) break;
    }

    const suspectData: number[] = [];
    const normalData: number[] = [];
    for (const idx of presentData) {
      const cands = slot.candidatesByIndex.get(idx) ?? [];
      const hasMulti = cands.length > 1;
      const expectedLen =
        modeShardSize !== null && modeLastLen !== null
          ? idx === k - 1
            ? modeLastLen
            : modeShardSize
          : null;
      const hasLenMismatch = expectedLen !== null && cands.some((c) => c.length !== expectedLen);
      if (hasMulti || hasLenMismatch) {
        suspectData.push(idx);
      } else {
        normalData.push(idx);
      }
    }
    const orderedData = [...suspectData, ...normalData];

    const neededBase = Math.max(0, k - presentData.length);
    const maxReplace = Math.min(presentData.length, usableParity.length - neededBase);
    const maxAttempts = Math.max(32, maxCombinations * 4);
    let attempts = 0;

    const trySubset = (keptData: readonly number[], paritySelection: readonly number[]): boolean => {
      const tryDataLatest = keptData.some(
        (idx) => (slot.candidatesByIndex.get(idx)?.length ?? 0) > 1,
      );
      const tryParityLatest = paritySelection.some(
        (pIdx) => (slot.candidatesByIndex.get(pIdx)?.length ?? 0) > 1,
      );
      const dataModes = tryDataLatest ? [false, true] : [false];
      const parityModes = tryParityLatest ? [false, true] : [false];
      for (const useLatestData of dataModes) {
        for (const useLatestParity of parityModes) {
          const map = new Map<number, Uint8Array>();
          for (const dIdx of keptData) {
            const list = slot.candidatesByIndex.get(dIdx)!;
            map.set(dIdx, useLatestData ? list[list.length - 1]! : list[0]!);
          }
          for (const pIdx of paritySelection) {
            const pList = slot.candidatesByIndex.get(pIdx)!;
            map.set(pIdx, useLatestParity ? pList[pList.length - 1]! : pList[0]!);
          }
          attempts++;
          pushUniqueAssembly(assembled, this.assembleFromShardMap(slot, map));
          if (assembled.length >= maxCombinations || attempts >= maxAttempts) {
            return true;
          }
        }
      }
      return false;
    };

    for (let r = 0; r <= maxReplace; r++) {
      const needParityCount = neededBase + r;
      if (needParityCount === 0 || needParityCount > usableParity.length) continue;

      const dropSets =
        r === 0 ? [[]] : generateCombinations(orderedData, r);
      for (const dropList of dropSets) {
        const dropSet = new Set<number>(dropList);
        const keptData = presentData.filter((d) => !dropSet.has(d));
        for (const paritySel of generateCombinations(usableParity, needParityCount)) {
          if (trySubset(keptData, paritySel)) {
            return assembled;
          }
        }
      }
    }

    return assembled;
  }

  delete(msgId: number): boolean {
    return this.sessions.delete(msgId);
  }

  clear(): void {
    this.sessions.clear();
  }

  private buildProgress(slot: MessageSlot): ReassemblyProgress {
    const missingDataIndices: number[] = [];
    for (let i = 0; i < slot.totalChunks; i++) {
      if (!slot.candidatesByIndex.has(i)) {
        missingDataIndices.push(i);
      }
    }
    const distinctShards = slot.candidatesByIndex.size;
    const complete = distinctShards >= slot.totalChunks;
    return {
      msgId: slot.msgId,
      received: Math.min(slot.totalChunks, distinctShards),
      total: slot.totalChunks,
      complete,
      missingIndices: complete ? [] : missingDataIndices,
      duplicateCount: slot.duplicateCount,
      ignoredSpoofCount: slot.ignoredSpoofCount,
    };
  }
}
