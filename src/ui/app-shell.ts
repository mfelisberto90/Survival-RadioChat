import {
  AudioGainProfile,
  RadioAudioEngine,
  applyTxConditioning,
} from '../audio/audio-engine.js';
import {
  generateSilence,
  resamplePcmWindowedSinc,
} from '../audio/ggwave-codec.js';
import {
  RadioScheduler,
  SchedulerAbortError,
  type TxSchedulerPhase,
  type TxSchedulerProgress,
  type TxTransmissionResult,
} from '../audio/radio-scheduler.js';
import {
  DEFAULT_INTER_CHUNK_GAP_MS,
  computeParityChunkCount,
  estimateFrameDuration,
  estimateTransmissionDuration,
  resolveTotGuardMs,
  type TxTimingOptions,
} from '../audio/tx-time-estimator.js';
import {
  WavFileError,
  encodeWavPcm16,
  parseWavPcm,
} from '../audio/wav-file.js';
import {
  KeyxOpcode,
  generatePeerEncryptionCode,
} from '../crypto/webcrypto-e2ee.js';
import {
  CHUNK_HEADER_SIZE,
  CRYPTO_OVERHEAD_BYTES,
  MAX_GGWAVE_FRAME,
  PacketType,
  RADIO_PROFILES,
  ROBUSTO_MAX_FRAME,
  RadioProfileId,
  getMaxChunkDataForProfile,
  isRobustoProfile,
} from '../protocol/constants.js';
import {
  buildAckPacket,
  buildKeyxPacket,
  buildNackPacket,
  chunkPayload,
  parseAckPacket,
  parseChunk,
  parseKeyxPacket,
  parseNackPacket,
} from '../protocol/chunker.js';
import {
  ImageFormat,
  decodeEnvelope,
  encodeEnvelope,
  type PlaintextMessage,
} from '../protocol/envelope.js';
import { BoundedMap, ReassemblyManager } from '../protocol/reassembler.js';
import { ComposerBar, ComposerGroup, type ComposerPayload } from './composer-bar.js';
import { ChatLog } from './chat-log.js';
import { ChatSheet } from './chat-sheet.js';
import { TransmitModeSheet, type TransmitMode } from './transmit-mode-sheet.js';
import { checkOutgoingDraft, describeDraft } from './composer-rules.js';
import {
  PLAIN_MAGIC_SIZE,
  unwrapPlainEnvelope,
  wrapPlainEnvelope,
} from '../protocol/plain-envelope.js';
import { MIC_DENIED_MESSAGE, MIC_DENIED_STATUS, queryMicPermission } from '../audio/mic-access.js';
import { KeyVaultSheet } from './key-vault-sheet.js';
import { MicHelpSheet } from './mic-help-sheet.js';
import { MessageList, type UnlockSource } from './message-list.js';
import { RadioSettingsSheet, type RadioSettingsState } from './radio-settings-sheet.js';
import { createTacticalIcon } from './tactical-icons.js';
import { VuSpectrumCanvas, type UiThemeMode } from './vu-spectrum-canvas.js';
import { CryptoWorkerClient, DspWorkerClient, WorkerRpcError } from './worker-clients.js';
import { describeOfflineState, type OfflineState } from '../pwa/offline-status.js';

export interface AppLoopbackBridge {
  injectRxPcm(samples: Float32Array): Promise<void>;
  flushRx(): Promise<void>;
  getStatus(): {
    readonly peerCodeLoaded: boolean;
    readonly masterUnlocked: boolean;
    readonly activeProfileId: RadioProfileId;
    readonly sampleRate: number;
  };
  setTxCaptureHook(hook: ((pcm: Float32Array) => void) | null): void;
}

export const HALF_DUPLEX_TURNAROUND_MS = 1_800;
export const TURNAROUND_MIN_MS = 1_600;
export const TURNAROUND_MAX_MS = 2_500;
export const POST_TX_MUTE_MS = 350;
export const WAV_DOWNLOAD_REVOKE_MS = 30_000;

export function computeTurnaroundJitterMs(randomFn: () => number = Math.random): number {
  const r = Math.max(0, Math.min(1, randomFn()));
  return Math.round(TURNAROUND_MIN_MS + r * (TURNAROUND_MAX_MS - TURNAROUND_MIN_MS));
}

interface SentMessageRecord {
  readonly frames: Uint8Array[];
  readonly dataChunkCount: number;
  readonly profileId: RadioProfileId;
}

interface PendingKeyxConfirmState {
  readonly peerCode: string;
  readonly sasCode: string;
  readonly kind: 'init' | 'reply';
}

export class AppShell {
  private readonly root: HTMLElement;
  private readonly masterPublicKeyHex: string;
  private readonly cryptoClient: CryptoWorkerClient;
  private readonly dspClient: DspWorkerClient;
  private readonly audioEngine: RadioAudioEngine;
  private readonly reassembler = new ReassemblyManager();
  private readonly sentFramesByMsgId = new BoundedMap<number, SentMessageRecord>(16);
  private readonly pendingKeyxWraps = new BoundedMap<number, Uint8Array>(8);
  private readonly heldAuthFailedMessages = new Map<number, number>();

  private readonly chromeEl: HTMLElement;
  private readonly brandBadge: HTMLDivElement;
  private readonly statusEl: HTMLElement;
  private readonly micHelpBtn: HTMLButtonElement;
  private readonly micHelpSheet: MicHelpSheet;
  private readonly installBtn: HTMLButtonElement;
  private readonly listenBtn: HTMLButtonElement;
  private readonly listenLabelEl: HTMLSpanElement;
  private readonly segNormalBtn: HTMLButtonElement;
  private readonly segFastBtn: HTMLButtonElement;
  private readonly segTurboBtn: HTMLButtonElement;
  private readonly keyIndicatorEl: HTMLElement;
  private readonly keyxConfirmBanner: HTMLElement;
  private readonly keyxConfirmTextEl: HTMLElement;
  private readonly keyxConfirmBtn: HTMLButtonElement;
  private readonly swUpdateBanner: HTMLElement;
  private readonly swReloadBtn: HTMLButtonElement;
  private readonly keepAwakeVideo: HTMLVideoElement;

  private readonly vuCanvas: VuSpectrumCanvas;
  private readonly messageList: MessageList;
  private idleStatusText = `${describeOfflineState('checking').status} | Standby`;
  private readonly composerBar: ComposerGroup;
  private readonly mainComposer: ComposerBar;
  private chatComposer: ComposerBar | null = null;
  private readonly chatSheet: ChatSheet;
  private readonly transmitModeSheet: TransmitModeSheet;
  private readonly chatLog = new ChatLog();
  private readonly keyVaultSheet: KeyVaultSheet;
  private readonly radioSettingsSheet: RadioSettingsSheet;

  private scheduler: RadioScheduler;
  private settings: RadioSettingsState = {
    profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
    gainProfile: AudioGainProfile.ACOUSTIC,
    preEmphasisCompensation: false,
    bf888sSaveMode: false,
    interChunkGapMs: DEFAULT_INTER_CHUNK_GAP_MS,
    totGuard: '45s',
    fecParity: 'off',
    autoAck: false,
    theme: 'tactical',
  };

  private sessionEpoch = 0;
  private sessionAbortController = new AbortController();
  private dspInitialized = false;
  private dspSampleRate = 48_000;
  private dspReadyQueue: Promise<void> = Promise.resolve();
  private robustoAvailable = true;
  private peerCodeLoaded = false;
  private activePeerCode: string | null = null;
  private masterUnlocked = false;
  private rotatePerMessage = false;
  private channelPin = '';
  private pendingKeyxConfirm: PendingKeyxConfirmState | null = null;
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private pendingSwReload: (() => void) | null = null;
  private txCaptureHook: ((pcm: Float32Array) => void) | null = null;
  private rxDecodeQueue: Promise<void> = Promise.resolve();
  private postTxMuteUntilMs = 0;
  private rxChannelBusyUntilMs = 0;
  private rxCarrierSyncing = false;
  private syncingStatusShown = false;
  private txSchedulerPhase: TxSchedulerPhase | 'idle' = 'idle';
  private turnaroundPending = false;
  private turnaroundAbortController: AbortController | null = null;
  private rxStopping = false;
  private importingAudioFile = false;
  private calibratingVox = false;
  private isSubmittingTx = false;
  private isExportingWav = false;
  private disposed = false;

  private readonly onBeforeInstallPrompt = (ev: BeforeInstallPromptEvent) => {
    ev.preventDefault();
    this.deferredInstallPrompt = ev;
    this.installBtn.hidden = false;
  };

  private readonly onDocumentVisibilityChange = () => {
    if (!document.hidden && this.audioEngine.isRxActive && !this.disposed) {
      void this.keepAwakeVideo.play().catch(() => undefined);
    }
  };

