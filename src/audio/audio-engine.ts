import modemRxWorkletUrl from './modem-rx.worklet.ts?worker&url';
import {
  ModemRxAccumulator,
  amplitudeToDbfs,
  type ModemRxBlockMessage,
  type ModemRxRecycleMessage,
  type ModemRxStopMessage,
} from './modem-rx.worklet.js';
import { SchedulerAbortError } from './radio-scheduler.js';
import { acquireMicStream, describeMicError } from './mic-access.js';

export const CONTEXT_RESUME_TIMEOUT_MS = 1_500;
export const CONTEXT_CLOSE_TIMEOUT_MS = 1_000;
export const PLAYBACK_LOOKAHEAD_SEC = 0.015;
export const PLAYBACK_TIMEOUT_MARGIN_MS = 2_000;

async function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export const AudioGainProfile = {
  ACOUSTIC: 'ACOUSTIC',
  K1_ATTENUATED: 'K1_ATTENUATED',
  DIRECT_CABLE: 'DIRECT_CABLE',
} as const;

export type AudioGainProfile = (typeof AudioGainProfile)[keyof typeof AudioGainProfile];

export const AUDIO_GAIN_VALUES: Readonly<Record<AudioGainProfile, number>> = {
  [AudioGainProfile.ACOUSTIC]: 0.85,
  [AudioGainProfile.K1_ATTENUATED]: 0.22, // -13.1 dB to avoid saturating Baofeng K1 mic preamp
  [AudioGainProfile.DIRECT_CABLE]: 0.04, // -28 dB direct unattenuated line-to-mic cable (~15 mVrms)
};

export const ANALYSER_FFT_SIZE = 2048;
export const PRE_EMPHASIS_FREQ_HZ = 1_600;
export const PRE_EMPHASIS_GAIN_DB = -3.5;
export const BAND_LOW_HZ = 300;
export const BAND_HIGH_HZ = 3_000;

export interface SpectrumBandSnapshot {
  readonly sampleRate: number;
  readonly fftSize: number;
  readonly binHz: number;
  readonly startBin: number;
  readonly endBin: number;
  readonly binsDb: Float32Array;
  readonly peakDb: number;
  readonly peakFrequencyHz: number;
}

export interface AudioEngineCallbacks {
  readonly onRxPcmBlock?: (samples: Float32Array, rmsDbfs: number, peakDbfs: number) => void;
  readonly onRxLevel?: (rmsDbfs: number, peakDbfs: number) => void;
  readonly onAudioStateChange?: (state: string) => void;
  readonly onRxDisconnected?: (reason: string) => void;
  readonly onError?: (error: Error) => void;
}

export interface TxConditioningOptions {
  readonly gainProfile: AudioGainProfile;
  readonly preEmphasisCompensation: boolean;
}

/**
 * Applies the exact same TX pre-emphasis highshelf (-3.5 dB @ 1.6 kHz) and output gain
 * profile scaling as live RadioAudioEngine playback (used for WAV export parity).
 */
export function applyTxConditioning(
  pcm: Float32Array,
  sampleRate: number,
  options: TxConditioningOptions,
): Float32Array {
  if (pcm.length === 0) {
    return new Float32Array(0);
  }
  const gain = AUDIO_GAIN_VALUES[options.gainProfile];
  const out = new Float32Array(pcm.length);

  if (!options.preEmphasisCompensation) {
    for (let i = 0; i < pcm.length; i++) {
      const scaled = pcm[i]! * gain;
      out[i] = scaled < -1 ? -1 : scaled > 1 ? 1 : scaled;
    }
    return out;
  }

  // W3C Web Audio highshelf biquad (slope S = 1) matching BiquadFilterNode('highshelf')
  const freq = Math.min(PRE_EMPHASIS_FREQ_HZ, sampleRate * 0.45);
  const w0 = (2 * Math.PI * freq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const A = 10 ** (PRE_EMPHASIS_GAIN_DB / 40);
  const sqrtA = Math.sqrt(A);
  const alpha = (sinW0 / 2) * Math.SQRT2;
  const twoSqrtAAlpha = 2 * sqrtA * alpha;

  const b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
  const b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
  const b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
  const a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
  const a1 = 2 * (A - 1 - (A + 1) * cosW0);
  const a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < pcm.length; i++) {
    const x0 = pcm[i]!;
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    const scaled = y0 * gain;
    out[i] = scaled < -1 ? -1 : scaled > 1 ? 1 : scaled;
  }
  return out;
}

