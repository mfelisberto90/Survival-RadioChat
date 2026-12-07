import type { RadioProfileId } from '../protocol/constants.js';
import type { CryptoWorkerRequest, CryptoWorkerResponse } from '../crypto/crypto.worker.js';
import type {
  DspWorkerRequest,
  DspWorkerResponse,
  SpectrumAnalysisResult,
} from '../audio/dsp.worker.js';
import type { EncodedChunkWaveform, UniversalRxStatus } from '../audio/ggwave-codec.js';
import type { EncryptMessageResult } from '../crypto/webcrypto-e2ee.js';

export const DEFAULT_WORKER_RPC_TIMEOUT_MS = 35_000;

export class WorkerRpcError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'WorkerRpcError';
    this.code = code;
  }
}

export interface WorkerClientOptions {
  readonly worker?: Worker;
  readonly onCrash?: (err: Error) => void;
  readonly rpcTimeoutMs?: number;
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type RpcResponseBase =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string; readonly code?: string };

class WorkerRpcChannel<
  TReq extends { readonly id: string; readonly op: string },
  TRes extends RpcResponseBase,
> {
  private worker: Worker;
  private readonly canRespawn: boolean;
  private readonly createWorker: () => Worker;
  private readonly onCrash: ((err: Error) => void) | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly idPrefix: string;
  private readonly defaultError: string;
  private readonly pending = new Map<string, PendingRpc>();
  private seq = 0;
  private disposed = false;

  constructor(config: {
    readonly createWorker: () => Worker;
    readonly options?: WorkerClientOptions;
    readonly idPrefix: string;
    readonly defaultError: string;
  }) {
    this.createWorker = config.createWorker;
    this.canRespawn = config.options?.worker === undefined;
    this.onCrash = config.options?.onCrash;
    this.defaultTimeoutMs = config.options?.rpcTimeoutMs ?? DEFAULT_WORKER_RPC_TIMEOUT_MS;
    this.idPrefix = config.idPrefix;
    this.defaultError = config.defaultError;
    this.worker = config.options?.worker ?? config.createWorker();
    this.attachListeners(this.worker);
  }

  private rejectAllPending(err: Error): void {
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private attachListeners(target: Worker): void {
    target.addEventListener('message', (ev: MessageEvent<TRes>) => {
      if (target !== this.worker) return;
      const msg = ev.data;
      if (!msg || typeof msg.id !== 'string') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new WorkerRpcError(msg.error, msg.code));
      }
    });

    target.addEventListener('messageerror', () => {
      if (target !== this.worker) return;
      this.rejectAllPending(
        new WorkerRpcError('Worker message deserialization failed', 'MESSAGE_ERROR'),
      );
    });

    target.addEventListener('error', (ev) => {
      if (target !== this.worker) return;
      const err = new WorkerRpcError(ev.message || this.defaultError, 'WORKER_CRASHED');
      this.rejectAllPending(err);
      if (!this.disposed && this.canRespawn) {
        try {
          target.terminate();
        } catch {
          // Ignore termination failures on already-crashed worker
        }
        this.worker = this.createWorker();
        this.attachListeners(this.worker);
      }
      this.onCrash?.(err);
    });
  }

  call<T>(
    req: DistributiveOmit<TReq, 'id'>,
    transfers: Transferable[] = [],
    timeoutMs: number = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new WorkerRpcError('Worker client disposed', 'WORKER_DISPOSED'));
    }
    const id = `${this.idPrefix}-${++this.seq}`;
    const full = { ...req, id } as TReq;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(
          new WorkerRpcError(
            `${this.defaultError} (${req.op} timed out after ${timeoutMs} ms)`,
            'RPC_TIMEOUT',
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      try {
        if (transfers.length > 0) {
          this.worker.postMessage(full, transfers);
        } else {
          this.worker.postMessage(full);
        }
      } catch (err) {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
        }
        reject(
          err instanceof Error
            ? new WorkerRpcError(err.message, 'POST_MESSAGE_FAILED')
            : new WorkerRpcError('Failed to post message to worker', 'POST_MESSAGE_FAILED'),
        );
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPending(new WorkerRpcError('Worker client disposed', 'WORKER_DISPOSED'));
    try {
      this.worker.terminate();
    } catch {
      // Ignore termination failures
    }
  }
}

export class CryptoWorkerClient {
  private readonly channel: WorkerRpcChannel<CryptoWorkerRequest, CryptoWorkerResponse>;

  constructor(workerOrOptions?: Worker | WorkerClientOptions) {
    const options: WorkerClientOptions | undefined =
      workerOrOptions && 'postMessage' in workerOrOptions
        ? { worker: workerOrOptions }
        : workerOrOptions;
    this.channel = new WorkerRpcChannel<CryptoWorkerRequest, CryptoWorkerResponse>({
      createWorker: () =>
        new Worker(new URL('../crypto/crypto.worker.ts', import.meta.url), {
          type: 'module',
        }),
      ...(options ? { options } : {}),
      idPrefix: 'c',
      defaultError: 'Crypto worker failed',
    });
  }

