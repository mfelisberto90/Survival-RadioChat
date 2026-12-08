import { ImageFormat, type PlaintextMessage } from '../protocol/envelope.js';
import type { ReassemblyProgress } from '../protocol/reassembler.js';

export type UnlockSource = 'tx-local' | 'peer' | 'fallback' | 'plain';
export type TxCardStatus = 'sending' | 'sent' | 'cancelled' | 'failed';

export interface DecryptedFeedEntry {
  readonly kind: 'decrypted';
  readonly msgId: number;
  readonly totalChunks: number;
  readonly direction: 'tx' | 'rx';
  readonly unlockedBy: UnlockSource;
  /** 'plain' messages were sent without encryption and are shown with a warning badge. */
  readonly transport?: 'encrypted' | 'plain';
  readonly txStatus?: TxCardStatus;
  readonly message: PlaintextMessage;
  readonly receivedAtMs: number;
}

export interface LockedFeedEntry {
  readonly kind: 'locked';
  readonly msgId: number;
  readonly totalChunks: number;
  readonly candidates: readonly Uint8Array[];
  readonly receivedAtMs: number;
}

export type FeedEntry = DecryptedFeedEntry | LockedFeedEntry;

export interface MessageListCallbacks {
  readonly onRequestNack: (msgId: number, totalChunks: number, missingIndices: readonly number[]) => void;
  readonly onOpenKeyVault: () => void;
  readonly onRetransmitTx?: (msgId: number) => void;
  readonly onExportWav?: (msgId: number) => void;
}

interface RxProgressSlot {
  progress: ReassemblyProgress;
  readonly card: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly etaEl: HTMLElement;
  readonly progressEl: HTMLProgressElement;
  readonly bitmapEl: HTMLElement;
  readonly actionsEl: HTMLElement;
  readonly nackBtn: HTMLButtonElement;
  etaDeadlineMs: number;
}