export interface AudioEngineOptions {
  readonly gainProfile?: AudioGainProfile;
  readonly preEmphasisCompensation?: boolean;
  readonly preferredSampleRate?: number;
  readonly workletUrl?: string;
  readonly callbacks?: AudioEngineCallbacks;
}

interface NavigatorWithSafariAudioSession extends Navigator {
  audioSession?: {
    type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
  };
}

export function buildRadioMicConstraints(preferredSampleRate = 48_000): MediaStreamConstraints {
  return {
    audio: {
      echoCancellation: { ideal: false },
      noiseSuppression: { ideal: false },
      autoGainControl: { ideal: false },
      channelCount: { ideal: 1 },
      sampleRate: { ideal: preferredSampleRate },
    },
    video: false,
  };
}

export function extractBandSpectrumBins(
  frequencyDataDb: Float32Array,
  sampleRate: number,
  fftSize: number = ANALYSER_FFT_SIZE,
  lowHz: number = BAND_LOW_HZ,
  highHz: number = BAND_HIGH_HZ,
): SpectrumBandSnapshot {
  const binHz = sampleRate / fftSize;
  const maxBin = Math.max(0, frequencyDataDb.length - 1);
  const startBin = Math.max(0, Math.floor(lowHz / binHz));
  const endBin = Math.min(maxBin, Math.ceil(highHz / binHz));
  const slice = frequencyDataDb.slice(startBin, endBin + 1);

  let peakDb = -160;
  let peakBin = startBin;
  for (let i = 0; i < slice.length; i++) {
    const db = slice[i]!;
    if (db > peakDb) {
      peakDb = db;
      peakBin = startBin + i;
    }
  }

  return {
    sampleRate,
    fftSize,
    binHz,
    startBin,
    endBin,
    binsDb: slice,
    peakDb,
    peakFrequencyHz: peakBin * binHz,
  };
}

/**
 * Web Audio API controller for Baofeng RF half-duplex TX/RX:
 * - Reads actual hardware AudioContext.sampleRate for exact ggwave sync
 * - Disables browser voice DSP (AEC/NS/AGC) on getUserMedia
 * - Applies TX gain profiles (ACOUSTIC, K1_ATTENUATED, DIRECT_CABLE) + optional -3.5 dB @ 1.6 kHz highshelf
 * - Hosts AnalyserNode (fftSize 2048) for 300-3,000 Hz tactical spectrum/VU metering
 * - Loads modem-rx.worklet.ts via Vite ?worker&url with zero-copy buffer recycling
 * - Handles Safari iOS audioSession='play-and-record', Screen Wake Lock, and interrupted/visibility recovery
 */
export class RadioAudioEngine {
  private readonly callbacks: AudioEngineCallbacks;
  private readonly preferredSampleRate: number;
  private readonly workletUrl: string;

  private gainProfile: AudioGainProfile;
  private preEmphasisCompensation: boolean;

  private audioCtx: AudioContext | null = null;
  private txGainNode: GainNode | null = null;
  private txFilterNode: BiquadFilterNode | null = null;
  private txAnalyserNode: AnalyserNode | null = null;

  private rxStream: MediaStream | null = null;
  private rxSourceNode: MediaStreamAudioSourceNode | null = null;
  private rxAnalyserNode: AnalyserNode | null = null;
  private rxWorkletNode: AudioWorkletNode | null = null;
  private rxScriptProcessorNode: ScriptProcessorNode | null = null;
  private rxScriptAccumulator: ModemRxAccumulator | null = null;
  private rxSilentSinkNode: GainNode | null = null;
  private readonly loadedWorkletContexts = new WeakSet<AudioContext>();
  private resumeInFlight: Promise<void> | null = null;
  private audioCtxHasMicRoute = false;
  private rxStoppingExplicitly = false;
  private readonly rxTrackCleanupFns: Array<() => void> = [];

  private wakeLockSentinel: WakeLockSentinel | null = null;
  private visibilityListenerAttached = false;
  private disposed = false;
  private readonly activePlaybackAborters = new Set<() => void>();

