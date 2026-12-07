import { BAND_HIGH_HZ, BAND_LOW_HZ, type SpectrumBandSnapshot } from '../audio/audio-engine.js';

export const CLIP_THRESHOLD_DBFS = -2;
export const VU_MIN_DBFS = -60;
export const CLIP_LATCH_MS = 2_000;
export const PEAK_HOLD_MS = 1_200;
export const PEAK_DECAY_DB_PER_SEC = 18;

export type UiThemeMode = 'tactical' | 'daylight';

const CANVAS_PALETTES = {
  tactical: {
    bg: '#0B1209',
    idleBar: '#22311D',
    track: '#131D10',
    ok: '#74D65C',
    amber: '#ECA024',
    clip: '#FF7A66',
    peak: '#EEF2E6',
  },
  daylight: {
    bg: '#EEF2E8',
    idleBar: '#B4BFA9',
    track: '#DCE3D2',
    ok: '#1B5E28',
    amber: '#8F4700',
    clip: '#B42318',
    peak: '#141B11',
  },
} as const;

export class VuSpectrumCanvas {
  readonly element: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly dbReadout: HTMLElement;
  private readonly clipAlert: HTMLElement;

  private rmsDbfs = -120;
  private peakDbfs = -120;
  private heldPeakDbfs = VU_MIN_DBFS;
  private heldPeakUpdatedAtMs = 0;
  private clipLatchedUntilMs = 0;
  private txActive = false;
  private rxActive = false;
  private txRmsDbfs = -120;
  private txPeakDbfs = -120;
  private passbandSnrDb: number | null = null;
  private theme: UiThemeMode = 'tactical';

  private spectrum: SpectrumBandSnapshot | null = null;
  private rafId: number | null = null;
  private enabled = false;
  private lastDrawMs = 0;
  private getLiveSpectrum: (() => SpectrumBandSnapshot | null) | null = null;
  private getLiveTxLevel: (() => { readonly rmsDbfs: number; readonly peakDbfs: number } | null) | null = null;

