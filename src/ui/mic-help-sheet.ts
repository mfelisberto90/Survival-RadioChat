import {
  MIC_GUIDES,
  acquireMicStream,
  describeMicError,
  detectBrowser,
  micGuideIdFor,
  queryMicPermission,
  type MicPermissionState,
} from '../audio/mic-access.js';
import { attachModalSheetBehavior } from './sheet-modal.js';

export interface MicHelpCallbacks {
  /** True while the RX capture is running; the sheet then skips the test prompt. */
  readonly isListening: () => boolean;
  /** Called after the user grants access, so the app can clear its warning. */
  readonly onAllowed: () => void;
}

const STATE_TEXT: Record<MicPermissionState, string> = {
  granted: 'Microphone is allowed for this site. Tap Listen.',
  denied: 'Microphone is blocked for this site. Follow the steps below, then tap Allow microphone.',
  prompt: 'Not decided yet. Tap Allow microphone to show the browser prompt.',
  unknown: 'Your browser does not report this permission. Tap Allow microphone to check it.',
};

/**
 * Help sheet opened from the "?" button. Explains how to allow the microphone on each
 * browser and asks for it directly from a tap, which is the only moment browsers show the prompt.
 */
export class MicHelpSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly callbacks: MicHelpCallbacks;
  private readonly stateEl: HTMLElement;
  private readonly resultEl: HTMLElement;
  private readonly allowBtn: HTMLButtonElement;

  constructor(parent: HTMLElement, chromeEl: HTMLElement | null, callbacks: MicHelpCallbacks) {
    this.callbacks = callbacks;

    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'mic-help-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'mic-help-title';
    title.className = 'sheet-title';
    title.textContent = 'Microphone access';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-compact';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => this.close());
    header.append(title, closeBtn);

    const body = document.createElement('div');
    body.className = 'sheet-body';

    const intro = document.createElement('p');
    intro.className = 'sheet-help';
    intro.textContent =
      'The browser asks for the microphone only when you tap a button, and only over HTTPS. If it never asked, the site was blocked before. Allow it again below.';

    this.stateEl = document.createElement('p');
    this.stateEl.className = 'mic-state';
    this.stateEl.setAttribute('role', 'status');
    this.stateEl.dataset['state'] = 'unknown';
    this.stateEl.textContent = 'Checking microphone permission…';

    this.allowBtn = document.createElement('button');
    this.allowBtn.type = 'button';
    this.allowBtn.className = 'btn';
    this.allowBtn.textContent = 'Allow microphone';
    this.allowBtn.addEventListener('click', () => {
      void this.requestMicrophone();
    });

    this.resultEl = document.createElement('p');
    this.resultEl.className = 'sheet-help';
    this.resultEl.setAttribute('aria-live', 'polite');

    const guidesTitle = document.createElement('h3');
    guidesTitle.className = 'mic-guides-title';
    guidesTitle.textContent = 'How to allow it';

    const guides = document.createElement('div');
    guides.className = 'mic-guides';

    const detected = detectBrowser(
      typeof navigator !== 'undefined' ? navigator.userAgent : '',
    );
    const detectedId = micGuideIdFor(detected.os, detected.browser);

    for (const guide of MIC_GUIDES) {
      const details = document.createElement('details');
      details.className = 'mic-guide';
      details.open = guide.id === detectedId;

      const summary = document.createElement('summary');
      summary.textContent = guide.id === detectedId ? `${guide.title} (this device)` : guide.title;
      details.append(summary);

      const list = document.createElement('ol');
      for (const step of guide.steps) {
        const li = document.createElement('li');
        li.textContent = step;
        list.append(li);
      }
      details.append(list);
      guides.append(details);
    }

    body.append(intro, this.stateEl, this.allowBtn, this.resultEl, guidesTitle, guides);
    surface.append(header, body);
    this.dialog.append(surface);
    parent.append(this.dialog);

    this.controller = attachModalSheetBehavior(this.dialog, chromeEl);
  }

  open(): void {
    this.controller.open();
    void this.refreshState();
  }

  close(): void {
    this.controller.close();
  }

  destroy(): void {
    this.controller.destroy();
    this.dialog.remove();
  }

  private async refreshState(): Promise<void> {
    const state = await queryMicPermission(
      typeof navigator !== 'undefined' ? navigator.permissions : undefined,
    );
    this.setState(state, STATE_TEXT[state]);
  }

  private setState(state: MicPermissionState, text: string): void {
    this.stateEl.dataset['state'] = state;
    this.stateEl.textContent = text;
  }

  private async requestMicrophone(): Promise<void> {
    if (this.callbacks.isListening()) {
      this.setState('granted', 'Microphone is already in use by Listen. It is allowed.');
      return;
    }
    this.allowBtn.disabled = true;
    this.resultEl.textContent = 'Waiting for the browser…';
    try {
      const stream = await acquireMicStream(
        typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined,
        { audio: true, video: false },
      );
      // Only the permission was needed here; release the device straight away.
      for (const track of stream.getTracks()) track.stop();
      this.setState('granted', STATE_TEXT.granted);
      this.resultEl.textContent = '';
      this.callbacks.onAllowed();
    } catch (err) {
      const denied = err instanceof Error && err.name === 'NotAllowedError';
      this.setState(denied ? 'denied' : 'unknown', denied ? STATE_TEXT.denied : 'Microphone could not be started.');
      this.resultEl.textContent = describeMicError(err);
    } finally {
      this.allowBtn.disabled = false;
    }
  }
}
