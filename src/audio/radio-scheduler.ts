import { RadioProfileId } from '../protocol/constants.js';
import {
  estimateTransmissionDuration,
  resolveTxTimingConfig,
  type TransmissionScheduleEstimate,
  type TxTimingOptions,
} from './tx-time-estimator.js';

export class SchedulerAbortError extends Error {
  constructor(message = 'Radio transmission cancelled') {
    super(message);
    this.name = 'SchedulerAbortError';
  }
}

export class LbtChannelBusyError extends Error {
  readonly chunkIndex: number;
  readonly waitedMs: number;

  constructor(chunkIndex: number, waitedMs: number) {
    super(`Channel remained busy for ${waitedMs} ms before chunk #${chunkIndex}`);
    this.name = 'LbtChannelBusyError';
    this.chunkIndex = chunkIndex;
    this.waitedMs = waitedMs;
  }
}

export const VOX_REWAKE_GAP_THRESHOLD_SEC = 0.45;
export const SCHEDULED_LOOKAHEAD_SEC = 0.015;

export type TxSchedulerPhase =
  | 'idle'
  | 'lbt-wait'
  | 'pilot'
  | 'transmitting'
  | 'gap'
  | 'tot-cooldown'
  | 'completed'
  | 'cancelled';

export function isActiveTxPhase(phase: TxSchedulerPhase): boolean {
  return phase === 'pilot' || phase === 'transmitting' || phase === 'gap';
}

export interface TxSchedulerProgress {
  readonly phase: TxSchedulerPhase;
  readonly rxMuted: boolean;
  readonly queuePosition: number;
  readonly queueTotal: number;
  readonly chunkIndex: number;
  readonly totBreaksExecuted: number;
  readonly continuousTxMs: number;
  readonly estimate: TransmissionScheduleEstimate;
}

export interface TxTransmissionResult {
  readonly status: 'completed' | 'cancelled';
  readonly transmittedChunkIndices: readonly number[];
  readonly totBreaksExecuted: number;
  readonly lbtWaitMs: number;
  readonly lbtTimedOut: boolean;
  readonly lbtTimedOutCount: number;
  readonly estimate: TransmissionScheduleEstimate;
}

export interface RadioTxBackend {
  readonly sampleRate: number;
  encodeChunk(chunkBytes: Uint8Array): Promise<Float32Array> | Float32Array;
  synthesizePilot(durationMs: number, guardMs: number): Promise<Float32Array> | Float32Array;
  playPcm(pcm: Float32Array, signal: AbortSignal): Promise<void>;
  playPcmAt?(
    pcm: Float32Array,
    scheduledTimeSec: number | undefined,
    signal: AbortSignal,
    onScheduled?: (actualStartTimeSec: number, actualEndTimeSec: number) => void,
  ): Promise<number>;
  getAudioTimeSec?(): number | null;
  isScheduledClockActive?(): boolean;
  isChannelBusy?(): Promise<boolean> | boolean;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

export interface TransmitOptions extends TxTimingOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TxSchedulerProgress) => void;
  readonly lbtEnabled?: boolean;
  readonly lbtCheckIntervalMs?: number;
  readonly lbtMaxWaitMs?: number;
  readonly lbtQuietDwellMs?: number;
  readonly lbtRejectOnTimeout?: boolean;
  readonly shouldMuteRx?: (phase: TxSchedulerPhase) => boolean;
  readonly onLbtTimeout?: (info: {
    readonly queuePosition: number;
    readonly chunkIndex: number;
    readonly waitedMs: number;
  }) => void;
  readonly isChannelBusy?: () => Promise<boolean> | boolean;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(new SchedulerAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SchedulerAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new SchedulerAbortError();
  }
}

/**
 * Sequential half-duplex radio TX queue managing VOX/SAVE wake pilots, configurable
 * inter-chunk gaps (150-300 ms), <= 45 s anti-TOT cooldown pauses, cancellation, and
 * selective chunk retransmission (CTRL_NACK recovery).
 */
