import {
  PHOTO_BUDGET_BYTES,
  PhotoBudgetTier,
  compressImageForRadio,
  type CompressedImageResult,
} from '../media/image-compressor.js';
import {
  CRYPTO_OVERHEAD_BYTES,
  MAX_PLAINTEXT_ENVELOPE_SIZE,
  RadioProfileId,
  getMaxChunkDataForProfile,
} from '../protocol/constants.js';
import {
  ENVELOPE_HEADER_SIZE,
  ENVELOPE_IMAGE_HEADER_SIZE,
} from '../protocol/envelope.js';
import {
  buildChunkFrameLengths,
  computeParityChunkCount,
  estimateTransmissionDuration,
  type FecParityMode,
  type TxTimingOptions,
} from '../audio/tx-time-estimator.js';
import { PHOTO_MODE_SPECS, PhotoModeSheet } from './photo-mode-sheet.js';
import { checkOutgoingDraft } from './composer-rules.js';
import { createTacticalIcon } from './tactical-icons.js';

export interface ComposerPayload {
  readonly text: string;
  readonly image: CompressedImageResult | null;
}

export interface ComposerBarCallbacks {
  readonly onTransmit: (payload: ComposerPayload) => void;
  readonly onAbort: () => void;
  readonly onStatusMessage: (text: string, state?: 'ok' | 'warn' | 'clip') => void;
}

export interface ComposerBarMountOptions {
  readonly sheetHost?: HTMLElement;
  readonly chromeEl?: HTMLElement | null;
  /** 'chat' hides the photo byte-budget row and B/W switch for a cleaner conversation screen. */
  readonly variant?: 'main' | 'chat';
  /** Shows a Chat button next to Transmit. Omitted on the chat composer itself. */
  readonly onOpenChat?: () => void;
}

export class ComposerBar {
  readonly element: HTMLElement;
  private readonly callbacks: ComposerBarCallbacks;
  private readonly textarea: HTMLTextAreaElement;
  private readonly fileInput: HTMLInputElement;
  private readonly photoBtn: HTMLButtonElement;
  private readonly graySwitchBtn: HTMLButtonElement;
  private readonly previewBox: HTMLElement;
  private readonly previewImg: HTMLImageElement;
  private readonly previewMeta: HTMLElement;
  private readonly removeImgBtn: HTMLButtonElement;
  private readonly estimateEl: HTMLElement;
  private readonly transmitBtn: HTMLButtonElement;
  private readonly abortBtn: HTMLButtonElement;
  private readonly chatBtn: HTMLButtonElement;
  /** Quality tiers; shown only while a photo is attached (the Photo button asks first). */
  private readonly budgetRow: HTMLElement;
  private readonly isChat: boolean;
  private readonly photoModeSheet: PhotoModeSheet;
  private readonly budgetButtons: ReadonlyArray<{
    readonly tier: PhotoBudgetTier;
    readonly button: HTMLButtonElement;
  }>;

  private grayscale = false;
  private budgetTier: PhotoBudgetTier = PhotoBudgetTier.DETAIL;
  private sourceFile: File | null = null;
  private compressedImage: CompressedImageResult | null = null;
  private previewBlobUrl: string | null = null;
  private profileId: RadioProfileId = RadioProfileId.AUDIBLE_NORMAL_BANDPASS;
  private timingOptions: TxTimingOptions = {};
  private fecParity: FecParityMode = 'off';
  private transmitting = false;
  private txStatusPrefix = '';
  private txEtaDeadlineMs = 0;
  private txEtaTimer: ReturnType<typeof setInterval> | null = null;
  private hasPeerCode = false;
  private autoRotate = false;
  private compressionSeq = 0;
  private disposed = false;