  private call<T>(req: DistributiveOmit<CryptoWorkerRequest, 'id'>): Promise<T> {
    return this.channel.call<T>(req);
  }

  setPeerCode(peerCode: string): Promise<{ readonly peerCodeLoaded: boolean }> {
    return this.call({ op: 'setPeerCode', peerCode });
  }

  unlockMasterCode(
    masterCode: string,
    expectedMasterPubHex: string,
  ): Promise<{ readonly masterUnlocked: boolean; readonly publicKeyHex: string }> {
    return this.call({ op: 'unlockMasterCode', masterCode, expectedMasterPubHex });
  }

  encrypt(
    plaintext: Uint8Array,
    msgId: number,
    masterPublicKeyHex: string,
    peerCode?: string,
    totalChunksOverride?: number,
  ): Promise<EncryptMessageResult> {
    return this.call({
      op: 'encrypt',
      plaintext,
      msgId,
      masterPublicKeyHex,
      ...(peerCode !== undefined ? { peerCode } : {}),
      ...(totalChunksOverride !== undefined ? { totalChunksOverride } : {}),
    });
  }

  decryptPeer(
    blob: Uint8Array,
    msgId: number,
    totalChunks: number,
    peerCode?: string,
    masterPublicKeyHex?: string,
  ): Promise<{ readonly plaintext: Uint8Array }> {
    return this.call({
      op: 'decryptPeer',
      blob,
      msgId,
      totalChunks,
      ...(peerCode !== undefined ? { peerCode } : {}),
      ...(masterPublicKeyHex !== undefined ? { masterPublicKeyHex } : {}),
    });
  }

  decryptMaster(
    blob: Uint8Array,
    msgId: number,
    totalChunks: number,
  ): Promise<{ readonly plaintext: Uint8Array }> {
    return this.call({ op: 'decryptMaster', blob, msgId, totalChunks });
  }

  keyxInit(): Promise<{ readonly packet: Uint8Array }> {
    return this.call({ op: 'keyxInit' });
  }

  keyxAccept(
    initPacket: Uint8Array,
    options?: { readonly allowOverwrite?: boolean; readonly requireConfirm?: boolean },
  ): Promise<{
    readonly packet: Uint8Array;
    readonly peerCode: string;
    readonly sasCode?: string;
    readonly pendingConfirm?: boolean;
  }> {
    return this.call({
      op: 'keyxAccept',
      initPacket,
      ...(options?.allowOverwrite !== undefined ? { allowOverwrite: options.allowOverwrite } : {}),
      ...(options?.requireConfirm !== undefined ? { requireConfirm: options.requireConfirm } : {}),
    });
  }

  keyxComplete(
    replyPacket: Uint8Array,
    options?: { readonly allowOverwrite?: boolean; readonly requireConfirm?: boolean },
  ): Promise<{
    readonly peerCode: string;
    readonly sasCode?: string;
    readonly pendingConfirm?: boolean;
  }> {
    return this.call({
      op: 'keyxComplete',
      replyPacket,
      ...(options?.allowOverwrite !== undefined ? { allowOverwrite: options.allowOverwrite } : {}),
      ...(options?.requireConfirm !== undefined ? { requireConfirm: options.requireConfirm } : {}),
    });
  }

  keyxConfirm(options?: {
    readonly sasCode?: string;
    readonly allowOverwrite?: boolean;
  }): Promise<{ readonly confirmed: boolean; readonly sasCode: string }> {
    return this.call({
      op: 'keyxConfirm',
      ...(options?.sasCode !== undefined ? { sasCode: options.sasCode } : {}),
      ...(options?.allowOverwrite !== undefined ? { allowOverwrite: options.allowOverwrite } : {}),
    });
  }

  keyxWrap(
    dispatchedPeerCode: string,
    channelPin: string,
    masterPublicKeyHex: string,
    msgId: number,
  ): Promise<{ readonly packet: Uint8Array }> {
    return this.call({
      op: 'keyxWrap',
      dispatchedPeerCode,
      channelPin,
      masterPublicKeyHex,
      msgId,
    });
  }

  keyxUnwrapPin(
    wrapPacket: Uint8Array,
    channelPin: string,
    msgId: number,
    setAsActivePeerCode = true,
    masterPublicKeyHex?: string,
  ): Promise<{ readonly peerCode: string }> {
    return this.call({
      op: 'keyxUnwrapPin',
      wrapPacket,
      channelPin,
      msgId,
      setAsActivePeerCode,
      ...(masterPublicKeyHex !== undefined ? { masterPublicKeyHex } : {}),
    });
  }