export class RadioScheduler {
  private readonly backend: RadioTxBackend;
  private profileId: RadioProfileId;
  private activeAbortController: AbortController | null = null;
  private isBusy = false;
  private currentTxPhase: TxSchedulerPhase = 'idle';
  private activeRxMuteFn: (phase: TxSchedulerPhase) => boolean = isActiveTxPhase;

  constructor(backend: RadioTxBackend, profileId: RadioProfileId) {
    this.backend = backend;
    this.profileId = profileId;
  }

  get activeProfileId(): RadioProfileId {
    return this.profileId;
  }

  get transmitting(): boolean {
    return this.isBusy;
  }

  get currentPhase(): TxSchedulerPhase {
    return this.currentTxPhase;
  }

  get shouldMuteRx(): boolean {
    return this.isBusy && this.activeRxMuteFn(this.currentTxPhase);
  }

  setProfile(profileId: RadioProfileId): void {
    if (this.isBusy) {
      throw new Error('Cannot change radio profile while transmission is in progress');
    }
    this.profileId = profileId;
  }

  cancel(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
  }

  /**
   * Transmits all frames sequentially in index order.
   */
  async transmitAll(
    allFrames: readonly Uint8Array[],
    options: TransmitOptions = {},
  ): Promise<TxTransmissionResult> {
    const allIndices = allFrames.map((_, idx) => idx);
    return this.transmitChunks(allFrames, allIndices, options);
  }

  /**
   * Selectively transmits a specific subset of chunk indices (e.g. CTRL_NACK missing chunks),
   * preserving anti-TOT cooldown rules and wake pilot discipline.
   */
  async transmitChunks(
    allFrames: readonly Uint8Array[],
    indices: readonly number[],
    options: TransmitOptions = {},
  ): Promise<TxTransmissionResult> {
    if (this.isBusy) {
      throw new Error('RadioScheduler already has an active transmission');
    }
    if (allFrames.length === 0) {
      throw new RangeError('allFrames cannot be empty');
    }

    const uniqueSortedIndices = Array.from(new Set(indices)).sort((a, b) => a - b);
    if (uniqueSortedIndices.length === 0) {
      throw new RangeError('indices must contain at least one chunk index');
    }
    for (const idx of uniqueSortedIndices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= allFrames.length) {
        throw new RangeError(`Chunk index ${idx} out of bounds 0..${allFrames.length - 1}`);
      }
    }

    const selectedFrames = uniqueSortedIndices.map((idx) => allFrames[idx]!);
    const selectedLengths = selectedFrames.map((f) => f.length);
    const estimate = estimateTransmissionDuration(selectedLengths, this.profileId, options);
    const timingCfg = resolveTxTimingConfig(options);

    const internalController = new AbortController();
    this.activeAbortController = internalController;
    this.isBusy = true;
    this.activeRxMuteFn = options.shouldMuteRx ?? isActiveTxPhase;

    const externalSignal = options.signal;
    const onExternalAbort = () => internalController.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        internalController.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const sleepFn = this.backend.sleep ?? defaultSleep;
    const transmittedChunkIndices: number[] = [];
    let totBreaksExecuted = 0;
    let lbtWaitMs = 0;
    let lbtTimedOutCount = 0;

    const emitProgress = (
      phase: TxSchedulerPhase,
      queuePosition: number,
      chunkIndex: number,
      continuousTxMs: number,
    ) => {
      this.currentTxPhase = phase;
      const rxMuted = this.activeRxMuteFn(phase);
      options.onProgress?.({
        phase,
        rxMuted,
        queuePosition,
        queueTotal: selectedFrames.length,
        chunkIndex,
        totBreaksExecuted,
        continuousTxMs,
        estimate,
      });
    };