  constructor(root: HTMLElement, masterPublicKeyHex: string) {
    this.root = root;
    this.masterPublicKeyHex = masterPublicKeyHex.trim();
    this.cryptoClient = new CryptoWorkerClient({
      onCrash: () => {
        this.handleCryptoWorkerCrash();
      },
    });
    this.dspClient = new DspWorkerClient({
      onCrash: () => {
        this.handleDspWorkerCrash();
      },
    });

    this.audioEngine = new RadioAudioEngine({
      gainProfile: this.settings.gainProfile,
      preEmphasisCompensation: this.settings.preEmphasisCompensation,
      callbacks: {
        onRxPcmBlock: (samples, rmsDbfs, peakDbfs) => {
          this.vuCanvas.updateLevels(rmsDbfs, peakDbfs);
          const txAudioActive =
            this.txSchedulerPhase === 'pilot' || this.txSchedulerPhase === 'transmitting';
          const muteRxForLocalTx =
            (txAudioActive || this.calibratingVox || Date.now() < this.postTxMuteUntilMs) &&
            !this.txCaptureHook;
          if (this.rxStopping || this.importingAudioFile || muteRxForLocalTx) {
            if (samples.buffer instanceof ArrayBuffer) {
              this.audioEngine.recycleRxBuffer(samples.buffer);
            }
            return;
          }
          const copy = new Float32Array(samples.length);
          copy.set(samples);
          if (samples.buffer instanceof ArrayBuffer) {
            this.audioEngine.recycleRxBuffer(samples.buffer);
          }
          this.enqueueRxSamples(copy);
        },
        onRxLevel: (rmsDbfs, peakDbfs) => {
          this.vuCanvas.updateLevels(rmsDbfs, peakDbfs);
        },
        onAudioStateChange: (state) => {
          if (state === 'interrupted') {
            this.setStatus('Audio interrupted; tap Listen to resume', 'warn');
          }
        },
        onRxDisconnected: (reason) => {
          this.keepAwakeVideo.pause();
          this.vuCanvas.setRxActive(false);
          this.listenBtn.setAttribute('aria-pressed', 'false');
          this.listenLabelEl.textContent = 'Listen';
          this.rxCarrierSyncing = false;
          this.rxChannelBusyUntilMs = 0;
          this.vuCanvas.setPassbandSnr(null);
          this.rxDecodeQueue = this.rxDecodeQueue
            .catch(() => undefined)
            .then(async () => {
              if (this.dspInitialized && !this.disposed) {
                await this.dspClient.resetRx().catch(() => undefined);
              }
            });
          this.setStatus(reason, 'clip');
        },
        onError: (err) => {
          this.setStatus(err.message, 'clip');
        },
      },
    });

    const getActiveSampleRate = () =>
      this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate;

    this.scheduler = new RadioScheduler(
      {
        get sampleRate() {
          return getActiveSampleRate();
        },
        encodeChunk: async (chunkBytes) => {
          await this.ensureDspReady();
          const encoded = await this.dspClient.encodeChunk(chunkBytes);
          return encoded.pcm;
        },
        synthesizePilot: async (durationMs, guardMs) => {
          await this.ensureDspReady();
          const sr = this.dspSampleRate;
          const res = await this.dspClient.synthesizePilot(durationMs, sr, guardMs);
          return res.pcm;
        },
        playPcm: async (pcm, signal) => {
          if (this.txCaptureHook) {
            this.txCaptureHook(pcm.slice());
            return;
          }
          await this.audioEngine.playPcm(pcm, signal);
        },
        playPcmAt: async (pcm, scheduledTimeSec, signal, onScheduled) => {
          if (this.txCaptureHook) {
            this.txCaptureHook(pcm.slice());
            return 0;
          }
          return this.audioEngine.playPcmAt(pcm, scheduledTimeSec, signal, onScheduled);
        },
        getAudioTimeSec: () => this.audioEngine.getAudioTimeSec(),
        isScheduledClockActive: () => !this.txCaptureHook,
        isChannelBusy: () =>
          this.audioEngine.isRxActive &&
          !this.txCaptureHook &&
          (this.rxCarrierSyncing || Date.now() < this.rxChannelBusyUntilMs),
        sleep: async (ms, signal) => {
          if (ms <= 0) return;
          if (signal.aborted) {
            throw new SchedulerAbortError();
          }
          if (this.txCaptureHook) {
            const sr = this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate;
            const samples = Math.round((ms / 1000) * sr);
            if (samples > 0) {
              this.txCaptureHook(new Float32Array(samples));
            }
            return;
          }
          await new Promise<void>((resolve, reject) => {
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
        },
      },
      this.settings.profileId,
    );

    this.root.innerHTML = '';
    const shell = document.createElement('div');
    shell.className = 'app-shell';

    this.chromeEl = document.createElement('div');
    this.chromeEl.className = 'app-chrome';
    shell.append(this.chromeEl);

    // Top bar
    const topBar = document.createElement('header');
    topBar.className = 'top-bar';

    const topBarMain = document.createElement('div');
    topBarMain.className = 'top-bar-main';

    const brandBlock = document.createElement('div');
    brandBlock.className = 'brand-block';

    const title = document.createElement('h1');
    title.className = 'brand-title';
    title.textContent = 'Survival RadioChat';

    brandBlock.append(title);

    const topActions = document.createElement('div');
    topActions.className = 'top-actions';

    this.installBtn = document.createElement('button');
    this.installBtn.type = 'button';
    this.installBtn.className = 'btn btn-compact';
    this.installBtn.append(createTacticalIcon('install'), 'Install');
    this.installBtn.hidden = true;

    const keysBtn = document.createElement('button');
    keysBtn.type = 'button';
    keysBtn.className = 'btn btn-compact';
    keysBtn.append(createTacticalIcon('key'), 'Keys');

    const radioBtn = document.createElement('button');
    radioBtn.type = 'button';
    radioBtn.className = 'btn btn-compact';
    radioBtn.append(createTacticalIcon('radio'), 'Radio');

    topActions.append(this.installBtn, keysBtn, radioBtn);
    topBarMain.append(brandBlock, topActions);

    const topStatusStrip = document.createElement('div');
    topStatusStrip.className = 'top-status-strip';

    this.statusEl = document.createElement('p');
    this.statusEl.className = 'brand-status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.textContent = this.idleStatusText;

    this.keyIndicatorEl = document.createElement('div');
    this.keyIndicatorEl.className = 'key-indicator';
    this.keyIndicatorEl.dataset['locked'] = 'true';
    this.keyIndicatorEl.textContent = 'Code: Locked';

    this.micHelpBtn = document.createElement('button');
    this.micHelpBtn.type = 'button';
    this.micHelpBtn.className = 'mic-help-btn';
    this.micHelpBtn.textContent = '?';
    this.micHelpBtn.title = 'Microphone help';
    this.micHelpBtn.setAttribute('aria-label', 'Microphone help');
    this.micHelpBtn.dataset['attention'] = 'false';

    topStatusStrip.append(this.statusEl, this.micHelpBtn, this.keyIndicatorEl);
    topBar.append(topBarMain, topStatusStrip);

    // Telemetry strip
    const telemetryStrip = document.createElement('section');
    telemetryStrip.className = 'telemetry-strip';
    telemetryStrip.setAttribute('aria-label', 'Audio telemetry');

    const vuHost = document.createElement('div');
    vuHost.className = 'vu-panel';
    this.vuCanvas = new VuSpectrumCanvas(vuHost);
    this.vuCanvas.bindLiveSpectrumProvider(() => {
      if (this.scheduler.transmitting || this.calibratingVox) {
        return this.audioEngine.getSpectrum300To3000('tx');
      }
      if (this.audioEngine.isRxActive) {
        return this.audioEngine.getSpectrum300To3000('rx');
      }
      return null;
    });
    this.vuCanvas.bindLiveTxLevelProvider(() => this.audioEngine.getTxLevelDbfs());

    const rxControls = document.createElement('div');
    rxControls.className = 'rx-controls';

    this.listenBtn = document.createElement('button');
    this.listenBtn.type = 'button';
    this.listenBtn.className = 'btn btn-ok';
    this.listenBtn.setAttribute('aria-pressed', 'false');
    this.listenLabelEl = document.createElement('span');
    this.listenLabelEl.className = 'btn-label';
    this.listenLabelEl.textContent = 'Listen';
    this.listenBtn.append(createTacticalIcon('listen'), this.listenLabelEl);
    rxControls.append(this.listenBtn);

    telemetryStrip.append(vuHost, rxControls);

    // Profile strip
    const profileStrip = document.createElement('section');
    profileStrip.className = 'profile-strip';
    profileStrip.setAttribute('aria-label', 'Radio modulation mode');

    const segGroup = document.createElement('div');
    segGroup.className = 'segmented-group';
    segGroup.setAttribute('role', 'group');
    segGroup.dataset['uxSegmented'] = 'true';
    segGroup.setAttribute('aria-label', 'Modulation profile');

    this.segNormalBtn = document.createElement('button');
    this.segNormalBtn.type = 'button';
    this.segNormalBtn.className = 'seg-btn';
    this.segNormalBtn.setAttribute('aria-pressed', 'true');
    this.segNormalBtn.textContent = 'Audible Normal';

    this.segFastBtn = document.createElement('button');
    this.segFastBtn.type = 'button';
    this.segFastBtn.className = 'seg-btn';
    this.segFastBtn.setAttribute('aria-pressed', 'false');
    this.segFastBtn.textContent = 'Audible Fast';

    this.segTurboBtn = document.createElement('button');
    this.segTurboBtn.type = 'button';
    this.segTurboBtn.className = 'seg-btn';
    this.segTurboBtn.setAttribute('aria-pressed', 'false');
    this.segTurboBtn.textContent = 'Turbo OFDM';

    segGroup.append(this.segNormalBtn, this.segFastBtn, this.segTurboBtn);

    profileStrip.append(segGroup);

    // Non-blocking KEYX SAS overwrite confirmation banner
    this.keyxConfirmBanner = document.createElement('section');
    this.keyxConfirmBanner.className = 'alert-banner';
    this.keyxConfirmBanner.dataset['keyxConfirmBanner'] = 'true';
    this.keyxConfirmBanner.setAttribute('role', 'region');
    this.keyxConfirmBanner.setAttribute('aria-label', 'Pending key exchange verification');
    this.keyxConfirmBanner.hidden = true;

    this.keyxConfirmTextEl = document.createElement('p');
    this.keyxConfirmTextEl.className = 'alert-banner-text';

    const keyxBannerActions = document.createElement('div');
    keyxBannerActions.className = 'alert-banner-actions';

    this.keyxConfirmBtn = document.createElement('button');
    this.keyxConfirmBtn.type = 'button';
    this.keyxConfirmBtn.className = 'btn btn-ok btn-compact';
    this.keyxConfirmBtn.dataset['keyxConfirm'] = 'true';
    this.keyxConfirmBtn.textContent = 'Confirm KEYX';
    this.keyxConfirmBtn.addEventListener('click', () => {
      void this.confirmPendingKeyx().catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'KEYX confirmation failed', 'clip');
      });
    });

    const keyxDismissBtn = document.createElement('button');
    keyxDismissBtn.type = 'button';
    keyxDismissBtn.className = 'btn btn-compact';
    keyxDismissBtn.dataset['keyxDismiss'] = 'true';
    keyxDismissBtn.textContent = 'Dismiss';
    keyxDismissBtn.addEventListener('click', () => {
      this.dismissPendingKeyx();
    });

    keyxBannerActions.append(this.keyxConfirmBtn, keyxDismissBtn);
    this.keyxConfirmBanner.append(this.keyxConfirmTextEl, keyxBannerActions);

    // Non-destructive PWA update banner (never auto-reloads mid-session)
    this.swUpdateBanner = document.createElement('section');
    this.swUpdateBanner.className = 'alert-banner';
    this.swUpdateBanner.dataset['swUpdateBanner'] = 'true';
    this.swUpdateBanner.setAttribute('role', 'status');
    this.swUpdateBanner.hidden = true;

    const swText = document.createElement('p');
    swText.className = 'alert-banner-text';
    swText.textContent = 'Offline app update ready. Reload when keys can be re-entered.';

    const swActions = document.createElement('div');
    swActions.className = 'alert-banner-actions';

    this.swReloadBtn = document.createElement('button');
    this.swReloadBtn.type = 'button';
    this.swReloadBtn.className = 'btn btn-compact';
    this.swReloadBtn.dataset['swReload'] = 'true';
    this.swReloadBtn.textContent = 'Reload now';
    this.swReloadBtn.addEventListener('click', () => {
      this.pendingSwReload?.();
    });

    const swLaterBtn = document.createElement('button');
    swLaterBtn.type = 'button';
    swLaterBtn.className = 'btn btn-compact';
    swLaterBtn.dataset['swDismiss'] = 'true';
    swLaterBtn.textContent = 'Later';
    swLaterBtn.addEventListener('click', () => {
      this.swUpdateBanner.hidden = true;
    });

    swActions.append(this.swReloadBtn, swLaterBtn);
    this.swUpdateBanner.append(swText, swActions);

    // Feed
    const feedHost = document.createElement('main');
    feedHost.className = 'feed-scroll';
    this.messageList = new MessageList(feedHost, {
      onRequestNack: (msgId, totalChunks, missingIndices) => {
        void this.sendNack(msgId, totalChunks, missingIndices).catch((err) => {
          this.setStatus(err instanceof Error ? err.message : 'NACK request failed', 'clip');
        });
      },
      onOpenKeyVault: () => {
        this.keyVaultSheet.open();
      },
      onRetransmitTx: (msgId) => {
        void this.retransmitMessage(msgId).catch((err) => {
          this.setStatus(err instanceof Error ? err.message : 'Retransmit failed', 'clip');
        });
      },
      onExportWav: (msgId) => {
        void this.exportMessageWav(msgId).catch((err) => {
          this.setStatus(err instanceof Error ? err.message : 'WAV export failed', 'clip');
        });
      },
    });

    // Bottom composer dock
    const composerHost = document.createElement('footer');
    composerHost.className = 'composer-dock';
    this.mainComposer = new ComposerBar(
      composerHost,
      {
        onTransmit: (payload) => {
          void this.handleOutgoing(payload, this.mainComposer).catch((err) => {
            this.setStatus(err instanceof Error ? err.message : 'Transmission failed', 'clip');
          });
        },
        onAbort: () => {
          this.cancelPendingTurnaround();
          this.scheduler.cancel();
        },
        onStatusMessage: (msg, state) => {
          this.setStatus(msg, state);
        },
      },
      {
        sheetHost: shell,
        chromeEl: this.chromeEl,
        onOpenChat: () => this.openChat(),
      },
    );

    this.transmitModeSheet = new TransmitModeSheet(shell, this.chromeEl);
    this.chatSheet = new ChatSheet(shell, this.chromeEl);
    this.composerBar = new ComposerGroup(() => this.allComposers());

    // Pill-shaped brand badge below transmit button
    this.brandBadge = document.createElement('div');
    this.brandBadge.className = 'brand-pill';
    this.brandBadge.textContent = 'Survival-RadioChat';
    composerHost.append(this.brandBadge);

    const radioBezel = document.createElement('div');
    radioBezel.className = 'radio-bezel-top';
    radioBezel.setAttribute('aria-hidden', 'true');

    const boltLeft = document.createElement('span');
    boltLeft.className = 'chassis-bolt';

    const chassisPlate = document.createElement('span');
    chassisPlate.className = 'chassis-plate mono';
    chassisPlate.textContent = 'AN/SRC-V1 VHF-UHF';

    const speakerGrille = document.createElement('div');
    speakerGrille.className = 'speaker-grille';
    for (let i = 0; i < 5; i++) {
      const slot = document.createElement('span');
      slot.className = 'grille-slot';
      speakerGrille.append(slot);
    }

    const boltRight = document.createElement('span');
    boltRight.className = 'chassis-bolt';

    radioBezel.append(boltLeft, chassisPlate, speakerGrille, boltRight);

    this.chromeEl.append(
      radioBezel,
      topBar,
      telemetryStrip,
      profileStrip,
      this.keyxConfirmBanner,
      this.swUpdateBanner,
      feedHost,
      composerHost,
    );

    // Hidden silent 1x1 MP4 fallback for iOS WebKit WakeLock bug #254545
    this.keepAwakeVideo = document.createElement('video');
    this.keepAwakeVideo.className = 'sr-only';
    this.keepAwakeVideo.crossOrigin = 'anonymous';
    this.keepAwakeVideo.muted = true;
    this.keepAwakeVideo.playsInline = true;
    this.keepAwakeVideo.loop = true;
    this.keepAwakeVideo.src = '/media/keepawake-1x1.mp4';
    this.keepAwakeVideo.setAttribute('aria-hidden', 'true');

