import { AudioGainProfile } from '../audio/audio-engine.js';
import type { FecParityMode, TotGuardMode } from '../audio/tx-time-estimator.js';
import { RadioProfileId, isRobustoProfile } from '../protocol/constants.js';
import { attachModalSheetBehavior } from './sheet-modal.js';
import type { UiThemeMode } from './vu-spectrum-canvas.js';

export interface RadioSettingsState {
  profileId: RadioProfileId;
  gainProfile: AudioGainProfile;
  preEmphasisCompensation: boolean;
  bf888sSaveMode: boolean;
  interChunkGapMs: number;
  totGuard: TotGuardMode;
  fecParity: FecParityMode;
  autoAck: boolean;
  theme: UiThemeMode;
}

export interface RadioSettingsCallbacks {
  readonly onChange: (next: RadioSettingsState) => void;
  readonly onImportAudioFile?: (file: File) => Promise<string>;
  readonly onCalibrateVoxTone?: () => Promise<void>;
}

export class RadioSettingsSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly callbacks: RadioSettingsCallbacks;

  private readonly profileSelect: HTMLSelectElement;
  private readonly gainSelect: HTMLSelectElement;
  private readonly preEmphSwitch: HTMLButtonElement;
  private readonly themeSwitch: HTMLButtonElement;
  private readonly savePilotSwitch: HTMLButtonElement;
  private readonly calibrateVoxBtn: HTMLButtonElement;
  private readonly gapSelect: HTMLSelectElement;
  private readonly totSelect: HTMLSelectElement;
  private readonly fecSelect: HTMLSelectElement;
  private readonly autoAckSwitch: HTMLButtonElement;
  private readonly totNoteEl: HTMLElement;
  private readonly wavFileInput: HTMLInputElement;
  private readonly importWavBtn: HTMLButtonElement;
  private readonly importStatusEl: HTMLElement;

  private state: RadioSettingsState;

  constructor(
    parent: HTMLElement,
    chromeEl: HTMLElement | null,
    initial: RadioSettingsState,
    callbacks: RadioSettingsCallbacks,
  ) {
    this.state = { ...initial };
    this.callbacks = callbacks;

    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'radio-settings-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'radio-settings-title';
    title.className = 'sheet-title';
    title.textContent = 'Radio settings';

    const closeTopBtn = document.createElement('button');
    closeTopBtn.type = 'button';
    closeTopBtn.className = 'btn btn-compact';
    closeTopBtn.textContent = 'Close';
    closeTopBtn.addEventListener('click', () => this.close());

    header.append(title, closeTopBtn);

    const body = document.createElement('div');
    body.className = 'sheet-body';

    // Section 1: Modulation & Gain
    const modSec = document.createElement('section');
    modSec.className = 'sheet-section';

    const modHeading = document.createElement('h3');
    modHeading.textContent = 'Modulation and audio link';

    const profileLabel = document.createElement('label');
    profileLabel.className = 'field-label';
    profileLabel.textContent = 'TX modulation profile (dual-engine 6-profile auto-RX active)';

    this.profileSelect = document.createElement('select');
    this.profileSelect.className = 'select-field';
    const profileOptions: ReadonlyArray<{ value: RadioProfileId; text: string }> = [
      {
        value: RadioProfileId.AUDIBLE_NORMAL_BANDPASS,
        text: 'Audible Normal (800-2700 Hz acoustic)',
      },
      {
        value: RadioProfileId.AUDIBLE_FAST_BANDPASS,
        text: 'Audible Fast (800-2700 Hz acoustic)',
      },
      {
        value: RadioProfileId.DT_FAST,
        text: 'DT Fast (1125-2578 Hz K1 / VOX)',
      },
      {
        value: RadioProfileId.DT_FASTEST,
        text: 'DT Fastest (1125-2578 Hz direct K1)',
      },
      {
        value: RadioProfileId.TURBO_OFDM,
        text: 'Turbo OFDM (300-2700 Hz QPSK COFDM)',
      },
      {
        value: RadioProfileId.TURBO_K1,
        text: 'Turbo K1 (QAM16 300-2700 Hz direct K1)',
      },
    ];
    for (const opt of profileOptions) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      this.profileSelect.append(o);
    }
    this.profileSelect.value = this.state.profileId;
    this.profileSelect.addEventListener('change', () => {
      this.state.profileId = this.profileSelect.value as RadioProfileId;
      this.emit();
    });
    profileLabel.append(this.profileSelect);

    const gainLabel = document.createElement('label');
    gainLabel.className = 'field-label';
    gainLabel.textContent = 'TX output gain profile';

    this.gainSelect = document.createElement('select');
    this.gainSelect.className = 'select-field';
    const gainOptions: ReadonlyArray<{ value: AudioGainProfile; text: string }> = [
      { value: AudioGainProfile.ACOUSTIC, text: 'Acoustic speaker-to-mic (0.85)' },
      { value: AudioGainProfile.K1_ATTENUATED, text: 'K1 cable attenuated (-13 dB / 0.22)' },
      { value: AudioGainProfile.DIRECT_CABLE, text: 'Direct unattenuated cable (-28 dB / 0.04)' },
    ];
    for (const opt of gainOptions) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      this.gainSelect.append(o);
    }
    this.gainSelect.value = this.state.gainProfile;
    this.gainSelect.addEventListener('change', () => {
      this.state.gainProfile = this.gainSelect.value as AudioGainProfile;
      this.emit();
    });
    gainLabel.append(this.gainSelect);

    const filterRow = document.createElement('div');
    filterRow.className = 'sheet-row';

    this.preEmphSwitch = document.createElement('button');
    this.preEmphSwitch.type = 'button';
    this.preEmphSwitch.className = 'btn btn-switch';
    this.preEmphSwitch.setAttribute('role', 'switch');
    this.preEmphSwitch.setAttribute('aria-checked', String(this.state.preEmphasisCompensation));
    this.preEmphSwitch.textContent = 'Pre-emphasis -3.5 dB @ 1.6 kHz';
    this.preEmphSwitch.addEventListener('click', () => {
      this.state.preEmphasisCompensation = !this.state.preEmphasisCompensation;
      this.preEmphSwitch.setAttribute('aria-checked', String(this.state.preEmphasisCompensation));
      this.emit();
    });

    this.themeSwitch = document.createElement('button');
    this.themeSwitch.type = 'button';
    this.themeSwitch.className = 'btn btn-switch';
    this.themeSwitch.dataset['themeSwitch'] = 'true';
    this.themeSwitch.setAttribute('role', 'switch');
    this.themeSwitch.setAttribute('aria-checked', String(this.state.theme === 'daylight'));
    this.themeSwitch.textContent = 'Daylight high-contrast theme';
    this.themeSwitch.addEventListener('click', () => {
      this.state.theme = this.state.theme === 'daylight' ? 'tactical' : 'daylight';
      this.themeSwitch.setAttribute('aria-checked', String(this.state.theme === 'daylight'));
      this.emit();
    });

    filterRow.append(this.preEmphSwitch, this.themeSwitch);
    modSec.append(modHeading, profileLabel, gainLabel, filterRow);

    // Section 2: Timing, VOX, FEC & TOT
    const timingSec = document.createElement('section');
    timingSec.className = 'sheet-section';

    const timingHeading = document.createElement('h3');
    timingHeading.textContent = 'VOX pilot, FEC parity, and TOT guard';

    const pilotRow = document.createElement('div');
    pilotRow.className = 'sheet-row';

    this.savePilotSwitch = document.createElement('button');
    this.savePilotSwitch.type = 'button';
    this.savePilotSwitch.className = 'btn btn-switch';
    this.savePilotSwitch.setAttribute('role', 'switch');
    this.savePilotSwitch.setAttribute('aria-checked', String(this.state.bf888sSaveMode));
    this.savePilotSwitch.textContent = this.state.bf888sSaveMode
      ? 'BF-888S SAVE pilot: 1,150 ms'
      : 'Standard VOX pilot: 550 ms';
    this.savePilotSwitch.addEventListener('click', () => {
      this.state.bf888sSaveMode = !this.state.bf888sSaveMode;
      this.savePilotSwitch.setAttribute('aria-checked', String(this.state.bf888sSaveMode));
      this.savePilotSwitch.textContent = this.state.bf888sSaveMode
        ? 'BF-888S SAVE pilot: 1,150 ms'
        : 'Standard VOX pilot: 550 ms';
      this.emit();
    });

    this.calibrateVoxBtn = document.createElement('button');
    this.calibrateVoxBtn.type = 'button';
    this.calibrateVoxBtn.className = 'btn';
    this.calibrateVoxBtn.textContent = '3s VOX Calibration Tone';
    this.calibrateVoxBtn.addEventListener('click', () => {
      void this.handleCalibrateVox();
    });

    pilotRow.append(this.savePilotSwitch, this.calibrateVoxBtn);

    const gapLabel = document.createElement('label');
    gapLabel.className = 'field-label';
    gapLabel.textContent = 'Inter-chunk squelch guard gap';

    this.gapSelect = document.createElement('select');
    this.gapSelect.className = 'select-field';
    for (const ms of [150, 200, 250, 300]) {
      const o = document.createElement('option');
      o.value = String(ms);
      o.textContent = `${ms} ms`;
      this.gapSelect.append(o);
    }
    this.gapSelect.value = String(this.state.interChunkGapMs);
    this.gapSelect.addEventListener('change', () => {
      this.state.interChunkGapMs = Number(this.gapSelect.value);
      this.emit();
    });
    gapLabel.append(this.gapSelect);

    const totLabel = document.createElement('label');
    totLabel.className = 'field-label';
    totLabel.textContent = 'TOT Guard (anti-timeout cooldown)';

    this.totSelect = document.createElement('select');
    this.totSelect.className = 'select-field';
    const totOptions: ReadonlyArray<{ value: TotGuardMode; text: string }> = [
      { value: '45s', text: '45s (default Baofeng 60s TOT)' },
      { value: '75s', text: '75s (90s TOT radios)' },
      { value: '105s', text: '105s (120s TOT radios)' },
      { value: 'OFF', text: 'OFF (continuous TX)' },
    ];
    for (const opt of totOptions) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      this.totSelect.append(o);
    }
    this.totSelect.value = this.state.totGuard;
    this.totSelect.addEventListener('change', () => {
      this.state.totGuard = this.totSelect.value as TotGuardMode;
      this.updateTotNote();
      this.emit();
    });
    totLabel.append(this.totSelect);

    const fecLabel = document.createElement('label');
    fecLabel.className = 'field-label';
    fecLabel.textContent = 'FEC Parity (GF(256) erasure shards)';

    this.fecSelect = document.createElement('select');
    this.fecSelect.className = 'select-field';
    const fecOptions: ReadonlyArray<{ value: FecParityMode; text: string }> = [
      { value: 'off', text: 'Off (0 parity shards)' },
      { value: 'plus1', text: '+1 parity shard' },
      { value: 'plus2', text: '+2 parity shards' },
      { value: 'pct25', text: '+25% parity shards' },
    ];
    for (const opt of fecOptions) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.text;
      this.fecSelect.append(o);
    }
    this.fecSelect.value = this.state.fecParity;
    this.fecSelect.addEventListener('change', () => {
      this.state.fecParity = this.fecSelect.value as FecParityMode;
      this.emit();
    });
    fecLabel.append(this.fecSelect);

    const ackRow = document.createElement('div');
    ackRow.className = 'sheet-row';

    this.autoAckSwitch = document.createElement('button');
    this.autoAckSwitch.type = 'button';
    this.autoAckSwitch.className = 'btn btn-switch';
    this.autoAckSwitch.setAttribute('role', 'switch');
    this.autoAckSwitch.setAttribute('aria-checked', String(this.state.autoAck));
    this.autoAckSwitch.textContent = 'Auto-ACK decrypted RX';
    this.autoAckSwitch.addEventListener('click', () => {
      this.state.autoAck = !this.state.autoAck;
      this.autoAckSwitch.setAttribute('aria-checked', String(this.state.autoAck));
      this.emit();
    });
    ackRow.append(this.autoAckSwitch);

    this.totNoteEl = document.createElement('p');
    this.totNoteEl.className = 'sheet-help tabular-nums';
    this.updateTotNote();

    timingSec.append(
      timingHeading,
      pilotRow,
      gapLabel,
      totLabel,
      fecLabel,
      ackRow,
      this.totNoteEl,
    );

    // Section 3: Baofeng Field Checklist
    const fieldSec = document.createElement('section');
    fieldSec.className = 'sheet-section';

    const fieldHeading = document.createElement('h3');
    fieldHeading.textContent = 'Baofeng UV-5R / BF-888S checklist';

    const table = document.createElement('table');
    table.className = 'checklist-table';
    table.innerHTML = [
      '<thead><tr><th scope="col">Menu</th><th scope="col">Setting</th><th scope="col">Reason</th></tr></thead>',
      '<tbody>',
      '<tr><td>SQL</td><td>1</td><td>Avoid squelch clipping start tones</td></tr>',
      '<tr><td>VOX</td><td>3 to 5</td><td>Key on 800-2,600 Hz wake burst</td></tr>',
      '<tr><td>SAVE</td><td>OFF (or 1150ms)</td><td>Prevent 1:4 sleep preamble loss</td></tr>',
      '<tr><td>WN</td><td>WIDE</td><td>Full 300-3,000 Hz audio passband</td></tr>',
      '<tr><td>TOT</td><td>60 s+</td><td>Matches configurable TOT guard</td></tr>',
      '<tr><td>ROGER / BEEP</td><td>OFF</td><td>No tail tones corrupting chunks</td></tr>',
      '</tbody>',
    ].join('');

    fieldSec.append(fieldHeading, table);

    // Section 4: Offline .wav Import / File Decode
    const importSec = document.createElement('section');
    importSec.className = 'sheet-section';

    const importHeading = document.createElement('h3');
    importHeading.textContent = 'Offline audio recording test';

    const importHelp = document.createElement('p');
    importHelp.className = 'sheet-help';
    importHelp.textContent =
      'Decode a .wav recording automatically across all 6 simultaneous RX profiles (ggwave FSK + ROBUSTO COFDM) without needing a live microphone.';

    this.wavFileInput = document.createElement('input');
    this.wavFileInput.type = 'file';
    this.wavFileInput.accept = '.wav,audio/wav';
    this.wavFileInput.hidden = true;
    this.wavFileInput.setAttribute('aria-label', 'Import .wav audio recording');

    const importRow = document.createElement('div');
    importRow.className = 'sheet-row';

    this.importWavBtn = document.createElement('button');
    this.importWavBtn.type = 'button';
    this.importWavBtn.className = 'btn';
    this.importWavBtn.textContent = 'Import .wav';
    this.importWavBtn.addEventListener('click', () => {
      if (this.importWavBtn.getAttribute('aria-disabled') === 'true') return;
      this.wavFileInput.click();
    });

    this.importStatusEl = document.createElement('p');
    this.importStatusEl.className = 'sheet-help';
    this.importStatusEl.setAttribute('role', 'status');
    this.importStatusEl.textContent = 'Select a 16-bit/float .wav file to decode offline.';

    this.wavFileInput.addEventListener('change', () => {
      const file = this.wavFileInput.files?.[0];
      if (!file || !this.callbacks.onImportAudioFile) return;
      void this.handleImportFile(file);
    });

    importRow.append(this.wavFileInput, this.importWavBtn);
    importSec.append(importHeading, importHelp, importRow, this.importStatusEl);

    body.append(modSec, timingSec, fieldSec, importSec);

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

    this.controller = attachModalSheetBehavior(this.dialog, chromeEl);
  }

  private updateTotNote(): void {
    this.totNoteEl.textContent =
      this.state.totGuard === 'OFF'
        ? 'Anti-TOT guard OFF: continuous transmit without automatic 2,500 ms cooldown breaks.'
        : `Anti-TOT guard active: pauses TX for 2,500 ms before reaching ${this.state.totGuard} continuous transmit.`;
  }

  private async handleCalibrateVox(): Promise<void> {
    if (!this.callbacks.onCalibrateVoxTone) return;
    if (this.calibrateVoxBtn.getAttribute('aria-disabled') === 'true') return;
    this.calibrateVoxBtn.setAttribute('aria-disabled', 'true');
    this.calibrateVoxBtn.textContent = 'Playing 3s VOX tone...';
    try {
      await this.callbacks.onCalibrateVoxTone();
    } finally {
      this.calibrateVoxBtn.textContent = '3s VOX Calibration Tone';
      this.calibrateVoxBtn.removeAttribute('aria-disabled');
    }
  }

  private async handleImportFile(file: File): Promise<void> {
    if (!this.callbacks.onImportAudioFile) return;
    this.importWavBtn.setAttribute('aria-disabled', 'true');
    this.importStatusEl.textContent = `Decoding ${file.name}...`;
    try {
      const summary = await this.callbacks.onImportAudioFile(file);
      this.importStatusEl.textContent = summary;
    } catch (err) {
      this.importStatusEl.textContent =
        err instanceof Error ? err.message : 'Failed to decode audio file';
    } finally {
      this.wavFileInput.value = '';
      this.importWavBtn.removeAttribute('aria-disabled');
    }
  }

  private emit(): void {
    this.callbacks.onChange({ ...this.state });
  }

  syncState(next: RadioSettingsState): void {
    this.state = { ...next };
    this.profileSelect.value = next.profileId;
    this.gainSelect.value = next.gainProfile;
    this.preEmphSwitch.setAttribute('aria-checked', String(next.preEmphasisCompensation));
    this.themeSwitch.setAttribute('aria-checked', String(next.theme === 'daylight'));
    this.savePilotSwitch.setAttribute('aria-checked', String(next.bf888sSaveMode));
    this.savePilotSwitch.textContent = next.bf888sSaveMode
      ? 'BF-888S SAVE pilot: 1,150 ms'
      : 'Standard VOX pilot: 550 ms';
    this.gapSelect.value = String(next.interChunkGapMs);
    this.totSelect.value = next.totGuard;
    this.fecSelect.value = next.fecParity;
    this.autoAckSwitch.setAttribute('aria-checked', String(next.autoAck));
    this.updateTotNote();
  }

  setRobustoAvailable(available: boolean): void {
    for (const opt of Array.from(this.profileSelect.options)) {
      const profileId = opt.value as RadioProfileId;
      if (isRobustoProfile(profileId)) {
        opt.disabled = !available;
        if (!available && !opt.textContent?.includes('(unavailable)')) {
          opt.textContent = `${opt.textContent} (unavailable)`;
        }
      }
    }
  }

  open(): void {
    this.controller.open();
    this.profileSelect.focus();
  }

  close(): void {
    this.controller.close();
  }

  destroy(): void {
    this.controller.destroy();
    this.dialog.remove();
  }
}