  constructor(
    container: HTMLElement,
    callbacks: ComposerBarCallbacks,
    mountOptions?: ComposerBarMountOptions,
  ) {
    this.element = container;
    this.callbacks = callbacks;
    this.element.innerHTML = '';

    // Attachment preview row (hidden when empty)
    this.previewBox = document.createElement('div');
    this.previewBox.className = 'attachment-preview';
    this.previewBox.hidden = true;

    this.previewImg = document.createElement('img');
    this.previewImg.className = 'attachment-thumb';
    this.previewImg.alt = 'Compressed radio image preview';

    this.previewMeta = document.createElement('div');
    this.previewMeta.className = 'attachment-meta';

    this.removeImgBtn = document.createElement('button');
    this.removeImgBtn.type = 'button';
    this.removeImgBtn.className = 'btn btn-compact btn-danger';
    this.removeImgBtn.textContent = 'Drop';
    this.removeImgBtn.setAttribute('aria-label', 'Remove attached photo');

    this.previewBox.append(this.previewImg, this.previewMeta, this.removeImgBtn);

    // Input row
    const inputRow = document.createElement('div');
    inputRow.className = 'composer-input-row';

    this.textarea = document.createElement('textarea');
    this.textarea.className = 'textarea-field';
    this.textarea.rows = 1;
    this.textarea.placeholder = 'Type a message';
    this.textarea.setAttribute('aria-label', 'Message text');

    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = 'image/*';
    this.fileInput.hidden = true;
    this.fileInput.setAttribute('aria-label', 'Attach photo');

    this.photoBtn = document.createElement('button');
    this.photoBtn.type = 'button';
    this.photoBtn.className = 'btn btn-compact';
    this.photoBtn.append(createTacticalIcon('photo'), 'Photo');
    this.photoBtn.setAttribute('aria-label', 'Choose photo and compression mode');

    this.graySwitchBtn = document.createElement('button');
    this.graySwitchBtn.type = 'button';
    this.graySwitchBtn.className = 'btn btn-compact btn-switch';
    this.graySwitchBtn.setAttribute('role', 'switch');
    this.graySwitchBtn.setAttribute('aria-checked', 'false');
    this.graySwitchBtn.setAttribute('aria-label', 'Toggle grayscale image compression');
    this.graySwitchBtn.append(createTacticalIcon('contrast'), 'B/W');

    inputRow.append(this.textarea, this.fileInput, this.photoBtn, this.graySwitchBtn);

    // Photo byte-budget tier selector (3 tactile modes: Extreme, Normal, Original)
    const budgetRow = document.createElement('div');
    this.budgetRow = budgetRow;
    budgetRow.className = 'photo-budget-row';
    budgetRow.setAttribute('role', 'group');
    budgetRow.setAttribute('aria-label', 'Photo byte budget');

    this.budgetButtons = PHOTO_MODE_SPECS.map((spec) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'budget-btn';
      btn.dataset['budgetTier'] = spec.tier;
      btn.setAttribute('aria-pressed', String(spec.tier === this.budgetTier));
      btn.setAttribute('aria-label', `${spec.inlineLabel} ${spec.capLabel}`);

      const nameSpan = document.createElement('span');
      nameSpan.className = 'budget-name';
      nameSpan.textContent = spec.inlineLabel;

      const capSpan = document.createElement('span');
      capSpan.className = 'budget-cap';
      capSpan.textContent = spec.capLabel;

      btn.append(nameSpan, capSpan);
      budgetRow.append(btn);
      return { tier: spec.tier, button: btn };
    });

    // Modal sheet opened by clicking Photo so users choose Extreme / Normal / Original
    // synchronously inside the same gesture that opens the OS photo selector.
    const sheetHost = mountOptions?.sheetHost ?? document.body;
    const chromeEl = mountOptions?.chromeEl ?? null;
    this.photoModeSheet = new PhotoModeSheet(sheetHost, chromeEl, {
      onPickTier: (tier) => {
        this.setPhotoBudgetTier(tier);
        this.fileInput.value = '';
        this.fileInput.click();
      },
    });

    // CTA row
    const ctaRow = document.createElement('div');
    ctaRow.className = 'composer-cta-row';

    this.estimateEl = document.createElement('div');
    this.estimateEl.className = 'tx-estimate';

    const ctaGroup = document.createElement('div');
    ctaGroup.className = 'tx-cta-group';

    this.abortBtn = document.createElement('button');
    this.abortBtn.type = 'button';
    this.abortBtn.className = 'btn btn-danger';
    this.abortBtn.append(createTacticalIcon('abort'), 'Abort');
    this.abortBtn.hidden = true;