    const waitForClearChannel = async (q: number, actualChunkIndex: number): Promise<void> => {
      const busyProbe = options.isChannelBusy ?? this.backend.isChannelBusy;
      if ((options.lbtEnabled ?? true) === false || !busyProbe) {
        return;
      }
      const checkIntervalMs = Math.max(20, options.lbtCheckIntervalMs ?? 150);
      const maxWaitMs = Math.max(0, options.lbtMaxWaitMs ?? 4_000);
      const quietDwellMs = Math.max(0, options.lbtQuietDwellMs ?? 250);

      if (!(await busyProbe())) {
        return;
      }

      const startMs = Date.now();
      let consecutiveQuietMs = 0;
      let channelCleared = false;
      while (Date.now() - startMs < maxWaitMs) {
        throwIfAborted(internalController.signal);
        emitProgress('lbt-wait', q, actualChunkIndex, 0);
        await sleepFn(checkIntervalMs, internalController.signal);
        throwIfAborted(internalController.signal);
        if (!(await busyProbe())) {
          consecutiveQuietMs += checkIntervalMs;
          if (consecutiveQuietMs >= quietDwellMs) {
            channelCleared = true;
            break;
          }
        } else {
          consecutiveQuietMs = 0;
        }
      }
      const waitedMs = Date.now() - startMs;
      lbtWaitMs += waitedMs;
      if (!channelCleared) {
        lbtTimedOutCount++;
        options.onLbtTimeout?.({
          queuePosition: q,
          chunkIndex: actualChunkIndex,
          waitedMs,
        });
        if (options.lbtRejectOnTimeout) {
          throw new LbtChannelBusyError(actualChunkIndex, waitedMs);
        }
      }
    };

    let currentChunkIndex = uniqueSortedIndices[0]!;
    let scheduledCursorSec: number | undefined;

    const schedulePilotAndChunk = async (
      pilotPcm: Float32Array,
      chunkPcm: Float32Array,
      baseSec: number | undefined,
      q: number,
      actualChunkIndex: number,
      activeTxSegmentMs: number,
    ): Promise<number> => {
      if (!this.backend.playPcmAt) {
        throw new Error('playPcmAt is required for scheduled pilot/chunk playback');
      }
      let resolvePilotScheduled!: (endSec: number) => void;
      const pilotScheduled = new Promise<number>((resolve) => {
        resolvePilotScheduled = resolve;
      });
      let settledPilotScheduled = false;
      const pilotPromise = this.backend.playPcmAt(
        pilotPcm,
        baseSec,
        internalController.signal,
        (_start, end) => {
          settledPilotScheduled = true;
          resolvePilotScheduled(end);
        },
      );
      pilotPromise.catch(() => {});

      const pilotActualEndSec = await Promise.race([
        pilotScheduled,
        pilotPromise.then((end) => {
          if (!settledPilotScheduled) {
            resolvePilotScheduled(end);
          }
          return end;
        }),
      ]);
      throwIfAborted(internalController.signal);

      const chunkPromise = this.backend.playPcmAt(
        chunkPcm,
        pilotActualEndSec,
        internalController.signal,
        (_start, end) => {
          scheduledCursorSec = end;
        },
      );
      // Attach rejection handler before awaiting pilotPromise to prevent UnhandledPromiseRejection on abort
      chunkPromise.catch(() => {});

      try {
        await pilotPromise;
        throwIfAborted(internalController.signal);
        emitProgress('transmitting', q, actualChunkIndex, activeTxSegmentMs);
        return await chunkPromise;
      } catch (err) {
        await Promise.allSettled([pilotPromise, chunkPromise]);
        throw err;
      }
    };

