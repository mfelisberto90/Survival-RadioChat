/**
 * Tracks whether the app has saved itself for offline use, so people can open the link
 * once and keep using it without installing anything.
 */

export type OfflineState = 'checking' | 'saving' | 'saved' | 'unsupported';

export interface OfflineCopy {
  /** Short prefix for the status line, before " | Standby". */
  readonly status: string;
  /** One sentence for the quick-start card. */
  readonly note: string;
}

export function describeOfflineState(state: OfflineState): OfflineCopy {
  switch (state) {
    case 'saved':
      return {
        status: 'Offline ready',
        note: 'Saved on this phone. Works without internet, no install needed.',
      };
    case 'saving':
      return {
        status: 'Saving app',
        note: 'Saving to this phone for offline use. Keep this page open a moment.',
      };
    case 'unsupported':
      return {
        status: 'Online only',
        note: "This browser can't save the app. Keep this page open while you use it.",
      };
    case 'checking':
      return { status: 'Starting', note: 'No internet needed once saved.' };
  }
}

export interface ServiceWorkerContainerLike {
  readonly controller: unknown;
  readonly ready: Promise<unknown>;
}

/**
 * Reports 'saved' straight away when a service worker already controls the page, otherwise
 * 'saving' until the worker is active. Workbox finishes the precache during install, so an
 * active worker means every file is on the device.
 */
export function watchOfflineState(
  container: ServiceWorkerContainerLike | undefined,
  onChange: (state: OfflineState) => void,
): void {
  if (!container) {
    onChange('unsupported');
    return;
  }
  onChange(container.controller ? 'saved' : 'saving');
  container.ready.then(
    () => onChange('saved'),
    () => onChange('unsupported'),
  );
}

export interface PersistentStorageLike {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}

/**
 * Asks the browser to keep the saved app instead of evicting it after a period without use.
 * Resolves to null when the API is missing or fails. Never throws.
 */
export async function requestPersistentStorage(
  storage: PersistentStorageLike | undefined,
): Promise<boolean | null> {
  if (!storage || typeof storage.persist !== 'function') return null;
  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted())) return true;
    return await storage.persist();
  } catch {
    return null;
  }
}
