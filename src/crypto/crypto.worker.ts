import { bytesToHex, parseCompressedPublicKeyHex } from './p256-math.js';
import {
  CryptoError,
  IV_BYTES,
  KeyxOpcode,
  acceptKeyxInitAndCreateReply,
  completeKeyxReplyWithSas,
  constantTimeEqual,
  createKeyxInit,
  createKeyxWrap,
  decryptWithMasterKey,
  decryptWithPeerCode,
  derivePeerIkmKey,
  encryptMessage,
  importMasterPrivateKey,
  unwrapKeyxWithMasterKey,
  unwrapKeyxWithPin,
  type KeyxInitiatorState,
  type MasterKeySession,
} from './webcrypto-e2ee.js';
import { CRYPTO_OVERHEAD_BYTES } from '../protocol/constants.js';

const MAX_KEYX_WRAP_REPLAY_CACHE = 256;

export type CryptoWorkerRequest =
  | {
      readonly id: string;
      readonly op: 'setPeerCode';
      readonly peerCode: string;
      readonly masterPublicKeyHex?: string;
    }
  | {
      readonly id: string;
      readonly op: 'unlockMasterCode';
      readonly masterCode: string;
      readonly expectedMasterPubHex: string;
    }
  | {
      readonly id: string;
      readonly op: 'encrypt';
      readonly plaintext: Uint8Array;
      readonly msgId: number;
      readonly masterPublicKeyHex: string;
      readonly peerCode?: string;
      readonly totalChunksOverride?: number;
    }
  | {
      readonly id: string;
      readonly op: 'decryptPeer';
      readonly blob: Uint8Array;
      readonly msgId: number;
      readonly totalChunks: number;
      readonly peerCode?: string;
      readonly masterPublicKeyHex?: string;
      readonly allowLegacyV0?: boolean;
    }
  | {
      readonly id: string;
      readonly op: 'decryptMaster';
      readonly blob: Uint8Array;
      readonly msgId: number;
      readonly totalChunks: number;
    }
  | { readonly id: string; readonly op: 'keyxInit' }
  | {
      readonly id: string;
      readonly op: 'keyxAccept';
      readonly initPacket: Uint8Array;
      readonly allowOverwrite?: boolean;
      readonly requireConfirm?: boolean;
    }
  | {
      readonly id: string;
      readonly op: 'keyxComplete';
      readonly replyPacket: Uint8Array;
      readonly allowOverwrite?: boolean;
      readonly requireConfirm?: boolean;
    }
  | {
      readonly id: string;
      readonly op: 'keyxConfirm';
      readonly sasCode?: string;
      readonly allowOverwrite?: boolean;
    }
  | {
      readonly id: string;
      readonly op: 'keyxWrap';
      readonly dispatchedPeerCode: string;
      readonly channelPin: string;
      readonly masterPublicKeyHex: string;
      readonly msgId: number;
    }
  | {
      readonly id: string;
      readonly op: 'keyxUnwrapPin';
      readonly wrapPacket: Uint8Array;
      readonly channelPin: string;
      readonly msgId: number;
      readonly setAsActivePeerCode?: boolean;
      readonly masterPublicKeyHex?: string;
      readonly allowLegacyV0?: boolean;
    }
  | {
      readonly id: string;
      readonly op: 'keyxUnwrapMaster';
      readonly wrapPacket: Uint8Array;
      readonly msgId: number;
      readonly setAsActivePeerCode?: boolean;
    }
  | { readonly id: string; readonly op: 'zeroize' }
  | { readonly id: string; readonly op: 'status' };

export type CryptoWorkerResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string; readonly code?: string };

interface PendingKeyxConfirmation {
  readonly ikmKey: CryptoKey;
  readonly sasCode: string;
}

function wipeKeyxInitiator(initiator: KeyxInitiatorState | null): void {
  if (!initiator) return;
  initiator.sessionId?.fill(0);
  initiator.ephPubA?.fill(0);
  initiator.packet?.fill(0);
}