  private readonly fftScratch = new Float32Array(ANALYSER_FFT_SIZE / 2);
  private readonly timeDomainScratch = new Float32Array(ANALYSER_FFT_SIZE);

  constructor(options: AudioEngineOptions = {}) {
    this.gainProfile = options.gainProfile ?? AudioGainProfile.ACOUSTIC;
    this.preEmphasisCompensation = options.preEmphasisCompensation ?? false;
    this.preferredSampleRate = options.preferredSampleRate ?? 48_000;
    this.workletUrl = options.workletUrl ?? modemRxWorkletUrl;
    this.callbacks = options.callbacks ?? {};
  }

  get sampleRate(): number {
    return this.audioCtx?.sampleRate ?? this.preferredSampleRate;
  }

  get currentGainProfile(): AudioGainProfile {
    return this.gainProfile;
  }

  get isPreEmphasisEnabled(): boolean {
    return this.preEmphasisCompensation;
  }

  get isRxActive(): boolean {
    return (
      (this.rxWorkletNode !== null || this.rxScriptProcessorNode !== null) &&
      this.rxStream !== null
    );
  }

  get usingScriptProcessorFallback(): boolean {
    return this.rxScriptProcessorNode !== null;
  }

  get contextState(): string {
    return this.audioCtx ? (this.audioCtx.state as string) : 'uninitialized';
  }

  getAudioTimeSec(): number | null {
    return this.audioCtx ? this.audioCtx.currentTime : null;
  }

  private configureSafariAudioSession(): void {
    if (typeof navigator === 'undefined') return;
    const nav = navigator as NavigatorWithSafariAudioSession;
    if (nav.audioSession && 'type' in nav.audioSession) {
      try {
        nav.audioSession.type = 'play-and-record';
      } catch {
        // Ignore on platforms restricting audioSession mutation
      }
    }
  }