    this.chatBtn = document.createElement('button');
    this.chatBtn.type = 'button';
    this.chatBtn.className = 'btn btn-compact';
    this.chatBtn.textContent = 'Chat';
    this.chatBtn.dataset['chatOpen'] = 'true';
    this.chatBtn.setAttribute('aria-label', 'Open chat');
    this.chatBtn.hidden = mountOptions?.variant === 'chat' || !mountOptions?.onOpenChat;
    this.chatBtn.addEventListener('click', () => mountOptions?.onOpenChat?.());

    this.transmitBtn = document.createElement('button');
    this.transmitBtn.type = 'button';
    this.transmitBtn.className = 'btn btn-primary';
    this.transmitBtn.dataset['primaryCta'] = 'true';
    this.transmitBtn.append(createTacticalIcon('ptt'), 'Transmit');

    ctaGroup.append(this.abortBtn, this.chatBtn, this.transmitBtn);
    ctaRow.append(this.estimateEl, ctaGroup);

    const isChat = mountOptions?.variant === 'chat';
    this.isChat = isChat;
    budgetRow.hidden = true;
    this.graySwitchBtn.hidden = true;

    this.element.append(this.previewBox, budgetRow, inputRow, ctaRow);
    this.bindEvents();
    this.refreshEstimate();
  }

  private bindEvents(): void {
    this.textarea.addEventListener('input', () => {
      this.refreshEstimate();
    });

    this.photoBtn.addEventListener('click', () => {
      this.photoModeSheet.open(this.budgetTier);
    });

    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (!file) return;
      this.sourceFile = file;
      void this.recompressSelectedFile();
    });

    this.graySwitchBtn.addEventListener('click', () => {
      this.grayscale = !this.grayscale;
      this.graySwitchBtn.setAttribute('aria-checked', String(this.grayscale));
      if (this.sourceFile) {
        void this.recompressSelectedFile();
      }
    });

    for (const entry of this.budgetButtons) {
      entry.button.addEventListener('click', () => {
        this.setPhotoBudgetTier(entry.tier);
      });
    }

    this.removeImgBtn.addEventListener('click', () => {
      this.clearAttachment();
    });

    this.transmitBtn.addEventListener('click', () => {
      if (this.transmitting) return;
      // The encryption-code check moved to the app: the user now chooses plaintext or encrypted first.
      const text = this.textarea.value.trim();
      const check = checkOutgoingDraft({ text, hasImage: this.compressedImage !== null });
      if (!check.ok) {
        this.callbacks.onStatusMessage(check.message, 'warn');
        return;
      }
      this.callbacks.onTransmit({ text, image: this.compressedImage });
    });

    this.abortBtn.addEventListener('click', () => {
      this.callbacks.onAbort();
    });
  }

  setPhotoBudgetTier(tier: PhotoBudgetTier): void {
    this.budgetTier = tier;
    for (const entry of this.budgetButtons) {
      entry.button.setAttribute('aria-pressed', String(entry.tier === tier));
    }
    this.photoModeSheet.setActiveTier(tier);
    if (this.sourceFile) {
      void this.recompressSelectedFile();
    }
  }

  getPhotoBudgetTier(): PhotoBudgetTier {
    return this.budgetTier;
  }

  private async recompressSelectedFile(): Promise<void> {
    const file = this.sourceFile;
    if (!file) return;
    const seq = ++this.compressionSeq;
    const maxTargetBytes = PHOTO_BUDGET_BYTES[this.budgetTier];
    const preserveOriginalSize = this.budgetTier === PhotoBudgetTier.ORIGINAL;
    const grayscale = this.grayscale;
    try {
      this.callbacks.onStatusMessage('Preparing photo for radio...', 'warn');
      const result = await compressImageForRadio(file, {
        grayscale,
        maxTargetBytes,
        preserveOriginalSize,
      });
      if (this.disposed || seq !== this.compressionSeq) return;
      this.compressedImage = result;

      if (this.previewBlobUrl) {
        URL.revokeObjectURL(this.previewBlobUrl);
      }
      const mime = result.codec.startsWith('WEBP') ? 'image/webp' : 'image/jpeg';
      const copy = new Uint8Array(result.bytes.length);
      copy.set(result.bytes);
      this.previewBlobUrl = URL.createObjectURL(new Blob([copy], { type: mime }));
      this.previewImg.src = this.previewBlobUrl;
      const modeLabel =
        PHOTO_MODE_SPECS.find((spec) => spec.tier === this.budgetTier)?.inlineLabel ?? this.budgetTier;
      this.previewMeta.textContent = `${modeLabel} | ${result.width}x${result.height} ${result.codec} | ${result.byteLength} B`;
      this.previewBox.hidden = false;
      this.budgetRow.hidden = this.isChat;
      this.graySwitchBtn.hidden = this.isChat;
      const turboHint =
        result.byteLength > 4_000 && this.profileId !== RadioProfileId.TURBO_OFDM
          ? ' | Turbo OFDM recommended'
          : '';
      this.callbacks.onStatusMessage(`Photo ready (${result.byteLength} B)${turboHint}`, 'ok');
      this.refreshEstimate();
    } catch (err) {
      if (this.disposed || seq !== this.compressionSeq) return;
      this.clearAttachment();
      this.callbacks.onStatusMessage(
        err instanceof Error ? err.message : 'Image compression failed',
        'clip',
      );
    }
  }

  clearAttachment(): void {
    this.compressionSeq++;
    this.sourceFile = null;
    this.compressedImage = null;
    this.fileInput.value = '';
    if (this.previewBlobUrl) {
      URL.revokeObjectURL(this.previewBlobUrl);
      this.previewBlobUrl = null;
    }
    this.previewImg.removeAttribute('src');
    this.previewBox.hidden = true;
    this.budgetRow.hidden = true;
    this.graySwitchBtn.hidden = true;
    this.refreshEstimate();
  }

  clearAfterTransmit(): void {
    this.textarea.value = '';
    this.clearAttachment();
  }

  clearDraft(): void {
    this.clearAfterTransmit();
  }

  setRadioConfig(
    profileId: RadioProfileId,
    timingOptions: TxTimingOptions,
    fecParity: FecParityMode = this.fecParity,
  ): void {
    this.profileId = profileId;
    this.timingOptions = timingOptions;
    this.fecParity = fecParity;
    this.refreshEstimate();
  }

  setPeerCodeReady(ready: boolean): void {
    this.hasPeerCode = ready;
    this.refreshEstimate();
  }

  setAutoRotateEnabled(enabled: boolean): void {
    this.autoRotate = enabled;
    this.refreshEstimate();
  }

  private renderTxStatusLine(): void {
    if (!this.transmitting) return;
    if (this.txEtaDeadlineMs > 0) {
      const remSec = Math.max(0, (this.txEtaDeadlineMs - Date.now()) / 1000);
      this.estimateEl.textContent = this.txStatusPrefix
        ? `${this.txStatusPrefix} | ETA ${remSec.toFixed(1)}s`
        : `TX ETA ${remSec.toFixed(1)}s`;
      return;
    }
    if (this.txStatusPrefix) {
      this.estimateEl.textContent = this.txStatusPrefix;
    }
  }

  private stopTxEtaTimer(): void {
    if (this.txEtaTimer !== null) {
      clearInterval(this.txEtaTimer);
      this.txEtaTimer = null;
    }
  }

  setTransmitting(active: boolean, statusLabel?: string, remainingEtaMs?: number): void {
    const wasAbortFocused = !active && document.activeElement === this.abortBtn;
    const wasTransmitFocused = active && document.activeElement === this.transmitBtn;
    this.transmitting = active;
    this.transmitBtn.disabled = active;
    this.transmitBtn.setAttribute('aria-disabled', String(active));
    this.abortBtn.hidden = !active;
    if (wasTransmitFocused) {
      this.abortBtn.focus({ preventScroll: true });
    } else if (wasAbortFocused) {
      this.transmitBtn.focus({ preventScroll: true });
    }
    if (!active) {
      this.stopTxEtaTimer();
      this.txStatusPrefix = '';
      this.txEtaDeadlineMs = 0;
      if (statusLabel) {
        this.estimateEl.textContent = statusLabel;
      } else {
        this.refreshEstimate();
      }
      return;
    }

    if (statusLabel !== undefined) {
      this.txStatusPrefix = statusLabel;
    }
    if (remainingEtaMs !== undefined && Number.isFinite(remainingEtaMs)) {
      this.txEtaDeadlineMs = Date.now() + Math.max(0, remainingEtaMs);
      if (this.txEtaTimer === null) {
        this.txEtaTimer = setInterval(() => {
          this.renderTxStatusLine();
        }, 250);
      }
    }
    this.renderTxStatusLine();
  }

  refreshEstimate(): void {
    if (this.transmitting) return;
    const textBytes = new TextEncoder().encode(this.textarea.value.trim()).length;
    const imgBytes = this.compressedImage?.byteLength ?? 0;

    if (textBytes === 0 && imgBytes === 0) {
      this.estimateEl.textContent =
        this.hasPeerCode || this.autoRotate
          ? 'Code set. Sends are encrypted.'
          : 'No code yet. Tap Keys for privacy.';
      return;
    }

    const envelopeHeader = imgBytes > 0 ? ENVELOPE_IMAGE_HEADER_SIZE : ENVELOPE_HEADER_SIZE;
    const plainLen = envelopeHeader + textBytes + imgBytes;
    if (plainLen > MAX_PLAINTEXT_ENVELOPE_SIZE) {
      this.estimateEl.textContent = `Payload ${plainLen} B exceeds ${MAX_PLAINTEXT_ENVELOPE_SIZE} B limit`;
      return;
    }

    const blobLen = plainLen + CRYPTO_OVERHEAD_BYTES;
    const maxChunkData = getMaxChunkDataForProfile(this.profileId);
    const parityCount = computeParityChunkCount(blobLen, this.fecParity, maxChunkData);
    const chunkLengths = buildChunkFrameLengths(blobLen, parityCount, maxChunkData);
    const chunkCount = chunkLengths.length;

    const est = estimateTransmissionDuration(chunkLengths, this.profileId, this.timingOptions);
    const secs = (est.totalDurationMs / 1000).toFixed(1);
    const totNote = est.totBreaksCount > 0 ? ` (${est.totBreaksCount} TOT pause)` : '';
    const fecNote = parityCount > 0 ? ` (+${parityCount} FEC)` : '';
    this.estimateEl.textContent = `${blobLen} B | ${chunkCount} ch${fecNote} | ~${secs}s${totNote}`;
  }

  dispose(): void {
    this.disposed = true;
    this.compressionSeq++;
    this.stopTxEtaTimer();
    this.photoModeSheet.destroy();
    if (this.previewBlobUrl) {
      URL.revokeObjectURL(this.previewBlobUrl);
      this.previewBlobUrl = null;
    }
  }
}

