import { generatePeerEncryptionCode } from '../crypto/webcrypto-e2ee.js';
import { attachModalSheetBehavior } from './sheet-modal.js';

export const ZEROIZE_CONFIRM_WINDOW_MS = 4_000;

export interface ApplyCodeOutcome {
  readonly displayCode: string | null;
  readonly masked: boolean;
}

export interface KeyVaultCallbacks {
  readonly onApplyPeerCode: (code: string) => Promise<ApplyCodeOutcome>;
  readonly onSendKeyxInit: () => Promise<void>;
  readonly onSendKeyxWrap: (peerCode: string, channelPin: string) => Promise<void>;
  readonly onSetChannelPin: (pin: string) => void;
  readonly onRotatePerMessageChange: (enabled: boolean) => void;
  readonly onConfirmPendingKeyx?: () => Promise<void>;
  readonly onDismissPendingKeyx?: () => void;
  readonly onZeroize: () => Promise<void>;
}

export class KeyVaultSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly callbacks: KeyVaultCallbacks;

  private readonly peerInput: HTMLInputElement;
  private readonly peerStatusEl: HTMLElement;
  private readonly pinInput: HTMLInputElement;
  private readonly sasStatusEl: HTMLElement;
  private readonly keyxConfirmBox: HTMLElement;
  private readonly keyxConfirmText: HTMLElement;
  private readonly keyxConfirmBtn: HTMLButtonElement;
  private readonly keyxDismissBtn: HTMLButtonElement;
  private readonly vaultMsgEl: HTMLElement;
  private readonly rotateSwitchBtn: HTMLButtonElement;
  private readonly zeroBtn: HTMLButtonElement;

  private rotatePerMessage = false;
  private zeroizeArmed = false;
  private zeroizeArmTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    parent: HTMLElement,
    chromeEl: HTMLElement | null,
    callbacks: KeyVaultCallbacks,
  ) {
    this.callbacks = callbacks;

    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'key-vault-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'key-vault-title';
    title.className = 'sheet-title';
    title.textContent = 'Key vault';

    const closeTopBtn = document.createElement('button');
    closeTopBtn.type = 'button';
    closeTopBtn.className = 'btn btn-compact';
    closeTopBtn.textContent = 'Close';
    closeTopBtn.addEventListener('click', () => this.close());

    header.append(title, closeTopBtn);

    const body = document.createElement('div');
    body.className = 'sheet-body';

    this.vaultMsgEl = document.createElement('p');
    this.vaultMsgEl.className = 'sheet-help';
    this.vaultMsgEl.setAttribute('role', 'status');
    this.vaultMsgEl.textContent = 'Keys live in volatile Worker RAM only (zero disk persistence).';

    // Section 1: Peer Code
    const peerSec = document.createElement('section');
    peerSec.className = 'sheet-section';

    const peerHeading = document.createElement('h3');
    peerHeading.textContent = 'Peer encryption code';

    this.peerStatusEl = document.createElement('div');
    this.peerStatusEl.className = 'code-readout';
    this.peerStatusEl.textContent = 'Status: No peer code loaded';

    const peerLabel = document.createElement('label');
    peerLabel.className = 'field-label';
    peerLabel.textContent = 'Shared or per-message code (min 4 chars)';

    this.peerInput = document.createElement('input');
    this.peerInput.type = 'text';
    this.peerInput.className = 'input-field mono';
    this.peerInput.setAttribute('pattern', '[A-Za-z0-9\\-_]{4,128}');
    this.peerInput.autocomplete = 'off';
    this.peerInput.spellcheck = false;
    this.peerInput.placeholder = 'SRC-XXXX-XXXX-XXXX';
    peerLabel.append(this.peerInput);

    const peerBtnRow = document.createElement('div');
    peerBtnRow.className = 'sheet-row';

    const genBtn = document.createElement('button');
    genBtn.type = 'button';
    genBtn.className = 'btn';
    genBtn.textContent = 'Generate code';
    genBtn.addEventListener('click', () => {
      const code = generatePeerEncryptionCode();
      this.peerInput.value = code;
      void this.applyCodeFromInput();
    });

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'btn btn-ok';
    applyBtn.textContent = 'Apply code';
    applyBtn.addEventListener('click', () => {
      void this.applyCodeFromInput();
    });

    this.rotateSwitchBtn = document.createElement('button');
    this.rotateSwitchBtn.type = 'button';
    this.rotateSwitchBtn.className = 'btn btn-switch';
    this.rotateSwitchBtn.setAttribute('role', 'switch');
    this.rotateSwitchBtn.setAttribute('aria-checked', 'false');
    this.rotateSwitchBtn.textContent = 'Auto-rotate per TX';
    this.rotateSwitchBtn.addEventListener('click', () => {
      this.rotatePerMessage = !this.rotatePerMessage;
      this.rotateSwitchBtn.setAttribute('aria-checked', String(this.rotatePerMessage));
      this.callbacks.onRotatePerMessageChange(this.rotatePerMessage);
      this.updateRotateHint();
    });

    peerBtnRow.append(genBtn, applyBtn, this.rotateSwitchBtn);
    peerSec.append(peerHeading, this.peerStatusEl, peerLabel, peerBtnRow);

    // Section 2: Over-the-air code exchange
    const keyxSec = document.createElement('section');
    keyxSec.className = 'sheet-section';

    const keyxHeading = document.createElement('h3');
    keyxHeading.textContent = 'Over-the-air code exchange';

    const keyxHelp = document.createElement('p');
    keyxHelp.className = 'sheet-help';
    keyxHelp.textContent =
      'Broadcast an ephemeral P-256 handshake (KEYX_INIT) or wrap the active code with a channel PIN (KEYX_WRAP).';

    this.sasStatusEl = document.createElement('div');
    this.sasStatusEl.className = 'code-readout sas-readout';
    this.sasStatusEl.hidden = true;

    this.keyxConfirmBox = document.createElement('div');
    this.keyxConfirmBox.className = 'keyx-confirm-box';
    this.keyxConfirmBox.hidden = true;

    this.keyxConfirmText = document.createElement('p');
    this.keyxConfirmText.className = 'sheet-help';

    const keyxConfirmActions = document.createElement('div');
    keyxConfirmActions.className = 'sheet-row';

    this.keyxConfirmBtn = document.createElement('button');
    this.keyxConfirmBtn.type = 'button';
    this.keyxConfirmBtn.className = 'btn btn-ok';
    this.keyxConfirmBtn.dataset['vaultKeyxConfirm'] = 'true';
    this.keyxConfirmBtn.textContent = 'Confirm peer key';
    this.keyxConfirmBtn.addEventListener('click', () => {
      if (this.keyxConfirmBtn.getAttribute('aria-disabled') === 'true') return;
      void this.runButtonAction(this.keyxConfirmBtn, async () => {
        await this.callbacks.onConfirmPendingKeyx?.();
      });
    });

    this.keyxDismissBtn = document.createElement('button');
    this.keyxDismissBtn.type = 'button';
    this.keyxDismissBtn.className = 'btn btn-compact';
    this.keyxDismissBtn.dataset['vaultKeyxDismiss'] = 'true';
    this.keyxDismissBtn.textContent = 'Dismiss';
    this.keyxDismissBtn.addEventListener('click', () => {
      this.callbacks.onDismissPendingKeyx?.();
    });

    keyxConfirmActions.append(this.keyxConfirmBtn, this.keyxDismissBtn);
    this.keyxConfirmBox.append(this.keyxConfirmText, keyxConfirmActions);

    const pinLabel = document.createElement('label');
    pinLabel.className = 'field-label';
    pinLabel.textContent = 'Channel PIN (for KEYX_WRAP dispatch or unwrap)';

    this.pinInput = document.createElement('input');
    this.pinInput.type = 'text';
    this.pinInput.className = 'input-field mono';
    this.pinInput.setAttribute('pattern', '[A-Za-z0-9\\-]{4,32}');
    this.pinInput.autocomplete = 'off';
    this.pinInput.spellcheck = false;
    this.pinInput.placeholder = 'Channel PIN (e.g. ALPHA-9)';
    this.pinInput.addEventListener('input', () => {
      this.callbacks.onSetChannelPin(this.pinInput.value.trim());
      if (this.rotatePerMessage) {
        this.updateRotateHint();
      }
    });
    pinLabel.append(this.pinInput);

    const keyxBtnRow = document.createElement('div');
    keyxBtnRow.className = 'sheet-row';

    const keyxInitBtn = document.createElement('button');
    keyxInitBtn.type = 'button';
    keyxInitBtn.className = 'btn';
    keyxInitBtn.textContent = 'Broadcast key offer';
    keyxInitBtn.addEventListener('click', () => {
      if (keyxInitBtn.getAttribute('aria-disabled') === 'true') return;
      void this.runButtonAction(keyxInitBtn, async () => {
        this.setMessage('Transmitting KEYX_INIT key offer over audio...');
        await this.callbacks.onSendKeyxInit();
        this.setMessage('KEYX_INIT key offer transmitted over audio.');
      });
    });

    const keyxWrapBtn = document.createElement('button');
    keyxWrapBtn.type = 'button';
    keyxWrapBtn.className = 'btn';
    keyxWrapBtn.textContent = 'Send code via PIN';
    keyxWrapBtn.addEventListener('click', () => {
      if (keyxWrapBtn.getAttribute('aria-disabled') === 'true') return;
      void this.runButtonAction(keyxWrapBtn, async () => {
        const pin = this.pinInput.value.trim();
        if (pin.length < 4 || !this.pinInput.checkValidity()) {
          this.pinInput.reportValidity();
          throw new Error('Channel PIN must be 4-32 alphanumeric or hyphen characters');
        }
        const rawInput = this.peerInput.value.trim();
        let code: string;
        if (rawInput.length < 4) {
          const fresh = generatePeerEncryptionCode();
          const outcome = await this.callbacks.onApplyPeerCode(fresh);
          code = outcome.displayCode ?? fresh;
        } else {
          if (!this.peerInput.checkValidity()) {
            this.peerInput.reportValidity();
            throw new Error(
              'Peer code must be 4-128 alphanumeric, hyphen, or underscore characters',
            );
          }
          const outcome = await this.callbacks.onApplyPeerCode(rawInput);
          if (outcome.masked) {
            this.peerInput.value = outcome.displayCode ?? '';
            this.peerStatusEl.textContent = outcome.displayCode
              ? `Active code: ${outcome.displayCode}`
              : 'Status: Session key active';
            throw new Error('Session key verified; generate a peer code before sending via PIN');
          }
          code = outcome.displayCode ?? rawInput.toUpperCase();
        }
        this.peerInput.value = code;
        this.peerStatusEl.textContent = `Active code: ${code}`;
        this.callbacks.onSetChannelPin(pin);
        this.setMessage(`Transmitting code ${code} via PIN-wrapped KEYX_WRAP...`);
        await this.callbacks.onSendKeyxWrap(code, pin);
        this.setMessage(`Dispatched code ${code} via PIN-wrapped KEYX_WRAP.`);
      });
    });

    keyxBtnRow.append(keyxInitBtn, keyxWrapBtn);
    keyxSec.append(
      keyxHeading,
      keyxHelp,
      this.sasStatusEl,
      this.keyxConfirmBox,
      pinLabel,
      keyxBtnRow,
    );

    // Section 3: Zeroize (2-tap confirmation)
    const zeroSec = document.createElement('section');
    zeroSec.className = 'sheet-section';

    this.zeroBtn = document.createElement('button');
    this.zeroBtn.type = 'button';
    this.zeroBtn.className = 'btn btn-danger';
    this.zeroBtn.dataset['zeroizeBtn'] = 'true';
    this.zeroBtn.textContent = 'Zeroize session';
    this.zeroBtn.addEventListener('click', () => {
      if (this.zeroBtn.getAttribute('aria-disabled') === 'true') return;
      if (!this.zeroizeArmed) {
        this.armZeroizeConfirmation();
        return;
      }
      this.disarmZeroizeConfirmation();
      void this.runButtonAction(this.zeroBtn, async () => {
        await this.callbacks.onZeroize();
        this.resetVaultDisplay();
        this.setMessage('Volatile worker keys and feed wiped.');
      });
    });

    zeroSec.append(this.zeroBtn);

    body.append(this.vaultMsgEl, peerSec, keyxSec, zeroSec);

    const footer = document.createElement('div');
    footer.className = 'sheet-footer';

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'btn';
    doneBtn.textContent = 'Done';
    doneBtn.addEventListener('click', () => this.close());
    footer.append(doneBtn);

    surface.append(header, body, footer);
    this.dialog.append(surface);
    parent.append(this.dialog);

    this.controller = attachModalSheetBehavior(this.dialog, chromeEl, () => {
      this.disarmZeroizeConfirmation();
    });
  }

  private armZeroizeConfirmation(): void {
    this.disarmZeroizeConfirmation();
    this.zeroizeArmed = true;
    this.zeroBtn.textContent = 'Confirm Zeroize?';
    this.zeroBtn.dataset['zeroizeArmed'] = 'true';
    this.zeroBtn.setAttribute('aria-label', 'Confirm Zeroize session (tap again within 4 seconds)');
    this.setMessage('Tap "Confirm Zeroize?" again within 4s to wipe all volatile keys and feed.');
    this.zeroizeArmTimer = setTimeout(() => {
      this.disarmZeroizeConfirmation();
    }, ZEROIZE_CONFIRM_WINDOW_MS);
  }

  private disarmZeroizeConfirmation(): void {
    if (this.zeroizeArmTimer !== null) {
      clearTimeout(this.zeroizeArmTimer);
      this.zeroizeArmTimer = null;
    }
    if (this.zeroizeArmed) {
      this.zeroizeArmed = false;
      this.zeroBtn.textContent = 'Zeroize session';
      delete this.zeroBtn.dataset['zeroizeArmed'];
      this.zeroBtn.removeAttribute('aria-label');
    }
  }

  resetVaultDisplay(): void {
    this.disarmZeroizeConfirmation();
    this.peerInput.value = '';
    this.pinInput.value = '';
    this.rotatePerMessage = false;
    this.rotateSwitchBtn.setAttribute('aria-checked', 'false');
    this.peerStatusEl.textContent = 'Status: No peer code loaded';
    this.setKeyxSasDisplay(null, null);
  }

  private updateRotateHint(): void {
    if (!this.rotatePerMessage) {
      this.setMessage('Auto-rotate per TX disabled.');
      return;
    }
    if (this.pinInput.value.trim().length < 4) {
      this.setMessage(
        'Auto-rotate enabled without Channel PIN: set a 4+ char Channel PIN so receivers auto-unwrap KEYX_WRAP over radio, or share each generated code manually.',
      );
      return;
    }
    this.setMessage(
      'Auto-rotate enabled: each TX will generate a fresh code and auto-dispatch KEYX_WRAP using your Channel PIN.',
    );
  }

  private async applyCodeFromInput(): Promise<void> {
    await this.runAction(async () => {
      const rawCode = this.peerInput.value.trim();
      if (rawCode.length < 4 || !this.peerInput.checkValidity()) {
        this.peerInput.reportValidity();
        throw new Error(
          'Encryption code must be 4-128 alphanumeric, hyphen, or underscore characters',
        );
      }
      const outcome = await this.callbacks.onApplyPeerCode(rawCode);
      if (outcome.masked) {
        this.peerInput.value = outcome.displayCode ?? '';
        this.peerStatusEl.textContent = outcome.displayCode
          ? `Active code: ${outcome.displayCode}`
          : 'Status: Session key active';
        this.setMessage('Session encryption key verified in volatile RAM.');
        return;
      }
      const shown = outcome.displayCode ?? rawCode.toUpperCase();
      this.peerInput.value = shown;
      this.peerStatusEl.textContent = `Active code: ${shown}`;
      this.setMessage(`Peer encryption code ${shown} loaded in volatile RAM.`);
    });
  }

  private async runAction(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.setMessage(err instanceof Error ? err.message : 'Key vault operation failed');
    }
  }

  private async runButtonAction(btn: HTMLButtonElement, fn: () => Promise<void>): Promise<void> {
    btn.setAttribute('aria-disabled', 'true');
    try {
      await this.runAction(fn);
    } finally {
      btn.removeAttribute('aria-disabled');
    }
  }

  setMessage(msg: string): void {
    this.vaultMsgEl.textContent = msg;
  }

  setActivePeerCodeDisplay(code: string | null): void {
    if (code) {
      if (document.activeElement !== this.peerInput) {
        this.peerInput.value = code;
      }
      this.peerStatusEl.textContent = `Active code: ${code}`;
    } else {
      if (document.activeElement !== this.peerInput) {
        this.peerInput.value = '';
      }
      this.peerStatusEl.textContent = 'Status: No peer code loaded';
    }
  }

  setKeyxSasDisplay(
    sasCode: string | null,
    pending: { readonly peerCode: string; readonly sasCode: string } | null = null,
  ): void {
    if (sasCode) {
      this.sasStatusEl.textContent = `Verified KEYX SAS: ${sasCode}`;
      this.sasStatusEl.hidden = false;
    } else {
      this.sasStatusEl.textContent = '';
      this.sasStatusEl.hidden = true;
    }

    if (pending) {
      this.keyxConfirmText.textContent = `Pending KEYX SAS: ${pending.sasCode} (Candidate code: ${pending.peerCode}). Compare SAS out-of-band before replacing your active peer code.`;
      this.keyxConfirmBox.hidden = false;
    } else {
      this.keyxConfirmText.textContent = '';
      this.keyxConfirmBox.hidden = true;
    }
  }

  open(): void {
    this.controller.open();
    this.peerInput.focus();
  }

  close(): void {
    this.controller.close();
  }

  destroy(): void {
    this.disarmZeroizeConfirmation();
    this.controller.destroy();
    this.dialog.remove();
  }
}