    try {
      for (let q = 0; q < estimate.steps.length; q++) {
        throwIfAborted(internalController.signal);
        const step = estimate.steps[q]!;
        const actualChunkIndex = uniqueSortedIndices[q]!;
        currentChunkIndex = actualChunkIndex;
        const frameBytes = selectedFrames[q]!;

        if (q === 0) {
          await waitForClearChannel(q, actualChunkIndex);
          throwIfAborted(internalController.signal);
        }

        const useScheduledClock = Boolean(
          this.backend.playPcmAt &&
            (!this.backend.isScheduledClockActive || this.backend.isScheduledClockActive()),
        );

        let prevChunkEndSec: number | undefined;
        if (step.insertTotCooldownBefore) {
          totBreaksExecuted++;
          scheduledCursorSec = undefined;
          emitProgress('tot-cooldown', q, actualChunkIndex, 0);
          await sleepFn(timingCfg.totCooldownMs, internalController.signal);
          throwIfAborted(internalController.signal);
          await waitForClearChannel(q, actualChunkIndex);
          throwIfAborted(internalController.signal);
        } else if (step.gapBeforeMs > 0) {
          if (useScheduledClock && scheduledCursorSec !== undefined) {
            emitProgress('gap', q, actualChunkIndex, step.activeTxSegmentMs);
            prevChunkEndSec = scheduledCursorSec;
            scheduledCursorSec += step.gapBeforeMs / 1000;
          } else {
            emitProgress('gap', q, actualChunkIndex, step.activeTxSegmentMs);
            await sleepFn(step.gapBeforeMs, internalController.signal);
            throwIfAborted(internalController.signal);
          }
        }

        if (useScheduledClock && this.backend.playPcmAt) {
          if (step.emitPilotBefore) {
            emitProgress(
              'pilot',
              q,
              actualChunkIndex,
              timingCfg.pilotDurationMs + timingCfg.pilotGuardMs,
            );
            const [pilotPcm, chunkPcm] = await Promise.all([
              this.backend.synthesizePilot(timingCfg.pilotDurationMs, timingCfg.pilotGuardMs),
              this.backend.encodeChunk(frameBytes),
            ]);
            throwIfAborted(internalController.signal);

            const baseSec =
              scheduledCursorSec ??
              (() => {
                const t = this.backend.getAudioTimeSec?.();
                return t !== null && t !== undefined ? t + 0.02 : undefined;
              })();

            scheduledCursorSec = await schedulePilotAndChunk(
              pilotPcm,
              chunkPcm,
              baseSec,
              q,
              actualChunkIndex,
              step.activeTxSegmentMs,
            );
            throwIfAborted(internalController.signal);
          } else {
            const chunkPcm = await this.backend.encodeChunk(frameBytes);
            throwIfAborted(internalController.signal);
            const postEncodeNowSec = this.backend.getAudioTimeSec?.();

            let needVoxRewakePilot = false;
            if (
              scheduledCursorSec !== undefined &&
              postEncodeNowSec !== null &&
              postEncodeNowSec !== undefined
            ) {
              const earliestSafeSec = postEncodeNowSec + SCHEDULED_LOOKAHEAD_SEC;
              if (scheduledCursorSec < earliestSafeSec) {
                scheduledCursorSec = earliestSafeSec;
                if (
                  prevChunkEndSec !== undefined &&
                  step.gapBeforeMs > 0 &&
                  scheduledCursorSec - prevChunkEndSec > VOX_REWAKE_GAP_THRESHOLD_SEC &&
                  timingCfg.pilotDurationMs > 0
                ) {
                  needVoxRewakePilot = true;
                }
              }
            }

            if (needVoxRewakePilot) {
              emitProgress(
                'pilot',
                q,
                actualChunkIndex,
                timingCfg.pilotDurationMs + timingCfg.pilotGuardMs,
              );
              const pilotPcm = await this.backend.synthesizePilot(
                timingCfg.pilotDurationMs,
                timingCfg.pilotGuardMs,
              );
              throwIfAborted(internalController.signal);
              const rewakeNow = this.backend.getAudioTimeSec?.();
              const rewakeBaseSec =
                rewakeNow !== null && rewakeNow !== undefined
                  ? Math.max(scheduledCursorSec ?? 0, rewakeNow + SCHEDULED_LOOKAHEAD_SEC)
                  : scheduledCursorSec;
              scheduledCursorSec = await schedulePilotAndChunk(
                pilotPcm,
                chunkPcm,
                rewakeBaseSec,
                q,
                actualChunkIndex,
                step.activeTxSegmentMs,
              );
              throwIfAborted(internalController.signal);
            } else {
              let gapTimer: ReturnType<typeof setTimeout> | undefined;
              let emittedTransmitting = false;
              const triggerTransmitting = () => {
                if (emittedTransmitting || internalController.signal.aborted) return;
                emittedTransmitting = true;
                emitProgress('transmitting', q, actualChunkIndex, step.activeTxSegmentMs);
              };

              try {
                scheduledCursorSec = await this.backend.playPcmAt(
                  chunkPcm,
                  scheduledCursorSec,
                  internalController.signal,
                  (actualStartSec) => {
                    const liveNowSec = this.backend.getAudioTimeSec?.();
                    if (
                      step.gapBeforeMs > 0 &&
                      liveNowSec !== null &&
                      liveNowSec !== undefined &&
                      actualStartSec > liveNowSec + SCHEDULED_LOOKAHEAD_SEC
                    ) {
                      const delayMs = Math.max(
                        0,
                        Math.round((actualStartSec - liveNowSec) * 1000),
                      );
                      gapTimer = setTimeout(triggerTransmitting, delayMs);
                    } else {
                      triggerTransmitting();
                    }
                  },
                );
                if (!emittedTransmitting) {
                  triggerTransmitting();
                }
              } finally {
                if (gapTimer !== undefined) {
                  clearTimeout(gapTimer);
                }
              }
              throwIfAborted(internalController.signal);
            }
          }
        } else {
          if (step.emitPilotBefore) {
            emitProgress(
              'pilot',
              q,
              actualChunkIndex,
              timingCfg.pilotDurationMs + timingCfg.pilotGuardMs,
            );
            const pilotPcm = await this.backend.synthesizePilot(
              timingCfg.pilotDurationMs,
              timingCfg.pilotGuardMs,
            );
            throwIfAborted(internalController.signal);
            await this.backend.playPcm(pilotPcm, internalController.signal);
            throwIfAborted(internalController.signal);
          }

          emitProgress('transmitting', q, actualChunkIndex, step.activeTxSegmentMs);
          const chunkPcm = await this.backend.encodeChunk(frameBytes);
          throwIfAborted(internalController.signal);
          await this.backend.playPcm(chunkPcm, internalController.signal);
          throwIfAborted(internalController.signal);
        }

        transmittedChunkIndices.push(actualChunkIndex);
      }

      emitProgress(
        'completed',
        selectedFrames.length,
        uniqueSortedIndices[uniqueSortedIndices.length - 1]!,
        0,
      );
      return {
        status: 'completed',
        transmittedChunkIndices,
        totBreaksExecuted,
        lbtWaitMs,
        lbtTimedOut: lbtTimedOutCount > 0,
        lbtTimedOutCount,
        estimate,
      };
    } catch (err) {
      if (err instanceof SchedulerAbortError || internalController.signal.aborted) {
        emitProgress('cancelled', transmittedChunkIndices.length, currentChunkIndex, 0);
        return {
          status: 'cancelled',
          transmittedChunkIndices,
          totBreaksExecuted,
          lbtWaitMs,
          lbtTimedOut: lbtTimedOutCount > 0,
          lbtTimedOutCount,
          estimate,
        };
      }
      throw err;
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.activeAbortController = null;
      this.isBusy = false;
      this.currentTxPhase = 'idle';
      this.activeRxMuteFn = isActiveTxPhase;
    }
  }
}