/**
 * Fans state updates out to several composers (main screen and chat screen) so the app keeps
 * one set of calls. Each composer keeps its own draft.
 */
export class ComposerGroup {
  private readonly listComposers: () => readonly ComposerBar[];

  /** `list` is read on every call, so composers created later (the chat screen) are included. */
  constructor(list: () => readonly ComposerBar[]) {
    this.listComposers = list;
  }

  private get composers(): readonly ComposerBar[] {
    return this.listComposers();
  }

  setTransmitting(...args: Parameters<ComposerBar['setTransmitting']>): void {
    for (const c of this.composers) c.setTransmitting(...args);
  }

  setPeerCodeReady(ready: boolean): void {
    for (const c of this.composers) c.setPeerCodeReady(ready);
  }

  setAutoRotateEnabled(enabled: boolean): void {
    for (const c of this.composers) c.setAutoRotateEnabled(enabled);
  }

  setRadioConfig(...args: Parameters<ComposerBar['setRadioConfig']>): void {
    for (const c of this.composers) c.setRadioConfig(...args);
  }

  refreshEstimate(): void {
    for (const c of this.composers) c.refreshEstimate();
  }

  clearAfterTransmit(): void {
    for (const c of this.composers) c.clearAfterTransmit();
  }

  clearDraft(): void {
    for (const c of this.composers) c.clearDraft();
  }

  dispose(): void {
    for (const c of this.composers) c.dispose();
  }
}