  private readonly onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.hidden) {
      this.cancelPendingRaf();
      return;
    }
    this.ensureLoopRunning();
  };

  constructor(container: HTMLElement) {
    this.element = container;
    this.element.innerHTML = '';

    const meta = document.createElement('div');
    meta.className = 'vu-meta';

    this.dbReadout = document.createElement('span');
    this.dbReadout.className = 'tabular-nums';
    this.dbReadout.textContent = 'VU -60.0 dBFS | 300-3000 Hz';

    this.clipAlert = document.createElement('span');
    this.clipAlert.className = 'vu-alert';
    this.clipAlert.hidden = true;
    this.clipAlert.textContent = 'FM CLIP > -2 dBFS';

    meta.append(this.dbReadout, this.clipAlert);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'vu-canvas';
    this.canvas.width = 480;
    this.canvas.height = 48;
    this.canvas.setAttribute('aria-label', 'Audio VU meter and 300 to 3000 Hz spectrum');
    this.ctx = this.canvas.getContext('2d');

    this.element.append(meta, this.canvas);
    this.draw();
  }

  bindLiveSpectrumProvider(provider: () => SpectrumBandSnapshot | null): void {
    this.getLiveSpectrum = provider;
  }

  bindLiveTxLevelProvider(
    provider: () => { readonly rmsDbfs: number; readonly peakDbfs: number } | null,
  ): void {
    this.getLiveTxLevel = provider;
  }

  setTheme(theme: UiThemeMode): void {
    if (this.theme === theme) return;
    this.theme = theme;
    this.draw();
  }

  setRxActive(active: boolean): void {
    this.rxActive = active;
    if (!active && !this.txActive) {
      this.spectrum = null;
      this.rmsDbfs = -120;
      this.peakDbfs = -120;
      this.refreshReadout(Date.now());
      this.draw();
    }
    this.ensureLoopRunning();
  }

  setTxMode(active: boolean, txRmsDbfs?: number, txPeakDbfs?: number): void {
    this.txActive = active;
    if (txRmsDbfs !== undefined) this.txRmsDbfs = txRmsDbfs;
    if (txPeakDbfs !== undefined) this.txPeakDbfs = txPeakDbfs;
    if (!active && !this.rxActive) {
      this.spectrum = null;
    }
    this.refreshReadout(Date.now());
    this.draw();
    this.ensureLoopRunning();
  }

  setPassbandSnr(snrDb: number | null): void {
    this.passbandSnrDb = snrDb;
    this.refreshReadout(Date.now());
  }

  private hasActiveDecay(now: number): boolean {
    return now < this.clipLatchedUntilMs || this.heldPeakDbfs > VU_MIN_DBFS + 0.1;
  }

  private shouldAnimate(now: number): boolean {
    if (!this.enabled) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    return this.txActive || this.rxActive || this.hasActiveDecay(now);
  }

  private cancelPendingRaf(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private ensureLoopRunning(): void {
    if (this.rafId !== null) return;
    if (!this.shouldAnimate(Date.now())) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private readonly tick = () => {
    this.rafId = null;
    const now = Date.now();
    if (!this.shouldAnimate(now)) {
      this.draw();
      return;
    }

    if (this.getLiveSpectrum) {
      const snap = this.getLiveSpectrum();
      if (snap) {
        this.spectrum = snap;
      }
    }
    if (this.txActive && this.getLiveTxLevel) {
      const txLvl = this.getLiveTxLevel();
      if (txLvl) {
        this.txRmsDbfs = txLvl.rmsDbfs;
        this.txPeakDbfs = txLvl.peakDbfs;
        this.updatePeakAndClip(txLvl.peakDbfs, now);
        this.refreshReadout(now);
      }
    } else {
      const prevHeld = this.heldPeakDbfs;
      const prevClipHidden = this.clipAlert.hidden;
      this.decayPeakAndClip(now);
      if (this.heldPeakDbfs !== prevHeld || this.clipAlert.hidden !== prevClipHidden) {
        this.refreshReadout(now);
      }
    }
    this.draw();
    this.lastDrawMs = now;
    if (this.shouldAnimate(now)) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  };

  start(): void {
    if (!this.enabled) {
      this.enabled = true;
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onVisibilityChange);
      }
    }
    this.ensureLoopRunning();
  }

  stop(): void {
    this.enabled = false;
    this.cancelPendingRaf();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private updatePeakAndClip(peakDbfs: number, now: number): void {
    if (peakDbfs > CLIP_THRESHOLD_DBFS) {
      this.clipLatchedUntilMs = now + CLIP_LATCH_MS;
    }
    if (peakDbfs >= this.heldPeakDbfs) {
      this.heldPeakDbfs = Math.min(0, peakDbfs);
      this.heldPeakUpdatedAtMs = now;
    }
    this.clipAlert.hidden = now >= this.clipLatchedUntilMs;
  }

  private decayPeakAndClip(now: number): void {
    if (now >= this.clipLatchedUntilMs) {
      this.clipAlert.hidden = true;
    }
    if (now - this.heldPeakUpdatedAtMs > PEAK_HOLD_MS && this.lastDrawMs > 0) {
      const dtSec = Math.max(0, (now - this.lastDrawMs) / 1000);
      this.heldPeakDbfs = Math.max(VU_MIN_DBFS, this.heldPeakDbfs - PEAK_DECAY_DB_PER_SEC * dtSec);
    }
  }

  private refreshReadout(now: number): void {
    if (this.txActive) {
      const rmsClamped = Math.max(VU_MIN_DBFS, Math.min(0, this.txRmsDbfs));
      const pkClamped = Math.max(VU_MIN_DBFS, Math.min(0, this.txPeakDbfs));
      this.dbReadout.textContent = `TX ${rmsClamped.toFixed(1)} dBFS (pk ${pkClamped.toFixed(1)})`;
      this.clipAlert.hidden = now >= this.clipLatchedUntilMs;
      return;
    }

    const clamped = Math.max(VU_MIN_DBFS, Math.min(0, this.rmsDbfs));
    const heldClamped = Math.max(VU_MIN_DBFS, Math.min(0, this.heldPeakDbfs));
    const freqText =
      this.spectrum && this.spectrum.peakDb > -80
        ? `${Math.round(this.spectrum.peakFrequencyHz)} Hz`
        : `${BAND_LOW_HZ}-${BAND_HIGH_HZ} Hz`;
    const snrText =
      this.passbandSnrDb !== null ? ` | SNR ${this.passbandSnrDb.toFixed(1)} dB` : '';
    this.dbReadout.textContent = `VU ${clamped.toFixed(1)} dBFS (pk ${heldClamped.toFixed(1)}) | ${freqText}${snrText}`;
    this.clipAlert.hidden = now >= this.clipLatchedUntilMs;
  }

  updateLevels(rmsDbfs: number, peakDbfs: number, nowMs: number = Date.now()): void {
    this.rmsDbfs = rmsDbfs;
    this.peakDbfs = peakDbfs;
    this.updatePeakAndClip(peakDbfs, nowMs);
    this.refreshReadout(nowMs);
    this.ensureLoopRunning();
  }

  updateSpectrumFromBins(snapshot: SpectrumBandSnapshot): void {
    this.spectrum = snapshot;
    this.draw();
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const palette = CANVAS_PALETTES[this.theme];
    const w = this.canvas.width;
    const h = this.canvas.height;

    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, w, h);

    // Top 30px: 300-3,000 Hz narrowband spectrum bars
    const specHeight = 30;
    const barCount = 36;
    const barGap = 2;
    const barW = (w - barGap * (barCount - 1)) / barCount;

    if (this.spectrum && this.spectrum.binsDb.length > 0) {
      const bins = this.spectrum.binsDb;
      for (let i = 0; i < barCount; i++) {
        const startIdx = Math.floor((i * bins.length) / barCount);
        const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) * bins.length) / barCount));
        let maxDb = -120;
        for (let b = startIdx; b < endIdx; b++) {
          const val = bins[b] ?? -120;
          if (val > maxDb) maxDb = val;
        }
        const norm = Math.max(0, Math.min(1, (maxDb + 90) / 80));
        const barH = Math.max(2, Math.round(norm * (specHeight - 4)));
        const x = i * (barW + barGap);
        const y = specHeight - barH;
        ctx.fillStyle =
          maxDb > CLIP_THRESHOLD_DBFS
            ? palette.clip
            : norm > 0.55
              ? palette.amber
              : palette.ok;
        ctx.fillRect(x, y, Math.max(2, barW), barH);
      }
    } else {
      ctx.fillStyle = palette.idleBar;
      for (let i = 0; i < barCount; i++) {
        const x = i * (barW + barGap);
        ctx.fillRect(x, specHeight - 2, Math.max(2, barW), 2);
      }
    }

    // Bottom 12px: VU meter track (-60..0 dBFS)
    const trackY = specHeight + 5;
    const trackH = 10;
    ctx.fillStyle = palette.track;
    ctx.fillRect(0, trackY, w, trackH);

    const activeRms = this.txActive ? this.txRmsDbfs : this.rmsDbfs;
    const activePeak = this.txActive ? this.txPeakDbfs : this.peakDbfs;
    const rmsNorm = Math.max(0, Math.min(1, (activeRms - VU_MIN_DBFS) / -VU_MIN_DBFS));
    const heldNorm = Math.max(
      0,
      Math.min(1, (Math.max(activePeak, this.heldPeakDbfs) - VU_MIN_DBFS) / -VU_MIN_DBFS),
    );
    const fillW = Math.round(rmsNorm * w);
    const clipLatched = Date.now() < this.clipLatchedUntilMs;

    ctx.fillStyle =
      clipLatched || activePeak > CLIP_THRESHOLD_DBFS
        ? palette.clip
        : rmsNorm > 0.72
          ? palette.amber
          : palette.ok;
    ctx.fillRect(0, trackY, fillW, trackH);

    // Sticky peak-hold marker
    const peakX = Math.min(w - 4, Math.max(0, Math.round(heldNorm * w)));
    ctx.fillStyle =
      clipLatched || this.heldPeakDbfs > CLIP_THRESHOLD_DBFS ? palette.clip : palette.peak;
    ctx.fillRect(peakX, trackY, 4, trackH);
  }
}