  keyxUnwrapMaster(
    wrapPacket: Uint8Array,
    msgId: number,
    setAsActivePeerCode = false,
  ): Promise<{ readonly peerCode: string }> {
    return this.call({
      op: 'keyxUnwrapMaster',
      wrapPacket,
      msgId,
      setAsActivePeerCode,
    });
  }

  zeroize(): Promise<{ readonly zeroized: boolean }> {
    return this.call({ op: 'zeroize' });
  }

  status(): Promise<{
    readonly peerCodeLoaded: boolean;
    readonly masterUnlocked: boolean;
    readonly pendingKeyx: boolean;
  }> {
    return this.call({ op: 'status' });
  }

  dispose(): void {
    this.channel.dispose();
  }
}

export class DspWorkerClient {
  private readonly channel: WorkerRpcChannel<DspWorkerRequest, DspWorkerResponse>;

  constructor(workerOrOptions?: Worker | WorkerClientOptions) {
    const options: WorkerClientOptions | undefined =
      workerOrOptions && 'postMessage' in workerOrOptions
        ? { worker: workerOrOptions }
        : workerOrOptions;
    this.channel = new WorkerRpcChannel<DspWorkerRequest, DspWorkerResponse>({
      createWorker: () =>
        new Worker(new URL('../audio/dsp.worker.ts', import.meta.url), {
          type: 'module',
        }),
      ...(options ? { options } : {}),
      idPrefix: 'd',
      defaultError: 'DSP worker failed',
    });
  }

  private call<T>(
    req: DistributiveOmit<DspWorkerRequest, 'id'>,
    transfers: Transferable[] = [],
  ): Promise<T> {
    return this.channel.call<T>(req, transfers);
  }

  init(
    profileId: RadioProfileId,
    hardwareSampleRate?: number,
    universalRx = true,
  ): Promise<{
    readonly profileId: RadioProfileId;
    readonly sampleRate: number;
    readonly rxBlockSizeSamples: number;
    readonly universalRx?: boolean;
    readonly robustoAvailable?: boolean;
  }> {
    return this.call({
      op: 'init',
      profileId,
      universalRx,
      ...(hardwareSampleRate !== undefined ? { hardwareSampleRate } : {}),
    });
  }

  reconfigure(
    profileId: RadioProfileId,
    hardwareSampleRate?: number,
  ): Promise<{
    readonly profileId: RadioProfileId;
    readonly sampleRate: number;
    readonly rxBlockSizeSamples: number;
    readonly universalRx?: boolean;
    readonly robustoAvailable?: boolean;
  }> {
    return this.call({
      op: 'reconfigure',
      profileId,
      ...(hardwareSampleRate !== undefined ? { hardwareSampleRate } : {}),
    });
  }

  encodeChunk(
    chunkBytes: Uint8Array,
    options: { readonly tailSilenceMs?: number; readonly volume?: number } = {},
  ): Promise<EncodedChunkWaveform> {
    return this.call({
      op: 'encodeChunk',
      chunkBytes,
      ...(options.tailSilenceMs !== undefined ? { tailSilenceMs: options.tailSilenceMs } : {}),
      ...(options.volume !== undefined ? { volume: options.volume } : {}),
    });
  }

  decodeSamples(
    samples: Float32Array,
    computeSpectrum = false,
    transfer = false,
  ): Promise<{
    readonly frames: Uint8Array[];
    readonly decodedProfiles?: readonly RadioProfileId[];
    readonly rxStatus?: UniversalRxStatus;
    readonly spectrum?: SpectrumAnalysisResult;
  }> {
    const transfers =
      transfer && samples.buffer instanceof ArrayBuffer ? [samples.buffer] : [];
    return this.call(
      { op: 'decodeSamples', samples, computeSpectrum },
      transfers,
    );
  }

  flushRx(durationMs = 350): Promise<{
    readonly frames: Uint8Array[];
    readonly decodedProfiles?: readonly RadioProfileId[];
    readonly rxStatus?: UniversalRxStatus;
  }> {
    return this.call({ op: 'flushRx', durationMs });
  }

  resetRx(): Promise<{ readonly reset: boolean }> {
    return this.call({ op: 'resetRx' });
  }

  synthesizePilot(
    durationMs?: number,
    sampleRate?: number,
    guardMs?: number,
  ): Promise<{ readonly pcm: Float32Array; readonly sampleRate: number }> {
    return this.call({
      op: 'synthesizePilot',
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(sampleRate !== undefined ? { sampleRate } : {}),
      ...(guardMs !== undefined ? { guardMs } : {}),
    });
  }

  dispose(): void {
    this.channel.dispose();
  }
}