  async requestWakeLock(): Promise<boolean> {
    if (typeof navigator === 'undefined') return false;
    if (!('wakeLock' in navigator) || !navigator.wakeLock) return false;
    try {
      if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
        return true;
      }
      this.wakeLockSentinel = await navigator.wakeLock.request('screen');
      return true;
    } catch {
      return false;
    }
  }

  async releaseWakeLock(): Promise<void> {
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      try {
        await this.wakeLockSentinel.release();
      } catch {
        // Ignore release errors when document is already hidden
      }
    }
    this.wakeLockSentinel = null;
  }

  private readonly onAudioStateChange = (): void => {
    if (!this.audioCtx || this.disposed) return;
    const state = this.audioCtx.state as string;
    this.callbacks.onAudioStateChange?.(state);
    // Never auto-resume on 'interrupted' (iOS call/Siri/lock triggers WebKit play-and-record wedge outside gesture).
    if (
      state === 'suspended' &&
      (typeof document === 'undefined' || document.visibilityState === 'visible')
    ) {
      void this.resumeContext();
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || typeof document === 'undefined') return;
    if (document.visibilityState === 'visible') {
      void this.resumeContext();
      if (this.isRxActive) {
        void this.requestWakeLock();
      }
    }
  };

  private async teardownAudioContext(): Promise<void> {
    if (this.txFilterNode) {
      this.txFilterNode.disconnect();
      this.txFilterNode = null;
    }
    if (this.txGainNode) {
      this.txGainNode.disconnect();
      this.txGainNode = null;
    }
    if (this.txAnalyserNode) {
      this.txAnalyserNode.disconnect();
      this.txAnalyserNode = null;
    }
    const ctx = this.audioCtx;
    this.audioCtx = null;
    this.resumeInFlight = null;
    this.audioCtxHasMicRoute = false;
    if (ctx) {
      ctx.removeEventListener('statechange', this.onAudioStateChange);
      if ((ctx.state as string) !== 'closed') {
        try {
          await withBoundedTimeout(ctx.close(), CONTEXT_CLOSE_TIMEOUT_MS);
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  async ensureContext(): Promise<AudioContext> {
    if (this.disposed) {
      throw new Error('RadioAudioEngine has been disposed');
    }
    this.configureSafariAudioSession();

    if (this.audioCtx && (this.audioCtx.state as string) === 'closed') {
      await this.teardownAudioContext();
    }

    if (!this.audioCtx) {
      const Ctx =
        globalThis.AudioContext ??
        (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) {
        throw new Error('Web Audio API AudioContext is not available in this environment');
      }

      try {
        this.audioCtx = new Ctx({
          sampleRate: this.preferredSampleRate,
          latencyHint: 'interactive',
        });
      } catch {
        this.audioCtx = new Ctx({
          latencyHint: 'interactive',
        });
      }
      this.audioCtxHasMicRoute = false;
      this.audioCtx.addEventListener('statechange', this.onAudioStateChange);

      if (typeof document !== 'undefined' && !this.visibilityListenerAttached) {
        document.addEventListener('visibilitychange', this.onVisibilityChange);
        this.visibilityListenerAttached = true;
      }

      this.txFilterNode = this.audioCtx.createBiquadFilter();
      this.txFilterNode.type = 'highshelf';
      this.txFilterNode.frequency.value = PRE_EMPHASIS_FREQ_HZ;
      this.txFilterNode.gain.value = this.preEmphasisCompensation ? PRE_EMPHASIS_GAIN_DB : 0;

      this.txGainNode = this.audioCtx.createGain();
      this.txGainNode.gain.value = AUDIO_GAIN_VALUES[this.gainProfile];

      this.txAnalyserNode = this.audioCtx.createAnalyser();
      this.txAnalyserNode.fftSize = ANALYSER_FFT_SIZE;
      this.txAnalyserNode.smoothingTimeConstant = 0.25;

      this.txFilterNode.connect(this.txGainNode);
      this.txGainNode.connect(this.txAnalyserNode);
      this.txAnalyserNode.connect(this.audioCtx.destination);
    }

    await this.resumeContext();
    if (!this.audioCtx || (this.audioCtx.state as string) !== 'running') {
      const state = this.audioCtx ? (this.audioCtx.state as string) : 'uninitialized';
      throw new Error(
        `AudioContext is ${state}; tap Listen or Play to unlock audio before continuing`,
      );
    }
    return this.audioCtx;
  }

  async resumeContext(): Promise<void> {
    if (!this.audioCtx || this.disposed) return;
    if (this.resumeInFlight) {
      return this.resumeInFlight;
    }
    const ctx = this.audioCtx;
    const state = ctx.state as string;
    if (state === 'suspended' || state === 'interrupted') {
      const task = (async () => {
        try {
          await withBoundedTimeout(ctx.resume(), CONTEXT_RESUME_TIMEOUT_MS);
        } catch {
          // Requires user gesture if browser blocked autoplay
        }
      })();
      this.resumeInFlight = task;
      try {
        await task;
      } finally {
        if (this.resumeInFlight === task) {
          this.resumeInFlight = null;
        }
      }
    }
  }

  setGainProfile(profile: AudioGainProfile): void {
    this.gainProfile = profile;
    if (this.txGainNode && this.audioCtx) {
      this.txGainNode.gain.setValueAtTime(AUDIO_GAIN_VALUES[profile], this.audioCtx.currentTime);
    }
  }

  setPreEmphasisCompensation(enabled: boolean): void {
    this.preEmphasisCompensation = enabled;
    if (this.txFilterNode && this.audioCtx) {
      this.txFilterNode.gain.setValueAtTime(
        enabled ? PRE_EMPHASIS_GAIN_DB : 0,
        this.audioCtx.currentTime,
      );
    }
  }

  /**
   * Schedules a Float32Array PCM buffer at an exact AudioContext clock time
   * (`AudioBufferSourceNode.start(scheduledTimeSec)`), returning the actual end time in seconds.
   */
  async playPcmAt(
    pcm: Float32Array,
    scheduledTimeSec: number | undefined,
    signal: AbortSignal,
    onScheduled?: (actualStartTimeSec: number, actualEndTimeSec: number) => void,
  ): Promise<number> {
    if (signal.aborted) {
      throw new SchedulerAbortError();
    }
    if (pcm.length === 0) {
      return this.audioCtx?.currentTime ?? 0;
    }

    const ctx = await this.ensureContext();
    if (signal.aborted) {
      throw new SchedulerAbortError();
    }
    if ((ctx.state as string) !== 'running') {
      await this.resumeContext();
    }
    if ((ctx.state as string) !== 'running') {
      throw new Error(`AudioContext is ${ctx.state}; cannot schedule PCM playback`);
    }
    if (!this.txFilterNode) {
      throw new Error('TX audio graph not initialized');
    }

    const audioBuffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    const channelData = audioBuffer.getChannelData(0);
    channelData.set(pcm);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.txFilterNode);

    const durationSec = pcm.length / ctx.sampleRate;
    const durationMs = durationSec * 1000;
    const minStartSec = ctx.currentTime + PLAYBACK_LOOKAHEAD_SEC;
    const actualStartSec =
      scheduledTimeSec !== undefined && Number.isFinite(scheduledTimeSec)
        ? Math.max(minStartSec, scheduledTimeSec)
        : minStartSec;
    const actualEndSec = actualStartSec + durationSec;
    onScheduled?.(actualStartSec, actualEndSec);

    const leadInMs = Math.max(0, (actualStartSec - ctx.currentTime) * 1000);
    const timeoutMs = Math.ceil(leadInMs + durationMs + PLAYBACK_TIMEOUT_MARGIN_MS);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        this.activePlaybackAborters.delete(onAbort);
        signal.removeEventListener('abort', onAbort);
        source.onended = null;
        try {
          source.disconnect();
        } catch {
          // Ignore already disconnected node
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        try {
          source.stop();
        } catch {
          // Ignore if source already stopped
        }
        cleanup();
        reject(new SchedulerAbortError());
      };

      source.onended = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      fallbackTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          source.stop();
        } catch {
          // Ignore if source already stopped
        }
        cleanup();
        if ((ctx.state as string) === 'running' && ctx.currentTime >= actualEndSec - 0.05) {
          resolve();
        } else {
          reject(
            new Error(
              `Audio playback timed out after ${timeoutMs} ms (AudioContext state: ${ctx.state})`,
            ),
          );
        }
      }, timeoutMs);

      this.activePlaybackAborters.add(onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        source.start(actualStartSec);
      } catch (startErr) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(startErr instanceof Error ? startErr : new Error(String(startErr)));
        }
      }
    });

    return actualEndSec;
  }

  /**
   * Plays a Float32Array PCM buffer at hardware AudioContext.sampleRate through the TX gain
   * and optional pre-emphasis compensator chain, supporting instant AbortSignal cancellation.
   */
  async playPcm(pcm: Float32Array, signal: AbortSignal): Promise<void> {
    await this.playPcmAt(pcm, undefined, signal);
  }

  /**
   * Starts continuous microphone / K1 RX capture, acquiring getUserMedia BEFORE creating/resuming
   * AudioContext for Safari iOS compatibility, with ScriptProcessorNode fallback when AudioWorklet
   * is unavailable and track.onended cable-disconnect detection.
   */
  async startRx(): Promise<void> {
    if (this.isRxActive) return;
    if (typeof navigator === 'undefined') {
      throw new Error('Microphone is not available in this environment.');
    }

    this.configureSafariAudioSession();
    this.rxStoppingExplicitly = false;

    try {
      // Safari iOS requires getUserMedia BEFORE AudioContext creation/resume for clean play-and-record routing.
      // acquireMicStream retries plain audio on OverconstrainedError; failures map to actionable messages.
      this.rxStream = await acquireMicStream(
        navigator.mediaDevices,
        buildRadioMicConstraints(this.preferredSampleRate),
      ).catch((err: unknown) => {
        throw new Error(describeMicError(err));
      });

      for (const track of this.rxStream.getTracks()) {
        const onEnded = () => {
          if (this.rxStoppingExplicitly || this.disposed) return;
          void this.stopRx().finally(() => {
            const msg = 'Microphone / K1 cable disconnected';
            this.callbacks.onRxDisconnected?.(msg);
            this.callbacks.onError?.(new Error(msg));
          });
        };
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', onEnded, { once: true });
          this.rxTrackCleanupFns.push(() => track.removeEventListener('ended', onEnded));
        } else {
          const prev = track.onended;
          track.onended = onEnded;
          this.rxTrackCleanupFns.push(() => {
            track.onended = prev ?? null;
          });
        }
      }

      // If a playback-only AudioContext was created pre-mic, rebuild it post-getUserMedia for Safari iOS routing
      if (this.audioCtx && !this.audioCtxHasMicRoute) {
        await this.teardownAudioContext();
      }

      const ctx = await this.ensureContext();
      this.audioCtxHasMicRoute = true;
      await this.requestWakeLock();

      this.rxSourceNode = ctx.createMediaStreamSource(this.rxStream);
      this.rxAnalyserNode = ctx.createAnalyser();
      this.rxAnalyserNode.fftSize = ANALYSER_FFT_SIZE;
      this.rxAnalyserNode.smoothingTimeConstant = 0.25;

      // Connect to a silent zero-gain sink so WebKit/Chromium keeps pulling the RX audio graph
      this.rxSilentSinkNode = ctx.createGain();
      this.rxSilentSinkNode.gain.value = 0;

      const canTryWorklet =
        typeof AudioWorkletNode === 'function' &&
        Boolean(ctx.audioWorklet) &&
        typeof ctx.audioWorklet.addModule === 'function';

      let workletAttached = false;
      if (canTryWorklet) {
        try {
          if (!this.loadedWorkletContexts.has(ctx)) {
            await ctx.audioWorklet.addModule(this.workletUrl);
            this.loadedWorkletContexts.add(ctx);
          }
          this.rxWorkletNode = new AudioWorkletNode(ctx, 'modem-rx-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
          });
          this.rxWorkletNode.onprocessorerror = (ev: Event) => {
            const detail =
              typeof ErrorEvent !== 'undefined' && ev instanceof ErrorEvent && ev.message
                ? `: ${ev.message}`
                : '';
            this.callbacks.onError?.(
              new Error(`AudioWorklet modem-rx-processor error${detail}`),
            );
          };
          this.rxWorkletNode.port.onmessage = (event: MessageEvent<ModemRxBlockMessage>) => {
            const msg = event.data;
            if (!msg || msg.type !== 'pcm-block') return;
            this.callbacks.onRxLevel?.(msg.rmsDbfs, msg.peakDbfs);
            if (this.callbacks.onRxPcmBlock) {
              this.callbacks.onRxPcmBlock(msg.samples, msg.rmsDbfs, msg.peakDbfs);
            } else {
              this.recycleRxBuffer(msg.samples.buffer);
            }
          };
          this.rxSourceNode.connect(this.rxAnalyserNode);
          this.rxAnalyserNode.connect(this.rxWorkletNode);
          this.rxWorkletNode.connect(this.rxSilentSinkNode);
          this.rxSilentSinkNode.connect(ctx.destination);
          workletAttached = true;
        } catch {
          if (this.rxWorkletNode) {
            this.rxWorkletNode.port.onmessage = null;
            this.rxWorkletNode.onprocessorerror = null;
            this.rxWorkletNode.disconnect();
            this.rxWorkletNode = null;
          }
        }
      }

      if (!workletAttached) {
        const legacyCtx = ctx as AudioContext & {
          createScriptProcessor?: (
            bufferSize: number,
            numberOfInputChannels: number,
            numberOfOutputChannels: number,
          ) => ScriptProcessorNode;
        };
        if (typeof legacyCtx.createScriptProcessor !== 'function') {
          throw new Error('Neither AudioWorkletNode nor ScriptProcessorNode is available');
        }
        const accumulator = new ModemRxAccumulator(16);
        this.rxScriptAccumulator = accumulator;
        const scriptNode = legacyCtx.createScriptProcessor(1024, 1, 1);
        scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
          const input = ev.inputBuffer.getChannelData(0);
          accumulator.pushSamples(input, (block, rmsDbfs, peakDbfs) => {
            this.callbacks.onRxLevel?.(rmsDbfs, peakDbfs);
            if (this.callbacks.onRxPcmBlock) {
              this.callbacks.onRxPcmBlock(block, rmsDbfs, peakDbfs);
            } else {
              accumulator.recycleBuffer(block.buffer);
            }
          });
        };
        this.rxScriptProcessorNode = scriptNode;
        this.rxSourceNode.connect(this.rxAnalyserNode);
        this.rxAnalyserNode.connect(scriptNode);
        scriptNode.connect(this.rxSilentSinkNode);
        this.rxSilentSinkNode.connect(ctx.destination);
      }
    } catch (err) {
      await this.stopRx();
      throw err;
    }
  }

  /**
   * Returns a consumed ArrayBuffer back to the AudioWorklet/ScriptProcessor pre-allocated ring pool.
   */
  recycleRxBuffer(buffer: ArrayBuffer): void {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
      return;
    }
    if (this.rxWorkletNode) {
      const msg: ModemRxRecycleMessage = { type: 'recycle', buffer };
      try {
        this.rxWorkletNode.port.postMessage(msg, [buffer]);
      } catch {
        // Ignore already detached or non-transferable ArrayBuffer
      }
      return;
    }
    if (this.rxScriptAccumulator) {
      this.rxScriptAccumulator.recycleBuffer(buffer);
    }
  }

  /**
   * Reads the 300-3,000 Hz narrowband spectrum from the active RX or TX AnalyserNode.
   */
  getSpectrum300To3000(source: 'rx' | 'tx' = 'rx'): SpectrumBandSnapshot | null {
    const analyser = source === 'rx' ? this.rxAnalyserNode : this.txAnalyserNode;
    if (!analyser || !this.audioCtx) {
      return null;
    }
    analyser.getFloatFrequencyData(this.fftScratch);
    return extractBandSpectrumBins(
      this.fftScratch,
      this.audioCtx.sampleRate,
      analyser.fftSize,
      BAND_LOW_HZ,
      BAND_HIGH_HZ,
    );
  }

  /**
   * Reads live TX RMS and peak dBFS from the TX AnalyserNode time-domain buffer.
   */
  getTxLevelDbfs(): { readonly rmsDbfs: number; readonly peakDbfs: number } | null {
    if (!this.txAnalyserNode || typeof this.txAnalyserNode.getFloatTimeDomainData !== 'function') {
      return null;
    }
    this.txAnalyserNode.getFloatTimeDomainData(this.timeDomainScratch);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < this.timeDomainScratch.length; i++) {
      const s = this.timeDomainScratch[i]!;
      sumSq += s * s;
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
    }
    const rms = Math.sqrt(sumSq / this.timeDomainScratch.length);
    return {
      rmsDbfs: amplitudeToDbfs(rms),
      peakDbfs: amplitudeToDbfs(peak),
    };
  }

  async stopRx(): Promise<void> {
    this.rxStoppingExplicitly = true;
    while (this.rxTrackCleanupFns.length > 0) {
      this.rxTrackCleanupFns.pop()?.();
    }
    if (this.rxWorkletNode) {
      try {
        const stopMsg: ModemRxStopMessage = { type: 'stop' };
        this.rxWorkletNode.port.postMessage(stopMsg);
      } catch {
        // Ignore if MessagePort is already closed
      }
      this.rxWorkletNode.port.onmessage = null;
      this.rxWorkletNode.onprocessorerror = null;
      this.rxWorkletNode.disconnect();
      this.rxWorkletNode = null;
    }
    if (this.rxScriptProcessorNode) {
      this.rxScriptProcessorNode.onaudioprocess = null;
      this.rxScriptProcessorNode.disconnect();
      this.rxScriptProcessorNode = null;
    }
    this.rxScriptAccumulator = null;
    if (this.rxAnalyserNode) {
      this.rxAnalyserNode.disconnect();
      this.rxAnalyserNode = null;
    }
    if (this.rxSourceNode) {
      this.rxSourceNode.disconnect();
      this.rxSourceNode = null;
    }
    if (this.rxSilentSinkNode) {
      this.rxSilentSinkNode.disconnect();
      this.rxSilentSinkNode = null;
    }
    if (this.rxStream) {
      for (const track of this.rxStream.getTracks()) {
        track.stop();
      }
      this.rxStream = null;
    }
    await this.releaseWakeLock();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const abortFn of Array.from(this.activePlaybackAborters)) {
      abortFn();
    }
    this.activePlaybackAborters.clear();
    await this.stopRx();

    if (typeof document !== 'undefined' && this.visibilityListenerAttached) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityListenerAttached = false;
    }

    await this.teardownAudioContext();
  }
}