    shell.append(this.keepAwakeVideo);
    this.root.append(shell);

    // Sheets mounted outside .app-chrome so chromeEl.inert never traps sheets
    this.keyVaultSheet = new KeyVaultSheet(
      shell,
      this.chromeEl,
      {
        onApplyPeerCode: async (rawCode) => {
          const epoch = this.sessionEpoch;
          const trimmed = rawCode.trim();
          if (trimmed.length >= 16 && this.hasValidMasterPublicKey()) {
            try {
              await this.cryptoClient.unlockMasterCode(trimmed, this.masterPublicKeyHex);
              if (this.isStaleSession(epoch)) {
                return { displayCode: null, masked: true };
              }
              this.masterUnlocked = true;
              this.syncKeyIndicator();
              await this.unlockPendingPayloads(epoch);
              return { displayCode: this.activePeerCode, masked: true };
            } catch (err) {
              if (this.isStaleSession(epoch)) {
                return { displayCode: null, masked: true };
              }
              if (!(err instanceof WorkerRpcError && err.code === 'INVALID_MASTER_CODE')) {
                throw err;
              }
            }
          }

          const normalized = trimmed.toUpperCase();
          await this.cryptoClient.setPeerCode(normalized);
          if (this.isStaleSession(epoch)) {
            return { displayCode: null, masked: false };
          }
          this.activePeerCode = normalized;
          this.peerCodeLoaded = true;
          this.pendingKeyxConfirm = null;
          this.updateKeyxConfirmBanner();
          this.keyVaultSheet.setKeyxSasDisplay(null, null);
          this.composerBar.setPeerCodeReady(true);
          this.syncKeyIndicator();
          await this.unlockPendingPayloads(epoch);
          return { displayCode: this.activePeerCode, masked: false };
        },
        onSendKeyxInit: async () => {
          await this.sendKeyxInit();
        },
        onSendKeyxWrap: async (peerCode, pin) => {
          await this.sendKeyxWrap(peerCode, pin);
        },
        onSetChannelPin: (pin) => {
          const epoch = this.sessionEpoch;
          this.channelPin = pin;
          if (this.rotatePerMessage) {
            if (pin.length < 4) {
              this.setStatus(
                'Auto-rotate on: set Channel PIN for KEYX_WRAP, or share code manually',
                'warn',
              );
            } else {
              this.setStatus('Auto-rotate on: KEYX_WRAP via Channel PIN', 'ok');
            }
          }
          void this.unlockPendingPayloads(epoch).catch((err) => {
            this.setStatus(err instanceof Error ? err.message : 'Unlock failed', 'clip');
          });
        },
        onRotatePerMessageChange: (enabled) => {
          this.rotatePerMessage = enabled;
          this.composerBar.setAutoRotateEnabled(enabled);
          if (enabled && this.channelPin.length < 4) {
            this.setStatus(
              'Auto-rotate on: set Channel PIN for KEYX_WRAP, or share code manually',
              'warn',
            );
          } else if (enabled) {
            this.setStatus('Auto-rotate on: KEYX_WRAP via Channel PIN', 'ok');
          } else {
            this.setStatus('Auto-rotate off');
          }
        },
        onConfirmPendingKeyx: async () => {
          await this.confirmPendingKeyx();
        },
        onDismissPendingKeyx: () => {
          this.dismissPendingKeyx();
        },
        onZeroize: async () => {
          await this.performZeroize();
        },
      },
    );

    this.radioSettingsSheet = new RadioSettingsSheet(
      shell,
      this.chromeEl,
      this.settings,
      {
        onChange: (next) => {
          void this.applyRadioSettings(next).catch((err) => {
            this.setStatus(
              err instanceof Error ? err.message : 'Failed to apply radio settings',
              'clip',
            );
          });
        },
        onImportAudioFile: (file) => this.importAudioFile(file),
        onCalibrateVoxTone: () => this.calibrateVoxTone(),
      },
    );

    this.micHelpSheet = new MicHelpSheet(shell, this.chromeEl, {
      isListening: () => this.audioEngine.isRxActive,
      onAllowed: () => {
        this.setMicAttention(false);
        this.setStatus('Microphone allowed. Tap Listen.', 'ok');
      },
    });
    this.micHelpBtn.addEventListener('click', () => this.micHelpSheet.open());
    // Warn before the first tap when the site is already blocked (no prompt is shown, so say so).
    void queryMicPermission(navigator.permissions).then((state) => {
      if (state === 'denied') this.setMicAttention(true);
    });