function extractKeyxWrapReplayKey(wrapPacket: Uint8Array, msgId: number): string | null {
  if (wrapPacket.length < 1 + CRYPTO_OVERHEAD_BYTES + 4 || wrapPacket[0] !== KeyxOpcode.KEYX_WRAP) {
    return null;
  }
  const ivHex = bytesToHex(wrapPacket.subarray(1, 1 + IV_BYTES));
  return `${msgId}:${ivHex}`;
}

/**
 * Volatile RAM-only cryptographic session controller.
 * Holds non-extractable CryptoKeys only; never persists keys to disk or Web Storage.
 */
export function createCryptoWorkerSession(cryptoApi: Crypto = globalThis.crypto) {
  let activePeerIkmKey: CryptoKey | null = null;
  let activeMasterSession: MasterKeySession | null = null;
  let activeKeyxInitiator: KeyxInitiatorState | null = null;
  let pendingKeyxConfirmation: PendingKeyxConfirmation | null = null;
  let activeMasterPublicKeyHex = '';
  let sessionEpoch = 0;
  const seenKeyxWrapCache = new Map<string, true>();
  let mutationQueue: Promise<void> = Promise.resolve();

  function recordSeenKeyxWrap(cacheKey: string): void {
    if (seenKeyxWrapCache.has(cacheKey)) {
      seenKeyxWrapCache.delete(cacheKey);
    } else if (seenKeyxWrapCache.size >= MAX_KEYX_WRAP_REPLAY_CACHE) {
      const oldestKey = seenKeyxWrapCache.keys().next().value;
      if (oldestKey !== undefined) {
        seenKeyxWrapCache.delete(oldestKey);
      }
    }
    seenKeyxWrapCache.set(cacheKey, true);
  }

  function assertNotSeenKeyxWrap(wrapPacket: Uint8Array, msgId: number): string | null {
    const cacheKey = extractKeyxWrapReplayKey(wrapPacket, msgId);
    if (cacheKey !== null && seenKeyxWrapCache.has(cacheKey)) {
      // Refresh recency on duplicate check
      seenKeyxWrapCache.delete(cacheKey);
      seenKeyxWrapCache.set(cacheKey, true);
      throw new CryptoError('INVALID_KEYX', 'Replayed KEYX_WRAP frame rejected');
    }
    return cacheKey;
  }

  function zeroize(): void {
    sessionEpoch += 1;
    activePeerIkmKey = null;
    activeMasterSession = null;
    pendingKeyxConfirmation = null;
    activeMasterPublicKeyHex = '';
    seenKeyxWrapCache.clear();
    const prevInitiator = activeKeyxInitiator;
    activeKeyxInitiator = null;
    wipeKeyxInitiator(prevInitiator);
  }

  function enqueueSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutationQueue.then(fn, fn);
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function staleError(id: string): CryptoWorkerResponse {
    return {
      id,
      ok: false,
      error: 'Session zeroized while operation was in flight',
      code: 'SESSION_ZEROIZED',
    };
  }

  async function executeRequest(
    req: CryptoWorkerRequest,
    requestEpoch: number,
  ): Promise<CryptoWorkerResponse> {
    if (requestEpoch !== sessionEpoch) {
      return staleError(req.id);
    }

    switch (req.op) {
      case 'setPeerCode': {
        let canonicalMasterHex: string | undefined;
        if (req.masterPublicKeyHex !== undefined) {
          canonicalMasterHex = parseCompressedPublicKeyHex(req.masterPublicKeyHex).canonicalHex;
        }
        const derivedKey = await derivePeerIkmKey(req.peerCode, cryptoApi);
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        activePeerIkmKey = derivedKey;
        pendingKeyxConfirmation = null;
        if (canonicalMasterHex !== undefined) {
          activeMasterPublicKeyHex = canonicalMasterHex;
        }
        return { id: req.id, ok: true, result: { peerCodeLoaded: true } };
      }
      case 'unlockMasterCode': {
        const masterSession = await importMasterPrivateKey(
          req.masterCode,
          req.expectedMasterPubHex,
          cryptoApi,
        );
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        activeMasterSession = masterSession;
        activeMasterPublicKeyHex = masterSession.publicKeyHex;
        return {
          id: req.id,
          ok: true,
          result: {
            masterUnlocked: true,
            publicKeyHex: masterSession.publicKeyHex,
          },
        };
      }
      case 'encrypt': {
        const masterParsed = parseCompressedPublicKeyHex(req.masterPublicKeyHex);
        const result = await encryptMessage({
          plaintext: req.plaintext,
          msgId: req.msgId,
          masterPublicKeyHex: masterParsed.canonicalHex,
          ...(req.peerCode !== undefined
            ? { peerCode: req.peerCode }
            : activePeerIkmKey
              ? { peerIkmKey: activePeerIkmKey }
              : {}),
          ...(req.totalChunksOverride !== undefined
            ? { totalChunksOverride: req.totalChunksOverride }
            : {}),
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        activeMasterPublicKeyHex = masterParsed.canonicalHex;
        return { id: req.id, ok: true, result };
      }
      case 'decryptPeer': {
        const masterPublicKeyHex =
          req.masterPublicKeyHex ?? (activeMasterPublicKeyHex || undefined);
        const plaintext = await decryptWithPeerCode(req.blob, {
          msgId: req.msgId,
          totalChunks: req.totalChunks,
          ...(req.peerCode !== undefined
            ? { peerCode: req.peerCode }
            : activePeerIkmKey
              ? { peerIkmKey: activePeerIkmKey }
              : {}),
          ...(masterPublicKeyHex !== undefined ? { masterPublicKeyHex } : {}),
          ...(req.allowLegacyV0 !== undefined ? { allowLegacyV0: req.allowLegacyV0 } : {}),
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          plaintext.fill(0);
          return staleError(req.id);
        }
        return { id: req.id, ok: true, result: { plaintext } };
      }
      case 'decryptMaster': {
        if (!activeMasterSession) {
          return {
            id: req.id,
            ok: false,
            error: 'Fallback key is not loaded in volatile worker memory',
            code: 'MASTER_LOCKED',
          };
        }
        const plaintext = await decryptWithMasterKey(req.blob, {
          msgId: req.msgId,
          totalChunks: req.totalChunks,
          masterPrivateKey: activeMasterSession.privateKey,
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          plaintext.fill(0);
          return staleError(req.id);
        }
        return { id: req.id, ok: true, result: { plaintext } };
      }
      case 'keyxInit': {
        const nextInitiator = await createKeyxInit(cryptoApi);
        if (requestEpoch !== sessionEpoch) {
          wipeKeyxInitiator(nextInitiator);
          return staleError(req.id);
        }
        const prevInitiator = activeKeyxInitiator;
        activeKeyxInitiator = nextInitiator;
        wipeKeyxInitiator(prevInitiator);
        return {
          id: req.id,
          ok: true,
          result: { packet: nextInitiator.packet.slice() },
        };
      }
      case 'keyxAccept': {
        if (activePeerIkmKey !== null && req.allowOverwrite !== true && req.requireConfirm !== true) {
          throw new CryptoError(
            'INVALID_KEYX',
            'Active peer session already exists; pass allowOverwrite: true or requireConfirm: true',
          );
        }
        const accepted = await acceptKeyxInitAndCreateReply(req.initPacket, cryptoApi);
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        const derivedKey = await derivePeerIkmKey(accepted.peerCode, cryptoApi);
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        if (req.requireConfirm === true) {
          pendingKeyxConfirmation = { ikmKey: derivedKey, sasCode: accepted.sasCode };
          return {
            id: req.id,
            ok: true,
            result: {
              packet: accepted.packet,
              peerCode: accepted.peerCode,
              sasCode: accepted.sasCode,
              pendingConfirm: true,
            },
          };
        }
        if (activePeerIkmKey !== null && req.allowOverwrite !== true) {
          throw new CryptoError(
            'INVALID_KEYX',
            'Active peer session already exists; pass allowOverwrite: true or requireConfirm: true',
          );
        }
        activePeerIkmKey = derivedKey;
        pendingKeyxConfirmation = null;
        return {
          id: req.id,
          ok: true,
          result: {
            packet: accepted.packet,
            peerCode: accepted.peerCode,
            sasCode: accepted.sasCode,
          },
        };
      }
      case 'keyxComplete': {
        const initiator = activeKeyxInitiator;
        if (!initiator) {
          return {
            id: req.id,
            ok: false,
            error: 'No pending KEYX_INIT handshake in worker memory',
            code: 'INVALID_KEYX',
          };
        }
        if (activePeerIkmKey !== null && req.allowOverwrite !== true && req.requireConfirm !== true) {
          throw new CryptoError(
            'INVALID_KEYX',
            'Active peer session already exists; pass allowOverwrite: true or requireConfirm: true',
          );
        }
        const { peerCode, sasCode } = await completeKeyxReplyWithSas(
          req.replyPacket,
          initiator,
          cryptoApi,
        );
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        const derivedKey = await derivePeerIkmKey(peerCode, cryptoApi);
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        wipeKeyxInitiator(initiator);
        if (activeKeyxInitiator === initiator) {
          activeKeyxInitiator = null;
        }
        if (req.requireConfirm === true) {
          pendingKeyxConfirmation = { ikmKey: derivedKey, sasCode };
          return {
            id: req.id,
            ok: true,
            result: { peerCode, sasCode, pendingConfirm: true },
          };
        }
        if (activePeerIkmKey !== null && req.allowOverwrite !== true) {
          throw new CryptoError(
            'INVALID_KEYX',
            'Active peer session already exists; pass allowOverwrite: true or requireConfirm: true',
          );
        }
        activePeerIkmKey = derivedKey;
        pendingKeyxConfirmation = null;
        return { id: req.id, ok: true, result: { peerCode, sasCode } };
      }
      case 'keyxConfirm': {
        if (!pendingKeyxConfirmation) {
          throw new CryptoError('INVALID_KEYX', 'No pending KEYX confirmation in worker memory');
        }
        if (req.sasCode !== undefined) {
          const enc = new TextEncoder();
          const expectedBytes = enc.encode(pendingKeyxConfirmation.sasCode);
          const providedBytes = enc.encode(req.sasCode.trim().toUpperCase());
          const matched = constantTimeEqual(expectedBytes, providedBytes);
          expectedBytes.fill(0);
          providedBytes.fill(0);
          if (!matched) {
            throw new CryptoError('INVALID_KEYX', 'KEYX SAS verification code mismatch');
          }
        }
        if (activePeerIkmKey !== null && req.allowOverwrite === false) {
          throw new CryptoError('INVALID_KEYX', 'Active peer session overwrite rejected');
        }
        activePeerIkmKey = pendingKeyxConfirmation.ikmKey;
        const confirmedSas = pendingKeyxConfirmation.sasCode;
        pendingKeyxConfirmation = null;
        return { id: req.id, ok: true, result: { confirmed: true, sasCode: confirmedSas } };
      }
      case 'keyxWrap': {
        const masterParsed = parseCompressedPublicKeyHex(req.masterPublicKeyHex);
        const packet = await createKeyxWrap({
          dispatchedPeerCode: req.dispatchedPeerCode,
          channelPin: req.channelPin,
          masterPublicKeyHex: masterParsed.canonicalHex,
          msgId: req.msgId,
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        activeMasterPublicKeyHex = masterParsed.canonicalHex;
        return { id: req.id, ok: true, result: { packet } };
      }
      case 'keyxUnwrapPin': {
        const cacheKey = assertNotSeenKeyxWrap(req.wrapPacket, req.msgId);
        const masterPublicKeyHex =
          req.masterPublicKeyHex ?? (activeMasterPublicKeyHex || undefined);
        const peerCode = await unwrapKeyxWithPin(req.wrapPacket, {
          channelPin: req.channelPin,
          msgId: req.msgId,
          ...(masterPublicKeyHex !== undefined ? { masterPublicKeyHex } : {}),
          ...(req.allowLegacyV0 !== undefined ? { allowLegacyV0: req.allowLegacyV0 } : {}),
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        let nextKey: CryptoKey | null = null;
        if (req.setAsActivePeerCode) {
          nextKey = await derivePeerIkmKey(peerCode, cryptoApi);
          if (requestEpoch !== sessionEpoch) {
            return staleError(req.id);
          }
        }
        if (cacheKey !== null) {
          recordSeenKeyxWrap(cacheKey);
        }
        if (nextKey !== null) {
          activePeerIkmKey = nextKey;
          pendingKeyxConfirmation = null;
        }
        return { id: req.id, ok: true, result: { peerCode } };
      }
      case 'keyxUnwrapMaster': {
        if (!activeMasterSession) {
          return {
            id: req.id,
            ok: false,
            error: 'Fallback key is not loaded in volatile worker memory',
            code: 'MASTER_LOCKED',
          };
        }
        const cacheKey = assertNotSeenKeyxWrap(req.wrapPacket, req.msgId);
        const peerCode = await unwrapKeyxWithMasterKey(req.wrapPacket, {
          masterPrivateKey: activeMasterSession.privateKey,
          msgId: req.msgId,
          cryptoApi,
        });
        if (requestEpoch !== sessionEpoch) {
          return staleError(req.id);
        }
        let nextKey: CryptoKey | null = null;
        if (req.setAsActivePeerCode) {
          nextKey = await derivePeerIkmKey(peerCode, cryptoApi);
          if (requestEpoch !== sessionEpoch) {
            return staleError(req.id);
          }
        }
        if (cacheKey !== null) {
          recordSeenKeyxWrap(cacheKey);
        }
        if (nextKey !== null) {
          activePeerIkmKey = nextKey;
          pendingKeyxConfirmation = null;
        }
        return { id: req.id, ok: true, result: { peerCode } };
      }
      case 'zeroize': {
        zeroize();
        return { id: req.id, ok: true, result: { zeroized: true } };
      }
      case 'status': {
        return {
          id: req.id,
          ok: true,
          result: {
            peerCodeLoaded: activePeerIkmKey !== null,
            masterUnlocked: activeMasterSession !== null,
            pendingKeyx: activeKeyxInitiator !== null,
          },
        };
      }
    }
  }

  async function handleRequest(req: CryptoWorkerRequest): Promise<CryptoWorkerResponse> {
    if (req.op === 'zeroize') {
      zeroize();
      return { id: req.id, ok: true, result: { zeroized: true } };
    }
    if (req.op === 'status') {
      return {
        id: req.id,
        ok: true,
        result: {
          peerCodeLoaded: activePeerIkmKey !== null,
          masterUnlocked: activeMasterSession !== null,
          pendingKeyx: activeKeyxInitiator !== null,
        },
      };
    }

    const requestEpoch = sessionEpoch;
    return enqueueSerialized(async () => {
      try {
        return await executeRequest(req, requestEpoch);
      } catch (err) {
        const code =
          err instanceof Error && 'code' in err && typeof err.code === 'string'
            ? err.code
            : undefined;
        return {
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : 'Unknown crypto worker error',
          ...(code ? { code } : {}),
        };
      }
    });
  }

  return { handleRequest, zeroize };
}

interface WorkerLikeScope {
  addEventListener: (type: 'message', listener: (ev: MessageEvent<CryptoWorkerRequest>) => void) => void;
  postMessage: (message: CryptoWorkerResponse, transfer?: Transferable[]) => void;
}

// Attach DedicatedWorker message loop only when running inside a Web Worker environment
const maybeScope = globalThis as unknown as Partial<WorkerLikeScope> & { window?: unknown };
if (typeof maybeScope.window === 'undefined' && typeof maybeScope.postMessage === 'function' && typeof maybeScope.addEventListener === 'function') {
  const session = createCryptoWorkerSession();
  maybeScope.addEventListener('message', (event: MessageEvent<CryptoWorkerRequest>) => {
    if (!event.data || typeof event.data !== 'object' || typeof event.data.id !== 'string') {
      return;
    }
    void session.handleRequest(event.data).then((response) => {
      maybeScope.postMessage?.(response);
    });
  });
}
