import { PhotoBudgetTier } from '../media/image-compressor.js';
import { attachModalSheetBehavior } from './sheet-modal.js';

export interface PhotoModeSpec {
  readonly tier: PhotoBudgetTier;
  readonly pickerLabel: string;
  readonly inlineLabel: string;
  readonly capLabel: string;
  readonly description: string;
}

export const PHOTO_MODE_SPECS: ReadonlyArray<PhotoModeSpec> = [
  {
    tier: PhotoBudgetTier.MICRO,
    pickerLabel: 'Extreme compression',
    inlineLabel: 'Extreme',
    capLabel: '<= 1.0 KB',
    description: 'Maximum size reduction for fast TX over noisy walkie-talkie audio.',
  },
  {
    tier: PhotoBudgetTier.DETAIL,
    pickerLabel: 'Normal compression',
    inlineLabel: 'Normal',
    capLabel: '<= 3.5 KB',
    description: 'Balanced visual clarity and transmission time.',
  },
  {
    tier: PhotoBudgetTier.ORIGINAL,
    pickerLabel: 'Original size',
    inlineLabel: 'Original',
    capLabel: '<= 32 KB',
    description: 'Sends unscaled photo within protocol bounds (metadata stripped; best with Turbo OFDM).',
  },
];

export interface PhotoModeSheetCallbacks {
  readonly onPickTier: (tier: PhotoBudgetTier) => void;
}

/**
 * Tactile modal bottom-sheet prompting the user to pick Extreme, Normal, or Original photo
 * compression immediately before synchronously triggering the native OS photo picker.
 */
export class PhotoModeSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly optionButtons: ReadonlyArray<{
    readonly tier: PhotoBudgetTier;
    readonly button: HTMLButtonElement;
  }>;

  constructor(
    parent: HTMLElement,
    chromeEl: HTMLElement | null,
    callbacks: PhotoModeSheetCallbacks,
  ) {
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'photo-mode-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'photo-mode-title';
    title.className = 'sheet-title';
    title.textContent = 'Photo compression';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-compact';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => this.close());

    header.append(title, cancelBtn);

    const body = document.createElement('div');
    body.className = 'sheet-body';

    const help = document.createElement('p');
    help.className = 'sheet-help';
    help.textContent = 'Choose a compression method before selecting your photo.';

    const list = document.createElement('div');
    list.className = 'photo-mode-list';
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Photo compression options');

    this.optionButtons = PHOTO_MODE_SPECS.map((spec) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'photo-mode-option';
      btn.dataset['photoPickerTier'] = spec.tier;
      btn.setAttribute('aria-pressed', 'false');

      const head = document.createElement('div');
      head.className = 'photo-mode-head';

      const name = document.createElement('span');
      name.className = 'photo-mode-name';
      name.textContent = spec.pickerLabel;

      const cap = document.createElement('span');
      cap.className = 'photo-mode-cap';
      cap.textContent = spec.capLabel;

      head.append(name, cap);

      const desc = document.createElement('span');
      desc.className = 'photo-mode-desc';
      desc.textContent = spec.description;

      btn.append(head, desc);

      // Must close synchronously (clearing chromeEl.inert) BEFORE triggering fileInput.click()
      // inside the same user gesture so iOS Safari opens the native photo picker cleanly.
      btn.addEventListener('click', () => {
        this.close();
        callbacks.onPickTier(spec.tier);
      });

      list.append(btn);
      return { tier: spec.tier, button: btn };
    });

    body.append(help, list);
    surface.append(header, body);
    this.dialog.append(surface);
    parent.append(this.dialog);

    this.controller = attachModalSheetBehavior(this.dialog, chromeEl);
  }

  open(activeTier: PhotoBudgetTier): void {
    this.setActiveTier(activeTier);
    this.controller.open();
  }

  setActiveTier(activeTier: PhotoBudgetTier): void {
    for (const entry of this.optionButtons) {
      entry.button.setAttribute('aria-pressed', String(entry.tier === activeTier));
    }
  }

  close(): void {
    this.controller.close();
  }

  destroy(): void {
    this.controller.destroy();
    this.dialog.remove();
  }
}