    keysBtn.addEventListener('click', () => this.keyVaultSheet.open());
    radioBtn.addEventListener('click', () => this.radioSettingsSheet.open());
    this.listenBtn.addEventListener('click', () => {
      void this.toggleRxListening().catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'Microphone toggle failed', 'clip');
      });
    });
    this.segNormalBtn.addEventListener('click', () => {
      void this.applyRadioSettings({
        ...this.settings,
        profileId: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
      }).catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'Profile switch failed', 'clip');
      });
    });
    this.segFastBtn.addEventListener('click', () => {
      void this.applyRadioSettings({
        ...this.settings,
        profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
      }).catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'Profile switch failed', 'clip');
      });
    });
    this.segTurboBtn.addEventListener('click', () => {
      void this.applyRadioSettings({
        ...this.settings,
        profileId: RadioProfileId.TURBO_OFDM,
      }).catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'Profile switch failed', 'clip');
      });
    });

    this.setupInstallControl();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onDocumentVisibilityChange);
    }
    this.applyTheme(this.settings.theme);
    this.requestPersistentStorage();
    this.vuCanvas.start();
    this.syncProfileButtons();
    this.syncKeyIndicator();
  }

  /**
   * Reflects whether the app is saved for offline use. The status line only changes while it
   * still shows the idle text, so a live TX or RX message is never overwritten.
   */
  setOfflineState(state: OfflineState): void {
    const copy = describeOfflineState(state);
    const nextIdle = `${copy.status} | Standby`;
    if (this.statusEl.textContent === this.idleStatusText) {
      this.statusEl.textContent = nextIdle;
    }
    this.idleStatusText = nextIdle;
    this.messageList.setOfflineNote(copy.note, state);
  }

  notifyUpdateAvailable(reloadFn: () => void): void {
    if (this.disposed) return;
    this.pendingSwReload = reloadFn;
    this.swUpdateBanner.hidden = false;
  }

  private hasValidMasterPublicKey(): boolean {
    return (
      this.masterPublicKeyHex.length > 0 &&
      !this.masterPublicKeyHex.startsWith('replace-with-')
    );
  }

  private isStaleSession(epoch: number): boolean {
    return this.disposed || epoch !== this.sessionEpoch;
  }

  private throwIfStaleSession(epoch: number): void {
    if (this.isStaleSession(epoch)) {
      throw new SchedulerAbortError('Session zeroized');
    }
  }

  private handleDspWorkerCrash(): void {
    if (this.disposed) return;
    this.dspInitialized = false;
    this.dspReadyQueue = Promise.resolve();
    this.rxCarrierSyncing = false;
    this.rxChannelBusyUntilMs = 0;
    this.setStatus('DSP worker restarted after fault; reinitializing on next TX/RX', 'clip');
  }

  private handleCryptoWorkerCrash(): void {
    if (this.disposed) return;
    this.sessionEpoch += 1;
    this.sessionAbortController.abort();
    this.sessionAbortController = new AbortController();
    this.cancelPendingTurnaround();
    this.scheduler.cancel();
    this.peerCodeLoaded = false;
    this.activePeerCode = null;
    this.masterUnlocked = false;
    this.rotatePerMessage = false;
    this.channelPin = '';
    this.pendingKeyxConfirm = null;
    this.updateKeyxConfirmBanner();
    this.keyVaultSheet.resetVaultDisplay();
    this.composerBar.setPeerCodeReady(false);
    this.composerBar.setAutoRotateEnabled(false);
    this.syncKeyIndicator();
    this.setStatus('Crypto worker restarted after fault; re-enter encryption keys', 'clip');
  }

  private async performZeroize(): Promise<void> {
    const nextEpoch = ++this.sessionEpoch;
    this.sessionAbortController.abort();
    this.sessionAbortController = new AbortController();
    this.cancelPendingTurnaround();
    this.scheduler.cancel();

    this.pendingKeyxConfirm = null;
    this.updateKeyxConfirmBanner();
    this.keyVaultSheet.setKeyxSasDisplay(null, null);
    this.composerBar.clearDraft();
    this.reassembler.clear();
    this.sentFramesByMsgId.clear();
    this.pendingKeyxWraps.clear();
    this.heldAuthFailedMessages.clear();
    this.messageList.clearAll();
    this.chatLog.clear();
    this.renderChat();
    this.peerCodeLoaded = false;
    this.activePeerCode = null;
    this.masterUnlocked = false;
    this.rotatePerMessage = false;
    this.channelPin = '';
    this.rxCarrierSyncing = false;
    this.rxChannelBusyUntilMs = 0;
    this.composerBar.setPeerCodeReady(false);
    this.composerBar.setAutoRotateEnabled(false);
    this.syncKeyIndicator();

    await this.cryptoClient.zeroize();

    const drainRx = this.rxDecodeQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.dspInitialized && !this.disposed) {
          await this.dspClient.resetRx().catch(() => undefined);
        }
      });
    this.rxDecodeQueue = drainRx;
    await drainRx;

    if (!this.isStaleSession(nextEpoch)) {
      this.setStatus('Session zeroized', 'warn');
    }
  }

  private setupInstallControl(): void {
    window.addEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);

    this.installBtn.addEventListener('click', async () => {
      if (this.installBtn.getAttribute('aria-disabled') === 'true') return;
      if (!this.deferredInstallPrompt) return;
      this.installBtn.setAttribute('aria-disabled', 'true');
      try {
        const promptEv = this.deferredInstallPrompt;
        this.deferredInstallPrompt = null;
        await promptEv.prompt();
        const { outcome } = await promptEv.userChoice;
        this.setStatus(
          outcome === 'accepted' ? 'App installed' : 'Install cancelled',
          outcome === 'accepted' ? 'ok' : undefined,
        );
        if (!this.deferredInstallPrompt) {
          this.installBtn.hidden = true;
        }
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : 'Install unavailable', 'warn');
      } finally {
        this.installBtn.removeAttribute('aria-disabled');
      }
    });
  }

  private requestPersistentStorage(): void {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => false);
    }
  }

  private applyTheme(theme: UiThemeMode): void {
    if (typeof document !== 'undefined') {
      if (theme === 'daylight') {
        document.documentElement.dataset['theme'] = 'daylight';
      } else {
        delete document.documentElement.dataset['theme'];
      }
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta) {
        themeMeta.setAttribute('content', theme === 'daylight' ? '#F4F5F0' : '#0D0E0C');
      }
    }
    this.vuCanvas.setTheme(theme);
  }

  private setStatus(text: string, state?: 'ok' | 'warn' | 'clip'): void {
    this.syncingStatusShown = false;
    this.statusEl.textContent = text;
    if (state) {
      this.statusEl.dataset['state'] = state;
    } else {
      delete this.statusEl.dataset['state'];
    }
  }

  private syncKeyIndicator(): void {
    const parts: string[] = [];
    const active = this.settings.profileId;
    if (
      active === RadioProfileId.DT_FAST ||
      active === RadioProfileId.DT_FASTEST ||
      active === RadioProfileId.TURBO_K1
    ) {
      parts.push(RADIO_PROFILES[active].label.split(' (')[0]!);
    }
    parts.push(this.peerCodeLoaded || this.masterUnlocked ? 'Code: Active' : 'Code: Locked');
    this.keyIndicatorEl.textContent = parts.join(' | ');
    this.keyIndicatorEl.dataset['locked'] = String(!this.peerCodeLoaded && !this.masterUnlocked);
  }

  private syncProfileButtons(): void {
    const isNormal = this.settings.profileId === RadioProfileId.AUDIBLE_NORMAL_BANDPASS;
    const isFast = this.settings.profileId === RadioProfileId.AUDIBLE_FAST_BANDPASS;
    const isTurboOfdm = this.settings.profileId === RadioProfileId.TURBO_OFDM;
    this.segNormalBtn.setAttribute('aria-pressed', String(isNormal));
    this.segFastBtn.setAttribute('aria-pressed', String(isFast));
    this.segTurboBtn.setAttribute('aria-pressed', String(isTurboOfdm));
    this.segTurboBtn.disabled = !this.robustoAvailable;
    this.segTurboBtn.setAttribute('aria-disabled', String(!this.robustoAvailable));
    this.composerBar.setRadioConfig(
      this.settings.profileId,
      this.getTimingOptions(),
      this.settings.fecParity,
    );
    this.syncKeyIndicator();
  }

  private getTimingOptions(): TxTimingOptions {
    return {
      bf888sSaveMode: this.settings.bf888sSaveMode,
      interChunkGapMs: this.settings.interChunkGapMs,
      maxContinuousTxMs: resolveTotGuardMs(this.settings.totGuard),
    };
  }

  private handleRobustoAvailability(available: boolean | undefined): void {
    if (available === undefined || available === this.robustoAvailable) return;
    this.robustoAvailable = available;
    this.radioSettingsSheet.setRobustoAvailable(available);
    if (!available) {
      if (isRobustoProfile(this.settings.profileId)) {
        this.settings = {
          ...this.settings,
          profileId: RadioProfileId.AUDIBLE_FAST_BANDPASS,
        };
        this.scheduler.setProfile(this.settings.profileId);
        this.radioSettingsSheet.syncState(this.settings);
      }
      this.syncProfileButtons();
      this.setStatus('Turbo OFDM/K1 unavailable (WASM unsupported); using ggwave profiles', 'warn');
    } else {
      this.syncProfileButtons();
    }
  }

  private runDspExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.dspReadyQueue.then(fn);
    this.dspReadyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ensureDspReady(
    requestedSampleRate?: number,
    profileOverride?: RadioProfileId,
    forceReconfigure = false,
  ): Promise<void> {
    return this.runDspExclusive(async () => {
      const targetRate = requestedSampleRate ?? this.audioEngine.sampleRate;
      const targetProfile = profileOverride ?? this.settings.profileId;
      if (!this.dspInitialized) {
        const info = await this.dspClient.init(targetProfile, targetRate);
        this.dspInitialized = true;
        this.dspSampleRate = info.sampleRate;
        this.handleRobustoAvailability(info.robustoAvailable);
      } else if (forceReconfigure || this.dspSampleRate !== targetRate) {
        const info = await this.dspClient.reconfigure(targetProfile, targetRate);
        this.dspSampleRate = info.sampleRate;
        this.handleRobustoAvailability(info.robustoAvailable);
      }
    });
  }

  private async applyRadioSettings(next: RadioSettingsState): Promise<void> {
    const themeChanged = next.theme !== this.settings.theme;
    if (themeChanged) {
      this.applyTheme(next.theme);
    }

    if (isRobustoProfile(next.profileId) && !this.robustoAvailable) {
      this.settings = { ...next, profileId: this.settings.profileId };
      this.audioEngine.setGainProfile(this.settings.gainProfile);
      this.audioEngine.setPreEmphasisCompensation(this.settings.preEmphasisCompensation);
      this.radioSettingsSheet.syncState(this.settings);
      this.syncProfileButtons();
      this.setStatus('Turbo OFDM/K1 unavailable in this browser; select a ggwave profile', 'warn');
      return;
    }

    const profileChanged = next.profileId !== this.settings.profileId;
    if (
      profileChanged &&
      (this.scheduler.transmitting || this.isSubmittingTx || this.isExportingWav)
    ) {
      this.settings = { ...next, profileId: this.settings.profileId };
      this.audioEngine.setGainProfile(this.settings.gainProfile);
      this.audioEngine.setPreEmphasisCompensation(this.settings.preEmphasisCompensation);
      this.radioSettingsSheet.syncState(this.settings);
      this.syncProfileButtons();
      this.setStatus('Wait for TX or export to finish before changing profile', 'warn');
      return;
    }

    const prevSettings = this.settings;
    this.settings = { ...next };
    this.audioEngine.setGainProfile(next.gainProfile);
    this.audioEngine.setPreEmphasisCompensation(next.preEmphasisCompensation);
    this.radioSettingsSheet.syncState(this.settings);
    this.syncProfileButtons();

    if (profileChanged) {
      try {
        if (this.dspInitialized) {
          await this.ensureDspReady(this.dspSampleRate, next.profileId, true);
        }
        this.scheduler.setProfile(this.settings.profileId);
      } catch (err) {
        this.settings = { ...next, profileId: prevSettings.profileId };
        this.scheduler.setProfile(prevSettings.profileId);
        this.radioSettingsSheet.syncState(this.settings);
        this.syncProfileButtons();
        throw err;
      }
    }
    this.setStatus(
      themeChanged && !profileChanged
        ? `Theme: ${next.theme === 'daylight' ? 'Daylight high-contrast' : 'Tactical dark'}`
        : `Profile: ${this.settings.profileId}`,
      'ok',
    );
  }

  private async toggleRxListening(): Promise<void> {
    if (this.listenBtn.getAttribute('aria-disabled') === 'true') {
      return;
    }

    if (this.audioEngine.isRxActive) {
      this.listenBtn.setAttribute('aria-disabled', 'true');
      this.rxStopping = true;
      try {
        await this.flushRxSafely(450);
        await this.audioEngine.stopRx();
      } finally {
        this.rxStopping = false;
        this.listenBtn.removeAttribute('aria-disabled');
      }
      this.keepAwakeVideo.pause();
      this.vuCanvas.setRxActive(false);
      this.listenBtn.setAttribute('aria-pressed', 'false');
      this.listenLabelEl.textContent = 'Listen';
      this.rxCarrierSyncing = false;
      this.rxChannelBusyUntilMs = 0;
      this.vuCanvas.setPassbandSnr(null);
      this.setStatus('RX stopped');
      return;
    }

    this.listenBtn.setAttribute('aria-disabled', 'true');
    try {
      // Safari iOS requires getUserMedia BEFORE AudioContext creation/resume
      await this.audioEngine.startRx();
      await this.ensureDspReady(this.audioEngine.sampleRate);
      this.vuCanvas.setRxActive(true);
      void this.keepAwakeVideo.play().catch(() => undefined);
      this.listenBtn.setAttribute('aria-pressed', 'true');
      this.listenLabelEl.textContent = 'Listening';
      this.setStatus(`RX active @ ${this.audioEngine.sampleRate} Hz`, 'ok');
      this.setMicAttention(false);
    } catch (err) {
      this.vuCanvas.setRxActive(false);
      this.listenBtn.setAttribute('aria-pressed', 'false');
      this.listenLabelEl.textContent = 'Listen';
      const denied = err instanceof Error && err.message === MIC_DENIED_MESSAGE;
      this.setStatus(
        denied ? MIC_DENIED_STATUS : err instanceof Error ? err.message : 'Microphone unavailable',
        'clip',
      );
      this.setMicAttention(true);
    } finally {
      this.listenBtn.removeAttribute('aria-disabled');
    }
  }

  private openChat(): void {
    this.ensureChatComposer();
    this.renderChat();
    this.chatSheet.open();
  }

  private allComposers(): ComposerBar[] {
    return this.chatComposer ? [this.mainComposer, this.chatComposer] : [this.mainComposer];
  }

  /**
   * Creates the chat composer on first open (keeps the closed sheet free of duplicate controls)
   * and copies the current radio and key state into it.
   */
  private ensureChatComposer(): void {
    if (this.chatComposer) return;
    const composer = new ComposerBar(
      this.chatSheet.composerElement,
      {
        onTransmit: (payload) => {
          void this.handleOutgoing(payload, composer).catch((err) => {
            this.setStatus(err instanceof Error ? err.message : 'Transmission failed', 'clip');
          });
        },
        onAbort: () => {
          this.cancelPendingTurnaround();
          this.scheduler.cancel();
        },
        onStatusMessage: (msg, state) => {
          this.setStatus(msg, state);
        },
      },
      {
        sheetHost: document.body,
        chromeEl: this.chromeEl,
        variant: 'chat',
      },
    );
    this.chatComposer = composer;
    composer.setRadioConfig(this.settings.profileId, this.getTimingOptions(), this.settings.fecParity);
    composer.setPeerCodeReady(this.peerCodeLoaded);
    composer.setAutoRotateEnabled(this.rotatePerMessage);
  }

  private renderChat(): void {
    this.chatSheet.render(this.chatLog.list());
  }

  private recordChat(input: {
    readonly direction: 'out' | 'in';
    readonly transport: 'plain' | 'encrypted';
    readonly message: PlaintextMessage;
    readonly locked: boolean;
  }): void {
    let imageUrl: string | null = null;
    if (input.message.imageBytes.length > 0) {
      const copy = new Uint8Array(input.message.imageBytes.length);
      copy.set(input.message.imageBytes);
      const mime = input.message.imageFormat === ImageFormat.WEBP ? 'image/webp' : 'image/jpeg';
      imageUrl = URL.createObjectURL(new Blob([copy], { type: mime }));
    }
    this.chatLog.add({
      direction: input.direction,
      transport: input.transport,
      text: input.message.text.length > 0 ? input.message.text : null,
      imageUrl,
      timestampMs: Date.now(),
      locked: input.locked,
    });
    this.renderChat();
  }

  private recordChatLocked(): void {
    this.chatLog.add({
      direction: 'in',
      transport: 'encrypted',
      text: null,
      imageUrl: null,
      timestampMs: Date.now(),
      locked: true,
    });
    this.renderChat();
  }

  /** Returns the first candidate that is a valid plaintext envelope, or null. */
  private async tryDecodePlainCandidates(
    candidates: readonly Uint8Array[],
  ): Promise<PlaintextMessage | null> {
    for (const candidate of candidates) {
      const body = unwrapPlainEnvelope(candidate);
      if (!body) continue;
      try {
        return await decodeEnvelope(body);
      } catch {
        // Not a plaintext envelope: keep looking, then fall back to decryption.
      }
    }
    return null;
  }

  /** Lights the "?" button so the user knows microphone help is needed. */
  private setMicAttention(on: boolean): void {
    this.micHelpBtn.dataset['attention'] = on ? 'true' : 'false';
  }

  private flushRxSafely(durationMs = 450): Promise<void> {
    const epoch = this.sessionEpoch;
    this.rxDecodeQueue = this.rxDecodeQueue
      .catch(() => undefined)
      .then(async () => {
        if (!this.dspInitialized || this.isStaleSession(epoch)) return;
        const { frames, decodedProfiles } = await this.dspClient.flushRx(durationMs);
        for (let i = 0; i < frames.length; i++) {
          if (this.isStaleSession(epoch)) return;
          await this.handleDecodedRawFrame(frames[i]!, decodedProfiles?.[i], epoch);
        }
      })
      .catch((err) => {
        this.setStatus(err instanceof Error ? err.message : 'RX flush error', 'clip');
      });
    return this.rxDecodeQueue;
  }

  private generateMsgId(): number {
    const arr = new Uint16Array(1);
    crypto.getRandomValues(arr);
    return arr[0]! || 1;
  }

  private assertMasterPublicKey(): string {
    if (!this.hasValidMasterPublicKey()) {
      throw new Error('Channel public key missing in build');
    }
    return this.masterPublicKeyHex;
  }

  private isTxBusy(): boolean {
    return (
      this.isSubmittingTx ||
      this.isExportingWav ||
      this.scheduler.transmitting ||
      this.calibratingVox
    );
  }

  /** Entry point for both composers: checks the draft, asks how to send, then transmits. */
  private async handleOutgoing(payload: ComposerPayload, source: ComposerBar): Promise<void> {
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish', 'warn');
      return;
    }
    const hasImage = payload.image !== null;
    const check = checkOutgoingDraft({ text: payload.text, hasImage });
    if (!check.ok) {
      this.setStatus(check.message, 'warn');
      return;
    }
    const preview = describeDraft(
      { text: payload.text, hasImage },
      payload.image?.byteLength ?? null,
    );
    const mode = await this.transmitModeSheet.choose(preview);
    // Cancelled: the draft stays in the composer.
    if (mode === null) return;
    if (mode === 'encrypted' && !this.peerCodeLoaded && !this.rotatePerMessage) {
      this.setStatus('Set the encryption code first. Your message is kept.', 'warn');
      this.keyVaultSheet.setMessage('Set the code here, then tap Transmit again. Your draft is kept.');
      this.keyVaultSheet.open();
      return;
    }
    await this.handleTransmit(payload, mode, source);
  }

  private async handleTransmit(
    payload: ComposerPayload,
    mode: TransmitMode,
    source: ComposerBar,
  ): Promise<void> {
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish', 'warn');
      return;
    }

    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    this.isSubmittingTx = true;
    this.composerBar.setTransmitting(true, 'Preparing TX...');

    let cardMsgId: number | null = null;
    try {
      const masterPubHex = mode === 'encrypted' ? this.assertMasterPublicKey() : '';
      if (!this.txCaptureHook) {
        await this.audioEngine.ensureContext();
        this.throwIfStaleSession(epoch);
      }
      await this.ensureDspReady(this.audioEngine.sampleRate);
      this.throwIfStaleSession(epoch);

      if (mode === 'encrypted' && this.rotatePerMessage) {
        const freshCode = generatePeerEncryptionCode();
        if (this.channelPin.length >= 4) {
          const wrapRes = await this.transmitKeyxWrapPacket(
            freshCode,
            this.channelPin,
            epoch,
            sessionSignal,
          );
          this.throwIfStaleSession(epoch);
          if (wrapRes.status !== 'completed') {
            this.setStatus('TX cancelled (key rotation aborted)', 'warn');
            return;
          }
        }
        await this.cryptoClient.setPeerCode(freshCode);
        this.throwIfStaleSession(epoch);
        this.activePeerCode = freshCode;
        this.peerCodeLoaded = true;
        this.composerBar.setPeerCodeReady(true);
        this.keyVaultSheet.setActivePeerCodeDisplay(freshCode);
        this.syncKeyIndicator();
        if (this.channelPin.length < 4) {
          this.keyVaultSheet.setMessage(
            `Auto-rotated to ${freshCode} without Channel PIN: share code manually.`,
          );
        }
      }

      const msgId = this.generateMsgId();
      const plaintext = await encodeEnvelope({
        text: payload.text,
        ...(payload.image
          ? {
              imageBytes: payload.image.bytes,
              imageFormat: payload.image.imageFormat,
            }
          : {}),
      });
      this.throwIfStaleSession(epoch);

      const expectedBlobLen =
        plaintext.length + (mode === 'plain' ? PLAIN_MAGIC_SIZE : CRYPTO_OVERHEAD_BYTES);
      const maxChunkData = getMaxChunkDataForProfile(this.settings.profileId);
      const rsDataSize = maxChunkData > 255 ? maxChunkData - 2 : maxChunkData - 1;
      const parityCount = computeParityChunkCount(
        expectedBlobLen,
        this.settings.fecParity,
        maxChunkData,
      );
      const dataChunkCount =
        parityCount > 0
          ? Math.ceil(expectedBlobLen / rsDataSize)
          : Math.ceil(expectedBlobLen / maxChunkData);

      let blob: Uint8Array;
      if (mode === 'plain') {
        blob = wrapPlainEnvelope(plaintext);
      } else {
        const encrypted = await this.cryptoClient.encrypt(
          plaintext,
          msgId,
          masterPubHex,
          undefined,
          dataChunkCount,
        );
        this.throwIfStaleSession(epoch);
        blob = encrypted.blob;
      }
      this.throwIfStaleSession(epoch);

      const frames = chunkPayload(
        blob,
        msgId,
        PacketType.DATA_CHUNK,
        parityCount,
        maxChunkData,
      );
      this.sentFramesByMsgId.set(msgId, {
        frames,
        dataChunkCount,
        profileId: this.settings.profileId,
      });

      const decodedLocal = await decodeEnvelope(plaintext);
      this.throwIfStaleSession(epoch);

      cardMsgId = msgId;
      this.messageList.addDecryptedMessage(
        {
          msgId,
          totalChunks: dataChunkCount,
          direction: 'tx',
          unlockedBy: 'tx-local',
          transport: mode,
          txStatus: 'sending',
          message: decodedLocal,
          receivedAtMs: Date.now(),
        },
        true,
      );
      this.recordChat({ direction: 'out', transport: mode, message: decodedLocal, locked: false });

      const res = await this.runSchedulerTransmit(
        frames,
        undefined,
        undefined,
        epoch,
        sessionSignal,
      );
      this.throwIfStaleSession(epoch);

      if (res.status === 'completed') {
        this.messageList.updateTxStatus(msgId, 'sent');
        source.clearAfterTransmit();
      } else {
        this.messageList.updateTxStatus(msgId, 'cancelled');
      }
    } catch (err) {
      if (cardMsgId !== null && !this.isStaleSession(epoch)) {
        this.messageList.updateTxStatus(
          cardMsgId,
          err instanceof SchedulerAbortError ? 'cancelled' : 'failed',
        );
      }
      if (err instanceof SchedulerAbortError) {
        if (!this.isStaleSession(epoch)) {
          this.setStatus('TX cancelled', 'warn');
        }
      } else if (!this.isStaleSession(epoch)) {
        this.setStatus(err instanceof Error ? err.message : 'Transmission failed', 'clip');
      }
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  private async retransmitMessage(msgId: number): Promise<void> {
    const sent = this.sentFramesByMsgId.get(msgId);
    if (!sent || sent.frames.length === 0) {
      this.setStatus('Sent frames no longer cached in volatile RAM', 'warn');
      return;
    }
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish', 'warn');
      return;
    }
    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    this.isSubmittingTx = true;
    try {
      const res = await this.runSchedulerTransmit(
        sent.frames,
        undefined,
        sent.profileId,
        epoch,
        sessionSignal,
      );
      if (!this.isStaleSession(epoch) && res.status === 'completed') {
        this.messageList.updateTxStatus(msgId, 'sent');
      }
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  private async calibrateVoxTone(): Promise<void> {
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish before VOX calibration', 'warn');
      return;
    }
    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    this.calibratingVox = true;
    this.vuCanvas.setTxMode(true);
    try {
      if (!this.txCaptureHook) {
        await this.audioEngine.ensureContext();
        this.throwIfStaleSession(epoch);
      }
      await this.ensureDspReady(this.audioEngine.sampleRate);
      this.throwIfStaleSession(epoch);
      const sr = this.dspSampleRate;
      const { pcm } = await this.dspClient.synthesizePilot(3_000, sr, 0);
      this.throwIfStaleSession(epoch);
      this.setStatus('Playing 3s VOX Calibration Tone (800-2,600 Hz)...', 'warn');
      if (this.txCaptureHook) {
        this.txCaptureHook(pcm);
      } else {
        await this.audioEngine.playPcm(pcm, sessionSignal);
      }
      if (!this.isStaleSession(epoch)) {
        this.setStatus('VOX calibration tone complete', 'ok');
      }
    } catch (err) {
      if (err instanceof SchedulerAbortError || sessionSignal.aborted) {
        if (!this.isStaleSession(epoch)) {
          this.setStatus('VOX calibration cancelled', 'warn');
        }
      } else if (!this.isStaleSession(epoch)) {
        this.setStatus(err instanceof Error ? err.message : 'VOX calibration failed', 'clip');
      }
    } finally {
      this.calibratingVox = false;
      this.vuCanvas.setTxMode(false);
      if (!this.txCaptureHook) {
        this.postTxMuteUntilMs = Date.now() + POST_TX_MUTE_MS;
      }
    }
  }

  private async exportMessageWav(msgId: number): Promise<void> {
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish before exporting .wav', 'warn');
      return;
    }
    const sent = this.sentFramesByMsgId.get(msgId);
    if (!sent || sent.frames.length === 0) {
      this.setStatus('Sent frames no longer cached in volatile RAM', 'warn');
      return;
    }

    const epoch = this.sessionEpoch;
    this.isExportingWav = true;
    try {
      const exportProfileId = sent.profileId;
      const switchedProfile = exportProfileId !== this.settings.profileId;
      const rawResult = await this.runDspExclusive(async () => {
        this.throwIfStaleSession(epoch);
        const targetRate = this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate;
        if (!this.dspInitialized) {
          const info = await this.dspClient.init(exportProfileId, targetRate);
          this.dspInitialized = true;
          this.dspSampleRate = info.sampleRate;
          this.handleRobustoAvailability(info.robustoAvailable);
        } else if (switchedProfile || this.dspSampleRate !== targetRate) {
          const info = await this.dspClient.reconfigure(exportProfileId, targetRate);
          this.dspSampleRate = info.sampleRate;
          this.handleRobustoAvailability(info.robustoAvailable);
        }

        const sr = this.dspSampleRate;
        try {
          const estimate = estimateTransmissionDuration(
            sent.frames.map((f) => f.length),
            exportProfileId,
            this.getTimingOptions(),
          );

          const segments: Float32Array[] = [];
          for (const step of estimate.steps) {
            this.throwIfStaleSession(epoch);
            if (step.insertTotCooldownBefore) {
              segments.push(generateSilence(sr, estimate.totCooldownMs));
            } else if (step.gapBeforeMs > 0) {
              segments.push(generateSilence(sr, step.gapBeforeMs));
            }
            if (step.emitPilotBefore) {
              const pilot = await this.dspClient.synthesizePilot(
                estimate.pilotDurationMs,
                sr,
                estimate.pilotGuardMs,
              );
              segments.push(pilot.pcm);
            }
            const chunkPcm = await this.dspClient.encodeChunk(sent.frames[step.chunkIndex]!);
            segments.push(chunkPcm.pcm);
          }
          segments.push(generateSilence(sr, 350));

          let totalLen = 0;
          for (const s of segments) totalLen += s.length;
          const rawPcm = new Float32Array(totalLen);
          let off = 0;
          for (const s of segments) {
            rawPcm.set(s, off);
            off += s.length;
          }
          return { rawPcm, sr };
        } finally {
          if (switchedProfile && this.dspInitialized && !this.disposed) {
            await this.dspClient.reconfigure(this.settings.profileId, sr).catch(() => undefined);
          }
        }
      });

      this.throwIfStaleSession(epoch);

      // Apply exact same TX pre-emphasis + gain conditioning as live radio TX
      const conditionedPcm = applyTxConditioning(rawResult.rawPcm, rawResult.sr, {
        gainProfile: this.settings.gainProfile,
        preEmphasisCompensation: this.settings.preEmphasisCompensation,
      });

      const wavBytes = encodeWavPcm16(conditionedPcm, rawResult.sr, 1);
      const wavCopy = new Uint8Array(wavBytes.byteLength);
      wavCopy.set(wavBytes);
      const blob = new Blob([wavCopy], { type: 'audio/wav' });
      const url = URL.createObjectURL(blob);
      const filename = `radiochat-0x${msgId.toString(16).toUpperCase().padStart(4, '0')}.wav`;

      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.className = 'sr-only';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), WAV_DOWNLOAD_REVOKE_MS);

      this.setStatus(`Exported ${filename} (${(wavBytes.byteLength / 1024).toFixed(1)} KB)`, 'ok');
    } catch (err) {
      if (!(err instanceof SchedulerAbortError) && !this.isStaleSession(epoch)) {
        this.setStatus(err instanceof Error ? err.message : 'WAV export failed', 'clip');
      }
    } finally {
      this.isExportingWav = false;
    }
  }

  private async decodeAudioFileToMono(
    bytes: Uint8Array,
    targetRate: number,
  ): Promise<Float32Array> {
    try {
      const parsed = parseWavPcm(bytes, targetRate);
      return parsed.samples;
    } catch (err) {
      if (!(err instanceof WavFileError)) {
        throw err;
      }
      const ctx = await this.audioEngine.ensureContext();
      const copy = bytes.slice();
      const audioBuf = await ctx.decodeAudioData(copy.buffer);
      const len = audioBuf.length;
      const chCount = audioBuf.numberOfChannels;
      const mono = new Float32Array(len);
      for (let ch = 0; ch < chCount; ch++) {
        const chData = audioBuf.getChannelData(ch);
        for (let i = 0; i < len; i++) {
          mono[i] = mono[i]! + chData[i]! / chCount;
        }
      }
      return audioBuf.sampleRate !== targetRate
        ? resamplePcmWindowedSinc(mono, audioBuf.sampleRate, targetRate)
        : mono;
    }
  }

  private async importAudioFile(file: File): Promise<string> {
    if (this.importingAudioFile) {
      throw new Error('Audio import already in progress');
    }
    if (this.audioEngine.isRxActive || this.isTxBusy()) {
      throw new Error('Stop Listen and wait for active TX/export before importing audio');
    }

    const epoch = this.sessionEpoch;
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    this.throwIfStaleSession(epoch);

    const requestedRate = this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate;
    await this.ensureDspReady(requestedRate);
    this.throwIfStaleSession(epoch);

    const targetRate = this.dspSampleRate;
    const monoSamples = await this.decodeAudioFileToMono(rawBytes, targetRate);
    this.throwIfStaleSession(epoch);

    let decodedFramesCount = 0;
    const run = this.rxDecodeQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.isStaleSession(epoch)) return;
        this.importingAudioFile = true;
        try {
          await this.dspClient.resetRx();
          const chunkLen = 8192;
          for (let off = 0; off < monoSamples.length; off += chunkLen) {
            if (this.isStaleSession(epoch)) return;
            const slice = monoSamples.slice(off, Math.min(off + chunkLen, monoSamples.length));
            const { frames, decodedProfiles } = await this.dspClient.decodeSamples(slice, false, true);
            for (let i = 0; i < frames.length; i++) {
              if (this.isStaleSession(epoch)) return;
              decodedFramesCount++;
              await this.handleDecodedRawFrame(frames[i]!, decodedProfiles?.[i], epoch);
            }
          }
          if (this.isStaleSession(epoch)) return;
          const { frames: trailing, decodedProfiles: trailingProfiles } = await this.dspClient.flushRx(500);
          for (let i = 0; i < trailing.length; i++) {
            if (this.isStaleSession(epoch)) return;
            decodedFramesCount++;
            await this.handleDecodedRawFrame(trailing[i]!, trailingProfiles?.[i], epoch);
          }
        } finally {
          this.importingAudioFile = false;
          this.rxCarrierSyncing = false;
          this.rxChannelBusyUntilMs = 0;
          if (this.dspInitialized && !this.disposed) {
            await this.dspClient.resetRx().catch(() => undefined);
          }
        }
      });
    this.rxDecodeQueue = run.catch((err) => {
      if (!this.isStaleSession(epoch)) {
        this.setStatus(err instanceof Error ? err.message : 'WAV import decode error', 'clip');
      }
    });
    await run;

    this.throwIfStaleSession(epoch);
    const summary =
      decodedFramesCount > 0
        ? `Decoded ${decodedFramesCount} frame(s) from ${file.name}`
        : `0 frames decoded from ${file.name} (verify modulation profile)`;
    this.setStatus(summary, decodedFramesCount > 0 ? 'ok' : 'warn');
    return summary;
  }

  private estimateRemainingTxMs(p: TxSchedulerProgress): number {
    const steps = p.estimate.steps;
    let rem = 0;
    for (let i = p.queuePosition; i < steps.length; i++) {
      const s = steps[i]!;
      if (i > p.queuePosition) {
        if (s.insertTotCooldownBefore) rem += p.estimate.totCooldownMs;
        rem += s.gapBeforeMs;
        if (s.emitPilotBefore) rem += p.estimate.pilotDurationMs + p.estimate.pilotGuardMs;
      } else if (p.phase === 'pilot') {
        rem += p.estimate.pilotDurationMs + p.estimate.pilotGuardMs;
      } else if (p.phase === 'tot-cooldown') {
        rem += p.estimate.totCooldownMs;
        if (s.emitPilotBefore) rem += p.estimate.pilotDurationMs + p.estimate.pilotGuardMs;
      }
      rem += s.frameEstimate.audioMs + s.tailSilenceMs;
    }
    return rem;
  }

  private async runSchedulerTransmit(
    frames: readonly Uint8Array[],
    indices?: readonly number[],
    profileOverride?: RadioProfileId,
    epoch: number = this.sessionEpoch,
    signal: AbortSignal = this.sessionAbortController.signal,
  ): Promise<TxTransmissionResult> {
    this.throwIfStaleSession(epoch);
    const txProfile = profileOverride ?? this.settings.profileId;
    const switchedProfile = txProfile !== this.settings.profileId;
    if (switchedProfile) {
      const sr = this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate;
      await this.ensureDspReady(sr, txProfile, true);
      this.throwIfStaleSession(epoch);
      this.scheduler.setProfile(txProfile);
    }
    const selectedLengths = (indices ?? frames.map((_, i) => i)).map((idx) => frames[idx]!.length);
    const initialEst = estimateTransmissionDuration(
      selectedLengths,
      txProfile,
      this.getTimingOptions(),
    );
    this.txSchedulerPhase = 'lbt-wait';
    this.vuCanvas.setTxMode(true);
    this.composerBar.setTransmitting(
      true,
      `TX 0/${selectedLengths.length}`,
      initialEst.totalDurationMs,
    );
    try {
      const opts = {
        ...this.getTimingOptions(),
        signal,
        onProgress: (p: TxSchedulerProgress) => {
          this.txSchedulerPhase = p.phase;
          const remMs = this.estimateRemainingTxMs(p);
          if (p.phase === 'lbt-wait') {
            this.setStatus('Channel busy (LBT waiting for clear RF)...', 'warn');
            this.composerBar.setTransmitting(true, 'LBT wait...', remMs);
          } else if (p.phase === 'pilot') {
            this.composerBar.setTransmitting(true, 'VOX pilot...', remMs);
          } else if (p.phase === 'tot-cooldown') {
            this.composerBar.setTransmitting(true, 'Anti-TOT pause 2.5s', remMs);
          } else if (p.phase === 'transmitting') {
            this.composerBar.setTransmitting(
              true,
              `TX chunk ${p.queuePosition + 1}/${p.queueTotal}`,
              remMs,
            );
          }
        },
      };
      const res = indices
        ? await this.scheduler.transmitChunks(frames, indices, opts)
        : await this.scheduler.transmitAll(frames, opts);

      if (!this.isStaleSession(epoch)) {
        this.setStatus(
          res.status === 'completed'
            ? `TX complete (${res.transmittedChunkIndices.length} ch)`
            : 'TX cancelled',
          res.status === 'completed' ? 'ok' : 'warn',
        );
      }
      return res;
    } finally {
      this.txSchedulerPhase = 'idle';
      this.vuCanvas.setTxMode(false);
      this.composerBar.setTransmitting(false);
      this.rxCarrierSyncing = false;
      if (switchedProfile) {
        this.scheduler.setProfile(this.settings.profileId);
        if (this.dspInitialized && !this.disposed) {
          await this.ensureDspReady(this.dspSampleRate, this.settings.profileId, true).catch(
            () => undefined,
          );
        }
      }
      if (!this.txCaptureHook) {
        this.postTxMuteUntilMs = Date.now() + POST_TX_MUTE_MS;
        this.rxDecodeQueue = this.rxDecodeQueue
          .catch(() => undefined)
          .then(async () => {
            if (this.dspInitialized && !this.disposed) {
              await this.dspClient.resetRx();
            }
          })
          .catch(() => undefined);
        await this.rxDecodeQueue;
      }
    }
  }

  private cancelPendingTurnaround(): void {
    if (this.turnaroundAbortController) {
      this.turnaroundAbortController.abort();
    }
  }

  private async waitHalfDuplexTurnaround(
    delayMs: number = computeTurnaroundJitterMs(),
    epoch: number = this.sessionEpoch,
    sessionSignal: AbortSignal = this.sessionAbortController.signal,
  ): Promise<boolean> {
    if (this.isStaleSession(epoch) || sessionSignal.aborted) {
      return false;
    }
    if (this.txCaptureHook) {
      return !this.disposed && !this.scheduler.transmitting && !this.isStaleSession(epoch);
    }
    if (this.turnaroundPending || this.scheduler.transmitting || this.disposed) {
      return false;
    }
    const controller = new AbortController();
    this.turnaroundAbortController = controller;
    this.turnaroundPending = true;
    const onSessionAbort = () => controller.abort();
    sessionSignal.addEventListener('abort', onSessionAbort, { once: true });
    try {
      this.setStatus(`Waiting ${(delayMs / 1000).toFixed(1)}s radio turnaround...`, 'warn');
      const completed = await new Promise<boolean>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve(false);
        };
        if (controller.signal.aborted) {
          resolve(false);
          return;
        }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(true);
        }, delayMs);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      return (
        completed &&
        !controller.signal.aborted &&
        !sessionSignal.aborted &&
        !this.isStaleSession(epoch) &&
        !this.scheduler.transmitting
      );
    } finally {
      sessionSignal.removeEventListener('abort', onSessionAbort);
      if (this.turnaroundAbortController === controller) {
        this.turnaroundAbortController = null;
      }
      this.turnaroundPending = false;
    }
  }

  private async sendKeyxInit(): Promise<TxTransmissionResult> {
    if (this.isTxBusy()) {
      throw new Error('Wait for active TX or export to finish before broadcasting key offer');
    }
    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    this.isSubmittingTx = true;
    try {
      const { packet } = await this.cryptoClient.keyxInit();
      this.throwIfStaleSession(epoch);
      const frame = buildKeyxPacket(this.generateMsgId(), packet);
      if (!this.txCaptureHook) {
        await this.audioEngine.ensureContext();
        this.throwIfStaleSession(epoch);
      }
      await this.ensureDspReady(this.audioEngine.sampleRate);
      this.throwIfStaleSession(epoch);
      const res = await this.runSchedulerTransmit([frame], undefined, undefined, epoch, sessionSignal);
      if (res.status !== 'completed') {
        throw new Error('KEYX_INIT broadcast was cancelled');
      }
      return res;
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  private async transmitKeyxWrapPacket(
    peerCode: string,
    channelPin: string,
    epoch: number,
    sessionSignal: AbortSignal,
  ): Promise<TxTransmissionResult> {
    const masterPubHex = this.assertMasterPublicKey();
    const msgId = this.generateMsgId();
    const { packet } = await this.cryptoClient.keyxWrap(peerCode, channelPin, masterPubHex, msgId);
    this.throwIfStaleSession(epoch);
    const frame = buildKeyxPacket(msgId, packet);
    if (!this.txCaptureHook) {
      await this.audioEngine.ensureContext();
      this.throwIfStaleSession(epoch);
    }
    await this.ensureDspReady(this.audioEngine.sampleRate);
    this.throwIfStaleSession(epoch);
    return this.runSchedulerTransmit([frame], undefined, undefined, epoch, sessionSignal);
  }

  private async sendKeyxWrap(peerCode: string, channelPin: string): Promise<TxTransmissionResult> {
    if (this.isTxBusy()) {
      throw new Error('Wait for active TX or export to finish before sending KEYX_WRAP');
    }
    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    this.isSubmittingTx = true;
    try {
      const res = await this.transmitKeyxWrapPacket(peerCode, channelPin, epoch, sessionSignal);
      if (res.status !== 'completed') {
        throw new Error('KEYX_WRAP transmission was cancelled');
      }
      return res;
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  private async sendNack(
    msgId: number,
    totalChunks: number,
    missingIndices: readonly number[],
  ): Promise<void> {
    if (this.isTxBusy()) {
      this.setStatus('Wait for active TX or export to finish before requesting missing chunks', 'warn');
      return;
    }
    const epoch = this.sessionEpoch;
    const sessionSignal = this.sessionAbortController.signal;
    const frame = buildNackPacket(msgId, totalChunks, missingIndices);
    if (!this.txCaptureHook) {
      await this.audioEngine.ensureContext();
      this.throwIfStaleSession(epoch);
    }
    await this.ensureDspReady(this.audioEngine.sampleRate);
    this.throwIfStaleSession(epoch);
    if (!this.txCaptureHook && !(await this.waitHalfDuplexTurnaround(undefined, epoch, sessionSignal))) {
      return;
    }
    if (this.isStaleSession(epoch) || this.isTxBusy()) {
      return;
    }
    this.isSubmittingTx = true;
    try {
      await this.runSchedulerTransmit([frame], undefined, undefined, epoch, sessionSignal);
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  private enqueueRxSamples(samples: Float32Array): void {
    const epoch = this.sessionEpoch;
    this.rxDecodeQueue = this.rxDecodeQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.isStaleSession(epoch) || this.importingAudioFile) return;
        await this.ensureDspReady(
          this.dspInitialized ? this.dspSampleRate : this.audioEngine.sampleRate,
        );
        if (this.isStaleSession(epoch)) return;
        const { frames, decodedProfiles, rxStatus, spectrum } = await this.dspClient.decodeSamples(
          samples,
          true,
          true,
        );
        if (this.isStaleSession(epoch)) return;
        if (spectrum) {
          this.vuCanvas.setPassbandSnr(spectrum.passbandSnrDb);
          if (spectrum.passbandPeakDb > -45 && spectrum.bandEnergyRatio300To3000 > 0.35) {
            this.rxChannelBusyUntilMs = Date.now() + 450;
          }
        }
        const wasSyncing = this.rxCarrierSyncing;
        this.rxCarrierSyncing = Boolean(rxStatus?.syncing);
        if (
          rxStatus?.syncing &&
          frames.length === 0 &&
          !this.scheduler.transmitting &&
          !this.turnaroundPending
        ) {
          this.setStatus(rxStatus.statusMessage ?? 'Syncing incoming RF frame...', 'warn');
          this.syncingStatusShown = true;
        } else if (
          wasSyncing &&
          !this.rxCarrierSyncing &&
          frames.length === 0 &&
          this.syncingStatusShown &&
          this.audioEngine.isRxActive &&
          !this.scheduler.transmitting &&
          !this.turnaroundPending
        ) {
          this.setStatus(
            rxStatus?.failedWithoutDecode
              ? 'RF frame sync lost; listening'
              : `RX active @ ${this.audioEngine.sampleRate} Hz`,
            rxStatus?.failedWithoutDecode ? 'warn' : 'ok',
          );
        }
        for (let i = 0; i < frames.length; i++) {
          if (this.isStaleSession(epoch)) return;
          await this.handleDecodedRawFrame(frames[i]!, decodedProfiles?.[i], epoch);
        }
      })
      .catch((err) => {
        if (!this.isStaleSession(epoch)) {
          this.setStatus(err instanceof Error ? err.message : 'RX decode error', 'clip');
        }
      });
  }

  private async handleDecodedRawFrame(
    frameBytes: Uint8Array,
    decodedProfile?: RadioProfileId,
    epoch: number = this.sessionEpoch,
  ): Promise<void> {
    if (this.isStaleSession(epoch)) return;
    const maxFrameSize =
      decodedProfile && isRobustoProfile(decodedProfile) ? ROBUSTO_MAX_FRAME : MAX_GGWAVE_FRAME;
    let parsed;
    try {
      parsed = parseChunk(frameBytes, maxFrameSize);
    } catch {
      return;
    }

    switch (parsed.pktType) {
      case PacketType.DATA_CHUNK: {
        let progress;
        try {
          progress = this.reassembler.ingestChunk(parsed);
        } catch {
          return;
        }
        const remainingChunks = Math.max(0, progress.total - progress.received);
        let rxEtaSec: number | undefined;
        if (!progress.complete && remainingChunks > 0) {
          const estProfile = decodedProfile ?? this.settings.profileId;
          const fullProfileFrameBytes = getMaxChunkDataForProfile(estProfile) + CHUNK_HEADER_SIZE;
          const estFrameBytes = isRobustoProfile(estProfile)
            ? parsed.chunkIndex === parsed.totalChunks - 1
              ? fullProfileFrameBytes
              : Math.max(frameBytes.length, CHUNK_HEADER_SIZE + 1)
            : MAX_GGWAVE_FRAME;
          const perChunkMs =
            estimateFrameDuration(estFrameBytes, estProfile).audioMs +
            this.settings.interChunkGapMs;
          rxEtaSec = (remainingChunks * perChunkMs) / 1000;
        }
        this.messageList.updateRxProgress(progress, rxEtaSec);

        if (progress.complete) {
          const initialCandidates = this.reassembler.assembleCandidateVariants(parsed.msgId, 16);
          const plainMessage = await this.tryDecodePlainCandidates(initialCandidates);
          if (this.isStaleSession(epoch)) return;
          if (plainMessage) {
            this.reassembler.delete(parsed.msgId);
            this.heldAuthFailedMessages.delete(parsed.msgId);
            this.messageList.addDecryptedMessage({
              msgId: parsed.msgId,
              totalChunks: parsed.totalChunks,
              direction: 'rx',
              unlockedBy: 'plain',
              transport: 'plain',
              message: plainMessage,
              receivedAtMs: Date.now(),
            });
            this.recordChat({ direction: 'in', transport: 'plain', message: plainMessage, locked: false });
            this.setStatus(
              `PLAIN message #${parsed.msgId.toString(16).toUpperCase()} received (not encrypted)`,
              'warn',
            );
            return;
          }
          let decryptOutcome = await this.tryDecryptCandidates(
            parsed.msgId,
            parsed.totalChunks,
            initialCandidates,
            epoch,
          );
          if (this.isStaleSession(epoch)) return;

          if (!decryptOutcome.unlocked && decryptOutcome.failureReason === 'auth-failed') {
            const expanded = this.reassembler.assembleCandidateVariants(parsed.msgId, 32);
            if (expanded.length > initialCandidates.length) {
              decryptOutcome = await this.tryDecryptCandidates(
                parsed.msgId,
                parsed.totalChunks,
                expanded.slice(initialCandidates.length),
                epoch,
              );
              if (this.isStaleSession(epoch)) return;
            }
          }

          if (decryptOutcome.unlocked) {
            this.reassembler.delete(parsed.msgId);
            this.heldAuthFailedMessages.delete(parsed.msgId);
            this.setStatus(`Decoded msg #${parsed.msgId.toString(16).toUpperCase()}`, 'ok');
            if (this.settings.autoAck && !this.importingAudioFile && !this.txCaptureHook) {
              const ackMsgId = parsed.msgId;
              const ackTotal = parsed.totalChunks;
              const sessionSignal = this.sessionAbortController.signal;
              void this.sendAckForMessage(ackMsgId, ackTotal, true, epoch, sessionSignal).catch(
                (err) => {
                  if (!this.isStaleSession(epoch) && !(err instanceof SchedulerAbortError)) {
                    this.setStatus(
                      err instanceof Error ? err.message : 'Auto-ACK failed',
                      'warn',
                    );
                  }
                },
              );
            }
          } else if (decryptOutcome.failureReason === 'missing-channel-key') {
            this.reassembler.delete(parsed.msgId);
            this.recordChatLocked();
            this.messageList.addLockedMessage({
              msgId: parsed.msgId,
              totalChunks: parsed.totalChunks,
              candidates: initialCandidates,
              receivedAtMs: Date.now(),
            });
            this.setStatus(
              'Channel public key missing in build; cannot decrypt v1 payload',
              'clip',
            );
          } else if (decryptOutcome.failureReason === 'auth-failed') {
            // Preserve valid shards in ReassemblyManager on AES-GCM AUTHENTICATION_FAILED (e.g. CRC6 collision)
            this.heldAuthFailedMessages.set(parsed.msgId, parsed.totalChunks);
            this.setStatus(
              'Frame authentication failed; holding shards in RAM for recovery',
              'warn',
            );
          } else if (initialCandidates.length > 0) {
            this.reassembler.delete(parsed.msgId);
            this.recordChatLocked();
            this.messageList.addLockedMessage({
              msgId: parsed.msgId,
              totalChunks: parsed.totalChunks,
              candidates: initialCandidates,
              receivedAtMs: Date.now(),
            });
            this.setStatus('Encrypted payload received (code required)', 'warn');
          }
        }
        break;
      }

      case PacketType.CTRL_NACK: {
        try {
          const nack = parseNackPacket(parsed);
          const sent = this.sentFramesByMsgId.get(nack.msgId);
          if (
            sent &&
            nack.totalChunks === sent.dataChunkCount &&
            nack.totalChunks <= sent.frames.length &&
            nack.missingIndices.every((idx) => idx >= 0 && idx < sent.frames.length) &&
            !this.importingAudioFile &&
            !this.isTxBusy() &&
            !this.turnaroundPending
          ) {
            const sessionSignal = this.sessionAbortController.signal;
            const executeRetransmit = async () => {
              if (!(await this.waitHalfDuplexTurnaround(undefined, epoch, sessionSignal))) return;
              if (this.isStaleSession(epoch) || this.isTxBusy()) return;
              this.isSubmittingTx = true;
              try {
                this.setStatus(`Retransmitting ${nack.missingIndices.length} missing chunks`, 'warn');
                await this.runSchedulerTransmit(
                  sent.frames,
                  nack.missingIndices,
                  sent.profileId,
                  epoch,
                  sessionSignal,
                );
              } finally {
                this.isSubmittingTx = false;
                this.composerBar.setTransmitting(false);
              }
            };
            if (this.txCaptureHook) {
              await executeRetransmit();
            } else {
              void executeRetransmit().catch((err) => {
                if (!this.isStaleSession(epoch) && !(err instanceof SchedulerAbortError)) {
                  this.setStatus(
                    err instanceof Error ? err.message : 'CTRL_NACK retransmit failed',
                    'clip',
                  );
                }
              });
            }
          }
        } catch {
          // Ignore malformed NACK
        }
        break;
      }

      case PacketType.CTRL_ACK: {
        try {
          const ack = parseAckPacket(parsed);
          this.setStatus(`Peer ACK: 0x${ack.msgId.toString(16).toUpperCase()}`, 'ok');
        } catch {
          // Ignore malformed ACK
        }
        break;
      }

      case PacketType.CTRL_KEYX: {
        try {
          const { msgId, keyxPayload } = parseKeyxPacket(parsed);
          await this.handleIncomingKeyx(msgId, keyxPayload, epoch);
        } catch (err) {
          if (!this.isStaleSession(epoch)) {
            if (err instanceof WorkerRpcError) {
              this.setStatus(err.message, 'warn');
            }
          }
        }
        break;
      }
    }
  }

  private updateKeyxConfirmBanner(): void {
    const pending = this.pendingKeyxConfirm;
    if (!pending) {
      this.keyxConfirmBanner.hidden = true;
      this.keyxConfirmTextEl.textContent = '';
      return;
    }
    this.keyxConfirmTextEl.textContent = `KEYX SAS ${pending.sasCode} (${pending.peerCode}) ready — confirm to replace active peer code.`;
    this.keyxConfirmBanner.hidden = false;
  }

  private async confirmPendingKeyx(): Promise<void> {
    const pending = this.pendingKeyxConfirm;
    if (!pending) return;
    const epoch = this.sessionEpoch;
    await this.cryptoClient.keyxConfirm({ sasCode: pending.sasCode, allowOverwrite: true });
    if (this.isStaleSession(epoch)) return;

    this.pendingKeyxConfirm = null;
    this.updateKeyxConfirmBanner();
    this.activePeerCode = pending.peerCode;
    this.peerCodeLoaded = true;
    this.keyVaultSheet.setActivePeerCodeDisplay(pending.peerCode);
    this.keyVaultSheet.setKeyxSasDisplay(pending.sasCode, null);
    this.keyVaultSheet.setMessage(
      `KEYX peer code ${pending.peerCode} confirmed (SAS ${pending.sasCode}).`,
    );
    this.composerBar.setPeerCodeReady(true);
    this.syncKeyIndicator();
    await this.unlockPendingPayloads(epoch);
    if (this.isStaleSession(epoch)) return;

    if (pending.kind === 'init') {
      this.setStatus(`Peer key synced: ${pending.peerCode} | SAS ${pending.sasCode}`, 'ok');
    } else {
      this.setStatus(`Key handshake complete: ${pending.peerCode} | SAS ${pending.sasCode}`, 'ok');
    }
  }

  private dismissPendingKeyx(): void {
    this.pendingKeyxConfirm = null;
    this.updateKeyxConfirmBanner();
    this.keyVaultSheet.setKeyxSasDisplay(null, null);
    this.setStatus('Pending KEYX overwrite dismissed; active peer key preserved');
  }

  private async handleIncomingKeyx(
    msgId: number,
    keyxPayload: Uint8Array,
    epoch: number = this.sessionEpoch,
  ): Promise<void> {
    if (this.isStaleSession(epoch)) return;
    const opcode = keyxPayload[0];
    if (opcode === KeyxOpcode.KEYX_INIT) {
      if (this.scheduler.transmitting || this.turnaroundPending || this.isSubmittingTx) {
        return;
      }
      const requireConfirm = this.peerCodeLoaded;
      const accepted = await this.cryptoClient.keyxAccept(
        keyxPayload,
        requireConfirm ? { requireConfirm: true } : { allowOverwrite: false },
      );
      if (this.isStaleSession(epoch)) return;

      const sasCode = accepted.sasCode ?? '';
      const sasSuffix = sasCode ? ` | SAS ${sasCode}` : '';

      if (accepted.pendingConfirm) {
        this.pendingKeyxConfirm = {
          peerCode: accepted.peerCode,
          sasCode,
          kind: 'init',
        };
        this.updateKeyxConfirmBanner();
        this.keyVaultSheet.setKeyxSasDisplay(null, {
          peerCode: accepted.peerCode,
          sasCode,
        });
      } else {
        this.pendingKeyxConfirm = null;
        this.updateKeyxConfirmBanner();
        this.activePeerCode = accepted.peerCode;
        this.peerCodeLoaded = true;
        this.keyVaultSheet.setActivePeerCodeDisplay(accepted.peerCode);
        this.keyVaultSheet.setKeyxSasDisplay(sasCode || null, null);
        this.composerBar.setPeerCodeReady(true);
        this.syncKeyIndicator();
        await this.unlockPendingPayloads(epoch);
        if (this.isStaleSession(epoch)) return;
      }

      if (this.importingAudioFile) {
        this.setStatus(
          accepted.pendingConfirm
            ? `KEYX_INIT from file${sasSuffix} — confirm to replace active peer code`
            : `Peer key synced from file: ${accepted.peerCode}${sasSuffix}`,
          accepted.pendingConfirm ? 'warn' : 'ok',
        );
        return;
      }

      const replyFrame = buildKeyxPacket(msgId, accepted.packet);
      const sessionSignal = this.sessionAbortController.signal;
      const executeReply = async () => {
        if (!(await this.waitHalfDuplexTurnaround(undefined, epoch, sessionSignal))) return;
        if (this.isStaleSession(epoch) || this.isTxBusy()) return;
        this.isSubmittingTx = true;
        let res: TxTransmissionResult;
        try {
          res = await this.runSchedulerTransmit(
            [replyFrame],
            undefined,
            undefined,
            epoch,
            sessionSignal,
          );
        } finally {
          this.isSubmittingTx = false;
          this.composerBar.setTransmitting(false);
        }
        if (this.isStaleSession(epoch)) return;
        if (res.status !== 'completed') {
          this.setStatus('KEYX_REPLY transmission cancelled', 'warn');
          return;
        }
        if (accepted.pendingConfirm) {
          this.setStatus(
            `KEYX_REPLY sent${sasSuffix} — confirm to replace active peer code`,
            'warn',
          );
        } else if (this.peerCodeLoaded) {
          this.setStatus(`Peer key synced: ${accepted.peerCode}${sasSuffix}`, 'ok');
        }
      };

      if (this.txCaptureHook) {
        await executeReply();
      } else {
        void executeReply().catch((err) => {
          if (!this.isStaleSession(epoch) && !(err instanceof SchedulerAbortError)) {
            this.setStatus(
              err instanceof Error ? err.message : 'KEYX_REPLY transmission failed',
              'clip',
            );
          }
        });
      }
    } else if (opcode === KeyxOpcode.KEYX_REPLY) {
      const requireConfirm = this.peerCodeLoaded;
      const completed = await this.cryptoClient.keyxComplete(
        keyxPayload,
        requireConfirm ? { requireConfirm: true } : { allowOverwrite: false },
      );
      if (this.isStaleSession(epoch)) return;

      const sasCode = completed.sasCode ?? '';
      const sasSuffix = sasCode ? ` | SAS ${sasCode}` : '';

      if (completed.pendingConfirm) {
        this.pendingKeyxConfirm = {
          peerCode: completed.peerCode,
          sasCode,
          kind: 'reply',
        };
        this.updateKeyxConfirmBanner();
        this.keyVaultSheet.setKeyxSasDisplay(null, {
          peerCode: completed.peerCode,
          sasCode,
        });
        this.setStatus(
          `KEYX_REPLY received${sasSuffix} — confirm to replace active peer code`,
          'warn',
        );
      } else {
        this.pendingKeyxConfirm = null;
        this.updateKeyxConfirmBanner();
        this.activePeerCode = completed.peerCode;
        this.peerCodeLoaded = true;
        this.keyVaultSheet.setActivePeerCodeDisplay(completed.peerCode);
        this.keyVaultSheet.setKeyxSasDisplay(sasCode || null, null);
        this.composerBar.setPeerCodeReady(true);
        this.syncKeyIndicator();
        await this.unlockPendingPayloads(epoch);
        if (this.isStaleSession(epoch)) return;
        this.setStatus(`Key handshake complete: ${completed.peerCode}${sasSuffix}`, 'ok');
      }
    } else if (opcode === KeyxOpcode.KEYX_WRAP) {
      this.pendingKeyxWraps.set(msgId, keyxPayload);
      const outcome = await this.tryUnwrapKeyx(msgId, keyxPayload, true, epoch);
      if (this.isStaleSession(epoch)) return;
      if (outcome === 'missing-channel-key') {
        this.setStatus(
          'Channel public key missing in build; cannot unwrap v1 KEYX_WRAP',
          'clip',
        );
      } else if (outcome === 'locked') {
        this.setStatus('PIN-wrapped key received (enter Channel PIN)', 'warn');
      }
    }
  }

  private async tryUnwrapKeyx(
    msgId: number,
    wrapPacket: Uint8Array,
    unlockAfter = true,
    epoch: number = this.sessionEpoch,
  ): Promise<'unwrapped' | 'locked' | 'missing-channel-key'> {
    if (this.isStaleSession(epoch)) return 'locked';
    let missingChannelKey = false;

    if (this.channelPin.length >= 4) {
      try {
        const { peerCode } = await this.cryptoClient.keyxUnwrapPin(
          wrapPacket,
          this.channelPin,
          msgId,
          true,
          this.hasValidMasterPublicKey() ? this.masterPublicKeyHex : undefined,
        );
        if (this.isStaleSession(epoch)) return 'locked';
        this.pendingKeyxWraps.delete(msgId);
        this.pendingKeyxConfirm = null;
        this.updateKeyxConfirmBanner();
        this.activePeerCode = peerCode;
        this.peerCodeLoaded = true;
        this.keyVaultSheet.setActivePeerCodeDisplay(peerCode);
        this.composerBar.setPeerCodeReady(true);
        this.syncKeyIndicator();
        if (unlockAfter) {
          await this.unlockPendingPayloads(epoch);
          if (this.isStaleSession(epoch)) return 'locked';
        }
        this.setStatus(`Received encryption code: ${peerCode}`, 'ok');
        return 'unwrapped';
      } catch (err) {
        if (
          err instanceof WorkerRpcError &&
          err.code === 'INVALID_BLOB' &&
          err.message.includes('public key is required')
        ) {
          missingChannelKey = true;
        }
      }
    }
    if (this.masterUnlocked) {
      try {
        const { peerCode } = await this.cryptoClient.keyxUnwrapMaster(wrapPacket, msgId, true);
        if (this.isStaleSession(epoch)) return 'locked';
        this.pendingKeyxWraps.delete(msgId);
        this.pendingKeyxConfirm = null;
        this.updateKeyxConfirmBanner();
        this.activePeerCode = peerCode;
        this.peerCodeLoaded = true;
        this.keyVaultSheet.setActivePeerCodeDisplay(peerCode);
        this.composerBar.setPeerCodeReady(true);
        this.syncKeyIndicator();
        if (unlockAfter) {
          await this.unlockPendingPayloads(epoch);
          if (this.isStaleSession(epoch)) return 'locked';
        }
        this.setStatus(`Received encryption code: ${peerCode}`, 'ok');
        return 'unwrapped';
      } catch {
        // Ignore invalid wrap
      }
    }
    return missingChannelKey ? 'missing-channel-key' : 'locked';
  }

  private async tryDecryptCandidates(
    msgId: number,
    totalChunks: number,
    candidates: readonly Uint8Array[],
    epoch: number = this.sessionEpoch,
  ): Promise<{
    readonly unlocked: boolean;
    readonly failureReason: 'none' | 'no-key' | 'invalid-code' | 'auth-failed' | 'missing-channel-key';
  }> {
    if (this.isStaleSession(epoch)) {
      return { unlocked: false, failureReason: 'no-key' };
    }
    if (!this.peerCodeLoaded && !this.masterUnlocked) {
      return { unlocked: false, failureReason: 'no-key' };
    }

    let sawAuthFailed = false;
    let sawMissingChannelKey = false;
    const masterPubOrUndef = this.hasValidMasterPublicKey() ? this.masterPublicKeyHex : undefined;

    for (const blob of candidates) {
      if (this.isStaleSession(epoch)) {
        return { unlocked: false, failureReason: 'no-key' };
      }
      let plaintext: Uint8Array | null = null;
      let unlockedBy: UnlockSource = 'peer';

      if (this.peerCodeLoaded) {
        try {
          const res = await this.cryptoClient.decryptPeer(
            blob,
            msgId,
            totalChunks,
            undefined,
            masterPubOrUndef,
          );
          if (this.isStaleSession(epoch)) {
            return { unlocked: false, failureReason: 'no-key' };
          }
          plaintext = res.plaintext;
          unlockedBy = 'peer';
        } catch (err) {
          plaintext = null;
          if (err instanceof WorkerRpcError) {
            if (err.code === 'AUTHENTICATION_FAILED') {
              sawAuthFailed = true;
            } else if (err.code === 'INVALID_BLOB' && err.message.includes('public key is required')) {
              sawMissingChannelKey = true;
            }
          }
        }
      }

      if (!plaintext && this.masterUnlocked) {
        try {
          const res = await this.cryptoClient.decryptMaster(blob, msgId, totalChunks);
          if (this.isStaleSession(epoch)) {
            return { unlocked: false, failureReason: 'no-key' };
          }
          plaintext = res.plaintext;
          unlockedBy = 'fallback';
        } catch (err) {
          plaintext = null;
          if (err instanceof WorkerRpcError && err.code === 'AUTHENTICATION_FAILED') {
            sawAuthFailed = true;
          }
        }
      }

      if (plaintext) {
        try {
          const message = await decodeEnvelope(plaintext);
          if (this.isStaleSession(epoch)) {
            return { unlocked: false, failureReason: 'no-key' };
          }
          this.messageList.addDecryptedMessage({
            msgId,
            totalChunks,
            direction: 'rx',
            unlockedBy,
            message,
            receivedAtMs: Date.now(),
          });
          this.recordChat({ direction: 'in', transport: 'encrypted', message, locked: false });
          return { unlocked: true, failureReason: 'none' };
        } catch {
          // Malformed envelope
        }
      }
    }
    return {
      unlocked: false,
      failureReason: sawMissingChannelKey
        ? 'missing-channel-key'
        : sawAuthFailed
          ? 'auth-failed'
          : 'invalid-code',
    };
  }

  private async unlockPendingPayloads(epoch: number = this.sessionEpoch): Promise<void> {
    if (this.isStaleSession(epoch)) return;
    for (const [msgId, wrap] of Array.from(this.pendingKeyxWraps.entries())) {
      if (this.isStaleSession(epoch)) return;
      await this.tryUnwrapKeyx(msgId, wrap, false, epoch);
    }
    for (const locked of this.messageList.getLockedEntries()) {
      if (this.isStaleSession(epoch)) return;
      await this.tryDecryptCandidates(locked.msgId, locked.totalChunks, locked.candidates, epoch);
    }
    for (const [msgId, totalChunks] of Array.from(this.heldAuthFailedMessages.entries())) {
      if (this.isStaleSession(epoch)) return;
      const candidates = this.reassembler.assembleCandidateVariants(msgId, 32);
      if (candidates.length === 0) {
        this.heldAuthFailedMessages.delete(msgId);
        continue;
      }
      const outcome = await this.tryDecryptCandidates(msgId, totalChunks, candidates, epoch);
      if (this.isStaleSession(epoch)) return;
      if (outcome.unlocked) {
        this.reassembler.delete(msgId);
        this.heldAuthFailedMessages.delete(msgId);
      }
    }
  }

  /**
   * Optional raw PCM loopback bridge for deterministic audio-layer E2E verification
   * (zero cryptographic or protocol bypasses: feeds real PCM through dsp.worker.ts).
   */
  createLoopbackBridge(): AppLoopbackBridge {
    return {
      injectRxPcm: async (samples: Float32Array) => {
        this.enqueueRxSamples(samples);
        await this.rxDecodeQueue;
      },
      flushRx: async () => {
        const epoch = this.sessionEpoch;
        this.rxDecodeQueue = this.rxDecodeQueue
          .catch(() => undefined)
          .then(async () => {
            if (this.isStaleSession(epoch)) return;
            await this.ensureDspReady(this.dspSampleRate);
            if (this.isStaleSession(epoch)) return;
            const { frames, decodedProfiles } = await this.dspClient.flushRx(400);
            for (let i = 0; i < frames.length; i++) {
              if (this.isStaleSession(epoch)) return;
              await this.handleDecodedRawFrame(frames[i]!, decodedProfiles?.[i], epoch);
            }
          });
        await this.rxDecodeQueue;
      },
      getStatus: () => ({
        peerCodeLoaded: this.peerCodeLoaded,
        masterUnlocked: this.masterUnlocked,
        activeProfileId: this.settings.profileId,
        sampleRate: this.dspSampleRate,
      }),
      setTxCaptureHook: (hook) => {
        this.txCaptureHook = hook;
      },
    };
  }

  async sendAckForMessage(
    msgId: number,
    totalChunks: number,
    withTurnaround = true,
    epoch: number = this.sessionEpoch,
    sessionSignal: AbortSignal = this.sessionAbortController.signal,
  ): Promise<void> {
    if (this.isStaleSession(epoch)) return;
    if (withTurnaround && !this.txCaptureHook) {
      if (!(await this.waitHalfDuplexTurnaround(undefined, epoch, sessionSignal))) return;
    }
    if (this.isStaleSession(epoch) || this.isTxBusy()) return;
    const frame = buildAckPacket(msgId, totalChunks);
    this.isSubmittingTx = true;
    try {
      await this.runSchedulerTransmit([frame], undefined, undefined, epoch, sessionSignal);
    } finally {
      this.isSubmittingTx = false;
      this.composerBar.setTransmitting(false);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sessionEpoch += 1;
    this.sessionAbortController.abort();
    this.cancelPendingTurnaround();
    this.scheduler.cancel();
    window.removeEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onDocumentVisibilityChange);
    }
    this.vuCanvas.stop();
    this.composerBar.dispose();
    this.messageList.clearAll();
    this.keyVaultSheet.destroy();
    this.radioSettingsSheet.destroy();
    this.cryptoClient.dispose();
    this.dspClient.dispose();
    void this.audioEngine.dispose();
  }
}
