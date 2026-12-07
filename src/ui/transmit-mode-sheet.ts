import { attachModalSheetBehavior } from './sheet-modal.js';

export type TransmitMode = 'encrypted' | 'plain';

/**
 * Asks, on every send, whether the message goes encrypted or as plaintext.
 * Encrypted is pre-focused. Closing the sheet cancels and keeps the draft.
 */
export class TransmitModeSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly previewEl: HTMLElement;
  private readonly encryptedBtn: HTMLButtonElement;
  private pending: ((mode: TransmitMode | null) => void) | null = null;

  constructor(parent: HTMLElement, chromeEl: HTMLElement | null) {
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet transmit-mode-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'transmit-mode-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'transmit-mode-title';
    title.className = 'sheet-title';
    title.textContent = 'How do you want to send?';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-compact';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => this.finish(null));
    header.append(title, cancelBtn);

    const body = document.createElement('div');
    body.className = 'sheet-body';

    this.previewEl = document.createElement('p');
    this.previewEl.className = 'transmit-preview';

    this.encryptedBtn = this.optionButton(
      'Encrypted (recommended)',
      'Phones with your code can read it, and so can the operator recovery key.',
      'encrypted',
    );
    const plainBtn = this.optionButton(
      'Plain text',
      'Anyone on the frequency can hear and read it. It is not signed, so anyone can send one pretending to be your contact.',
      'plain',
    );
    plainBtn.dataset['tone'] = 'warn';

    body.append(this.previewEl, this.encryptedBtn, plainBtn);
    surface.append(header, body);
    this.dialog.append(surface);
    parent.append(this.dialog);

    this.dialog.addEventListener('close', () => this.settle(null));
    this.controller = attachModalSheetBehavior(this.dialog, chromeEl);
  }

  /** Resolves with the chosen mode, or null when cancelled or dismissed. */
  choose(preview: string): Promise<TransmitMode | null> {
    this.settle(null);
    this.previewEl.textContent = preview;
    return new Promise<TransmitMode | null>((resolve) => {
      this.pending = resolve;
      this.controller.open();
      this.encryptedBtn.focus({ preventScroll: true });
    });
  }

  destroy(): void {
    this.settle(null);
    this.controller.destroy();
    this.dialog.remove();
  }

  private optionButton(label: string, detail: string, mode: TransmitMode): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'transmit-option';
    btn.dataset['mode'] = mode;
    const strong = document.createElement('strong');
    strong.textContent = label;
    const small = document.createElement('span');
    small.textContent = detail;
    btn.append(strong, small);
    btn.addEventListener('click', () => this.finish(mode));
    return btn;
  }

  private finish(mode: TransmitMode | null): void {
    this.settle(mode);
    if (this.dialog.open) this.controller.close();
  }

  private settle(mode: TransmitMode | null): void {
    const resolve = this.pending;
    this.pending = null;
    resolve?.(mode);
  }
}
