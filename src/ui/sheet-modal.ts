const openSheetCounts = new WeakMap<HTMLElement, number>();

export function syncBackgroundInert(chromeEl: HTMLElement | null): void {
  if (!chromeEl) return;
  const count = openSheetCounts.get(chromeEl) ?? 0;
  chromeEl.inert = count > 0;
}

function isElementFocusable(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.hasAttribute('disabled') || el.hidden) return false;
  if (el.closest('[inert], [hidden]')) return false;
  return el.getClientRects().length > 0;
}

function restoreFocusAfterClose(
  openerEl: HTMLElement | null,
  chromeEl: HTMLElement | null,
): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) {
    if (isElementFocusable(active)) {
      return;
    }
  }
  if (isElementFocusable(openerEl)) {
    openerEl.focus({ preventScroll: true });
    return;
  }
  const fallback =
    chromeEl?.querySelector<HTMLElement>(
      '.top-actions button:not([hidden]):not([disabled]), [data-primary-cta="true"]:not([disabled]), button:not([hidden]):not([disabled])',
    ) ?? null;
  if (isElementFocusable(fallback)) {
    fallback.focus({ preventScroll: true });
  }
}

export function attachModalSheetBehavior(
  dialog: HTMLDialogElement,
  chromeEl: HTMLElement | null,
  onAfterClose?: () => void,
): { open: () => void; close: () => void; destroy: () => void } {
  let isCurrentlyOpen = false;
  let pressedOutside = false;
  let openerEl: HTMLElement | null = null;

  const acquireOpenState = () => {
    if (isCurrentlyOpen) return;
    isCurrentlyOpen = true;
    if (chromeEl) {
      openSheetCounts.set(chromeEl, (openSheetCounts.get(chromeEl) ?? 0) + 1);
      syncBackgroundInert(chromeEl);
    }
  };

  const releaseOpenState = () => {
    if (!isCurrentlyOpen) return;
    isCurrentlyOpen = false;
    if (chromeEl) {
      const next = Math.max(0, (openSheetCounts.get(chromeEl) ?? 0) - 1);
      openSheetCounts.set(chromeEl, next);
      syncBackgroundInert(chromeEl);
    }
  };

  const isPointerOutside = (e: PointerEvent): boolean => {
    const surface = dialog.querySelector('.sheet-surface');
    if (!surface) return false;
    const r = surface.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  const onPointerDown = (e: PointerEvent) => {
    pressedOutside = isPointerOutside(e);
  };

  const onPointerUp = (e: PointerEvent) => {
    if (pressedOutside && isPointerOutside(e)) {
      releaseOpenState();
      if (dialog.open) {
        dialog.close('backdrop');
      }
    }
    pressedOutside = false;
  };

  // Synchronous inert release on Escape ('cancel') so native dialog close can restore focus
  const onCancel = () => {
    releaseOpenState();
  };

  const onClose = () => {
    releaseOpenState();
    dialog.returnValue = '';
    onAfterClose?.();
    const savedOpener = openerEl;
    openerEl = null;
    restoreFocusAfterClose(savedOpener, chromeEl);
  };

  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointerup', onPointerUp);
  dialog.addEventListener('cancel', onCancel);
  dialog.addEventListener('close', onClose);

  return {
    open() {
      if (dialog.open) return;
      openerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      acquireOpenState();
      dialog.showModal();
    },
    close() {
      releaseOpenState();
      if (!dialog.open) return;
      dialog.close('dismiss');
    },
    destroy() {
      releaseOpenState();
      if (dialog.open) {
        dialog.close('destroy');
      }
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onClose);
      openerEl = null;
    },
  };
}