function entryKey(direction: 'tx' | 'rx', msgId: number): string {
  return `${direction}:${msgId}`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}Z`;
}

function formatMsgIdHex(msgId: number): string {
  return `0x${msgId.toString(16).toUpperCase().padStart(4, '0')}`;
}

function applyTxBadge(badge: HTMLElement, txStatus: TxCardStatus | undefined): void {
  if (txStatus === 'sending') {
    badge.dataset['tone'] = 'sending';
    badge.textContent = 'TX Sending...';
  } else if (txStatus === 'cancelled') {
    badge.dataset['tone'] = 'locked';
    badge.textContent = 'TX Cancelled';
  } else if (txStatus === 'failed') {
    badge.dataset['tone'] = 'locked';
    badge.textContent = 'TX Failed';
  } else {
    badge.dataset['tone'] = 'tx';
    badge.textContent = 'TX Encrypted';
  }
}

export class MessageList {
  readonly element: HTMLElement;
  private readonly callbacks: MessageListCallbacks;
  private readonly emptyEl: HTMLElement;
  private readonly offlineNoteEl: HTMLElement;
  private readonly rxProgressMap = new Map<number, RxProgressSlot>();
  private rxEtaTimer: ReturnType<typeof setInterval> | null = null;
  private readonly entries = new Map<string, FeedEntry>();
  private readonly cardEls = new Map<string, HTMLElement>();
  private readonly cardBlobUrls = new Map<string, string>();
  private readonly retransmitAvailable = new Set<number>();

  constructor(container: HTMLElement, callbacks: MessageListCallbacks) {
    this.element = container;
    this.callbacks = callbacks;
    this.element.innerHTML = '';
    this.element.setAttribute('role', 'log');
    this.element.setAttribute('aria-live', 'polite');
    this.element.setAttribute('aria-relevant', 'additions text');
    this.element.setAttribute('aria-label', 'Message feed');

    const quickStart = buildQuickStart();
    this.emptyEl = quickStart.section;
    this.offlineNoteEl = quickStart.offlineNote;
    this.element.append(this.emptyEl);
  }

  /** Shows whether the app is saved on this device (quick-start subtitle). */
  setOfflineNote(text: string, state: string): void {
    this.offlineNoteEl.textContent = text;
    this.offlineNoteEl.dataset['offline'] = state;
  }

  private syncEmptyState(): void {
    const hasAny = this.entries.size > 0 || this.rxProgressMap.size > 0;
    this.emptyEl.hidden = hasAny;
  }

  private scrollToBottom(): void {
    this.element.scrollTop = this.element.scrollHeight;
  }

  private ensureRxEtaTimer(): void {
    if (this.rxProgressMap.size === 0) {
      if (this.rxEtaTimer !== null) {
        clearInterval(this.rxEtaTimer);
        this.rxEtaTimer = null;
      }
      return;
    }
    if (this.rxEtaTimer === null) {
      this.rxEtaTimer = setInterval(() => {
        const now = Date.now();
        for (const slot of this.rxProgressMap.values()) {
          if (slot.etaDeadlineMs > 0) {
            const rem = Math.max(0, (slot.etaDeadlineMs - now) / 1000);
            const prefix =
              slot.progress.missingIndices.length > 0
                ? `${slot.progress.missingIndices.length} missing`
                : 'Assembling';
            slot.etaEl.textContent = `${prefix} | ETA ~${rem.toFixed(1)}s`;
          }
        }
      }, 250);
    }
  }

  private createRxProgressSlot(progress: ReassemblyProgress, deadlineMs: number): RxProgressSlot {
    const card = document.createElement('article');
    card.className = 'rx-progress-card';
    card.dataset['rxProgressId'] = String(progress.msgId);

    const head = document.createElement('div');
    head.className = 'msg-head';

    const titleEl = document.createElement('span');
    titleEl.className = 'mono';

    const etaEl = document.createElement('span');
    etaEl.className = 'tabular-nums';
    head.append(titleEl, etaEl);

    const progressEl = document.createElement('progress');
    progressEl.className = 'progress-bar';
    progressEl.setAttribute('aria-label', `Reassembly progress for ${formatMsgIdHex(progress.msgId)}`);

    const bitmapEl = document.createElement('div');
    bitmapEl.className = 'chunk-bitmap';

    const actionsEl = document.createElement('div');
    actionsEl.className = 'msg-actions';

    const nackBtn = document.createElement('button');
    nackBtn.type = 'button';
    nackBtn.className = 'btn btn-compact';

    const slot: RxProgressSlot = {
      progress,
      card,
      titleEl,
      etaEl,
      progressEl,
      bitmapEl,
      actionsEl,
      nackBtn,
      etaDeadlineMs: deadlineMs,
    };

    nackBtn.addEventListener('click', () => {
      this.callbacks.onRequestNack(
        slot.progress.msgId,
        slot.progress.total,
        slot.progress.missingIndices,
      );
    });

    actionsEl.append(nackBtn);
    card.append(head, progressEl, bitmapEl, actionsEl);
    this.element.append(card);
    this.rxProgressMap.set(progress.msgId, slot);
    return slot;
  }

  updateRxProgress(progress: ReassemblyProgress, etaSec?: number): void {
    if (progress.complete) {
      this.removeRxProgress(progress.msgId);
      return;
    }

    const deadlineMs =
      etaSec !== undefined && Number.isFinite(etaSec) && etaSec > 0
        ? Date.now() + etaSec * 1000
        : 0;

    let slot = this.rxProgressMap.get(progress.msgId);
    if (!slot) {
      slot = this.createRxProgressSlot(progress, deadlineMs);
    } else {
      slot.progress = progress;
      if (deadlineMs > 0) {
        slot.etaDeadlineMs = deadlineMs;
      }
    }

    slot.titleEl.textContent = `RX ${formatMsgIdHex(progress.msgId)} | Chunk ${progress.received} of ${progress.total}`;

    const baseStatus =
      progress.missingIndices.length > 0
        ? `${progress.missingIndices.length} missing`
        : 'Assembling';
    if (slot.etaDeadlineMs > 0) {
      const rem = Math.max(0, (slot.etaDeadlineMs - Date.now()) / 1000);
      slot.etaEl.textContent = `${baseStatus} | ETA ~${rem.toFixed(1)}s`;
    } else {
      slot.etaEl.textContent = baseStatus;
    }

    slot.progressEl.max = progress.total;
    slot.progressEl.value = progress.received;

    const missingSet = new Set(progress.missingIndices);
    const bitLimit = Math.min(progress.total, 72);
    if (slot.bitmapEl.childElementCount !== bitLimit) {
      slot.bitmapEl.innerHTML = '';
      for (let i = 0; i < bitLimit; i++) {
        const bit = document.createElement('span');
        bit.className = 'chunk-bit';
        bit.dataset['done'] = String(!missingSet.has(i));
        slot.bitmapEl.append(bit);
      }
    } else {
      for (let i = 0; i < bitLimit; i++) {
        const bit = slot.bitmapEl.children[i] as HTMLElement;
        bit.dataset['done'] = String(!missingSet.has(i));
      }
    }

    if (progress.missingIndices.length > 0) {
      slot.actionsEl.hidden = false;
      slot.nackBtn.textContent = `Request missing (${progress.missingIndices.length})`;
    } else {
      slot.actionsEl.hidden = true;
    }

    this.ensureRxEtaTimer();
    this.syncEmptyState();
    this.scrollToBottom();
  }

  removeRxProgress(msgId: number): void {
    const slot = this.rxProgressMap.get(msgId);
    if (slot) {
      slot.card.remove();
      this.rxProgressMap.delete(msgId);
    }
    this.ensureRxEtaTimer();
    this.syncEmptyState();
  }

  addDecryptedMessage(
    entry: Omit<DecryptedFeedEntry, 'kind'>,
    allowRetransmit = false,
  ): void {
    if (entry.direction === 'rx') {
      this.removeRxProgress(entry.msgId);
    }
    if (allowRetransmit) {
      this.retransmitAvailable.add(entry.msgId);
    }
    const key = entryKey(entry.direction, entry.msgId);
    const full: DecryptedFeedEntry = { kind: 'decrypted', ...entry };
    this.entries.set(key, full);
    this.renderEntryCard(key, full);
  }

  updateTxStatus(msgId: number, txStatus: TxCardStatus): void {
    const key = entryKey('tx', msgId);
    const existing = this.entries.get(key);
    if (!existing || existing.kind !== 'decrypted') return;
    const updated: DecryptedFeedEntry = { ...existing, txStatus };
    this.entries.set(key, updated);
    const card = this.cardEls.get(key);
    const badge = card?.querySelector('.msg-badge');
    if (badge instanceof HTMLElement) {
      applyTxBadge(badge, txStatus);
    }
  }

  addLockedMessage(entry: Omit<LockedFeedEntry, 'kind'>): void {
    this.removeRxProgress(entry.msgId);
    const key = entryKey('rx', entry.msgId);
    const full: LockedFeedEntry = { kind: 'locked', ...entry };
    this.entries.set(key, full);
    this.renderEntryCard(key, full);
  }

  getLockedEntries(): readonly LockedFeedEntry[] {
    const locked: LockedFeedEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.kind === 'locked') {
        locked.push(entry);
      }
    }
    return locked;
  }

  markRetransmitAvailable(msgId: number): void {
    this.retransmitAvailable.add(msgId);
    const key = entryKey('tx', msgId);
    const existing = this.entries.get(key);
    if (existing) {
      this.renderEntryCard(key, existing);
    }
  }

  private renderEntryCard(key: string, entry: FeedEntry): void {
    let card = this.cardEls.get(key);
    if (!card) {
      card = document.createElement('article');
      card.className = 'msg-card';
      card.dataset['msgId'] = String(entry.msgId);
      card.dataset['entryKey'] = key;
      this.element.append(card);
      this.cardEls.set(key, card);
    }
    card.innerHTML = '';
    const staleBlobUrl = this.cardBlobUrls.get(key);
    if (staleBlobUrl) {
      URL.revokeObjectURL(staleBlobUrl);
      this.cardBlobUrls.delete(key);
    }

    if (entry.kind === 'locked') {
      card.dataset['direction'] = 'rx';
      card.dataset['locked'] = 'true';

      const head = document.createElement('div');
      head.className = 'msg-head';

      const badge = document.createElement('span');
      badge.className = 'msg-badge';
      badge.dataset['tone'] = 'locked';
      badge.textContent = 'Encrypted (Locked)';

      const meta = document.createElement('span');
      meta.className = 'mono';
      meta.textContent = `${formatMsgIdHex(entry.msgId)} | ${entry.totalChunks} ch | ${formatTime(entry.receivedAtMs)}`;

      head.append(badge, meta);

      const primaryBytes = entry.candidates[0]?.length ?? 0;
      const notice = document.createElement('p');
      notice.className = 'msg-body';
      notice.textContent = `Ciphertext held in volatile RAM (${primaryBytes} B). Enter the sender encryption code to decrypt.`;

      const actions = document.createElement('div');
      actions.className = 'msg-actions';

      const enterCodeBtn = document.createElement('button');
      enterCodeBtn.type = 'button';
      enterCodeBtn.className = 'btn btn-compact';
      enterCodeBtn.textContent = 'Enter code';
      enterCodeBtn.addEventListener('click', () => {
        this.callbacks.onOpenKeyVault();
      });

      actions.append(enterCodeBtn);
      card.append(head, notice, actions);
    } else {
      card.dataset['direction'] = entry.direction;
      card.dataset['locked'] = 'false';

      const head = document.createElement('div');
      head.className = 'msg-head';

      const badge = document.createElement('span');
      badge.className = 'msg-badge';
      if (entry.transport === 'plain') {
        badge.dataset['tone'] = 'plain';
        badge.textContent = 'PLAIN: not encrypted';
      } else if (entry.unlockedBy === 'peer' || entry.unlockedBy === 'fallback') {
        badge.dataset['tone'] = 'peer';
        badge.textContent = 'Unlocked: Peer code';
      } else {
        applyTxBadge(badge, entry.txStatus);
      }

      const meta = document.createElement('span');
      meta.className = 'mono';
      meta.textContent = `${formatMsgIdHex(entry.msgId)} | ${entry.totalChunks} ch | ${formatTime(entry.message.unixTimeSec * 1000)}`;

      head.append(badge, meta);
      card.append(head);

      if (entry.message.text.length > 0) {
        const body = document.createElement('p');
        body.className = 'msg-body';
        body.textContent = entry.message.text;
        card.append(body);
      }

      if (entry.message.imageBytes.length > 0) {
        const wrap = document.createElement('div');
        wrap.className = 'msg-image-wrap';

        const mime =
          entry.message.imageFormat === ImageFormat.WEBP ? 'image/webp' : 'image/jpeg';
        const copy = new Uint8Array(entry.message.imageBytes.length);
        copy.set(entry.message.imageBytes);
        const url = URL.createObjectURL(new Blob([copy], { type: mime }));
        this.cardBlobUrls.set(key, url);

        const img = document.createElement('img');
        img.className = 'msg-image';
        img.alt = `Decrypted radio image ${formatMsgIdHex(entry.msgId)}`;
        img.src = url;
        img.addEventListener('load', () => this.scrollToBottom(), { once: true });

        const imgMeta = document.createElement('span');
        imgMeta.className = 'msg-image-meta';
        imgMeta.textContent = `${mime.replace('image/', '').toUpperCase()} | ${entry.message.imageBytes.length} B`;

        wrap.append(img, imgMeta);
        card.append(wrap);
      }

      if (
        entry.direction === 'tx' &&
        this.retransmitAvailable.has(entry.msgId) &&
        (this.callbacks.onRetransmitTx || this.callbacks.onExportWav)
      ) {
        const actions = document.createElement('div');
        actions.className = 'msg-actions';

        if (this.callbacks.onRetransmitTx) {
          const resendBtn = document.createElement('button');
          resendBtn.type = 'button';
          resendBtn.className = 'btn btn-compact';
          resendBtn.textContent = 'Retransmit';
          resendBtn.addEventListener('click', () => {
            this.callbacks.onRetransmitTx?.(entry.msgId);
          });
          actions.append(resendBtn);
        }

        if (this.callbacks.onExportWav) {
          const wavBtn = document.createElement('button');
          wavBtn.type = 'button';
          wavBtn.className = 'btn btn-compact';
          wavBtn.textContent = 'Save .wav';
          wavBtn.addEventListener('click', () => {
            this.callbacks.onExportWav?.(entry.msgId);
          });
          actions.append(wavBtn);
        }

        card.append(actions);
      }
    }

    this.syncEmptyState();
    this.scrollToBottom();
  }

  clearAll(): void {
    for (const url of this.cardBlobUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.cardBlobUrls.clear();
    for (const slot of this.rxProgressMap.values()) {
      slot.card.remove();
    }
    this.rxProgressMap.clear();
    this.ensureRxEtaTimer();
    for (const card of this.cardEls.values()) {
      card.remove();
    }
    this.cardEls.clear();
    this.entries.clear();
    this.retransmitAvailable.clear();
    this.syncEmptyState();
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

interface QuickStep {
  readonly lead: string;
  readonly button: string;
}

/** Each step names the real button the user taps, so the guide maps onto the screen. */
const QUICK_STEPS: readonly QuickStep[] = [
  { lead: 'Receiver taps', button: 'Listen' },
  { lead: 'Sender types or taps', button: 'Photo' },
  { lead: 'Sender taps', button: 'Transmit' },
];

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** Two phones with sound waves between them. Attributes only: the CSP forbids style attributes. */
function buildSoundLinkFigure(): SVGSVGElement {
  const svg = svgEl('svg', {
    viewBox: '0 0 240 66',
    class: 'feed-figure',
    'aria-hidden': 'true',
    focusable: 'false',
  });

  for (const x of [16, 188]) {
    svg.append(
      svgEl('rect', { x: String(x), y: '4', width: '36', height: '58', rx: '6', class: 'fig-phone' }),
      svgEl('rect', { x: String(x + 5), y: '11', width: '26', height: '38', rx: '2', class: 'fig-screen' }),
      svgEl('circle', { cx: String(x + 18), cy: '55', r: '2.5', class: 'fig-dot' }),
    );
  }

  const waves = [
    'M76 20 Q86 33 76 46',
    'M98 12 Q114 33 98 54',
    'M120 6 Q142 33 120 60',
    'M142 12 Q158 33 142 54',
    'M164 20 Q174 33 164 46',
  ];
  waves.forEach((d, i) => {
    svg.append(svgEl('path', { d, class: 'fig-wave', 'data-wave': String(i) }));
  });

  return svg;
}

function buildQuickStart(): { section: HTMLElement; offlineNote: HTMLElement } {
  const section = document.createElement('section');
  section.className = 'feed-empty';
  section.setAttribute('aria-labelledby', 'feed-empty-title');

  const header = document.createElement('div');
  header.className = 'feed-head';

  const headText = document.createElement('div');
  const title = document.createElement('h2');
  title.id = 'feed-empty-title';
  title.textContent = 'Send messages over sound';
  const sub = document.createElement('p');
  sub.className = 'feed-sub';
  sub.textContent = 'No internet needed once saved.';
  sub.dataset['offline'] = 'checking';
  headText.append(title, sub);
  header.append(buildSoundLinkFigure(), headText);

  const list = document.createElement('ol');
  list.className = 'feed-steps';
  for (const step of QUICK_STEPS) {
    const li = document.createElement('li');
    const strong = document.createElement('strong');
    strong.textContent = step.button;
    const text = document.createElement('span');
    text.append(`${step.lead} `, strong);
    li.append(text);
    list.append(li);
  }

  const lead = document.createElement('p');
  lead.className = 'feed-lead';
  lead.textContent =
    'Hold the phones close, or put a walkie-talkie between them. Each send carries text or one photo.';

  const tip = document.createElement('p');
  tip.className = 'feed-tip';
  tip.textContent =
    'For privacy, put the same code on both phones in Keys. Without a code you can still send as plain text.';

  section.append(header, list, lead, tip);
  return { section, offlineNote: sub };
}
