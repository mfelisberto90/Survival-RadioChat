/**
 * Microphone acquisition, permission state and per-browser guidance.
 *
 * Browsers only show the permission prompt when getUserMedia runs inside a user gesture
 * (a tap on Listen or "Allow microphone"). A site that was denied before is rejected silently
 * with NotAllowedError and no prompt appears, so every failure here says what to do next.
 */

export interface MicMediaDevices {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
}

export interface MicPermissionsApi {
  query(descriptor: { name: PermissionName }): Promise<{ state: string }>;
}

export type MicPermissionState = 'granted' | 'denied' | 'prompt' | 'unknown';
export type PlatformOs = 'ios' | 'android' | 'desktop';
export type BrowserFamily = 'safari' | 'chrome' | 'firefox' | 'samsung' | 'other';

/** Shown inside the help sheet when microphone access is refused or blocked for this site. */
export const MIC_DENIED_MESSAGE =
  'Microphone blocked for this site. Tap ? to see how to allow it, then tap Listen again.';

/** Short warning shown in the status line; the full steps live in the help sheet. */
export const MIC_DENIED_STATUS = 'Mic blocked. Tap ? to allow it.';

/** Maps a getUserMedia / environment failure to a message the user can act on. */
export function describeMicError(err: unknown): string {
  const name =
    err instanceof Error
      ? err.name
      : typeof err === 'object' && err !== null && 'name' in err
        ? String((err as { name: unknown }).name)
        : '';
  const detail = err instanceof Error && err.message ? err.message : '';

  switch (name) {
    case 'NotAllowedError':
      return MIC_DENIED_MESSAGE;
    case 'SecurityError':
      return 'Microphone needs a secure connection (HTTPS). Open the official HTTPS link of the app.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone found on this device.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'The microphone is in use by another app. Close the other app and tap Listen again.';
    case 'AbortError':
      return 'Microphone start was interrupted. Tap Listen again.';
    default:
      return detail ? `Microphone unavailable: ${detail}` : 'Microphone unavailable. Tap Listen again.';
  }
}

/**
 * Requests the microphone. If the device rejects the ideal constraints (OverconstrainedError,
 * common on some Android phones), retries once with a plain `{ audio: true }` request.
 */
export async function acquireMicStream(
  mediaDevices: MicMediaDevices | undefined,
  constraints: MediaStreamConstraints,
): Promise<MediaStream> {
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
    throw new Error(
      'Microphone is not available in this browser. Use the latest Chrome, Safari or Firefox over HTTPS.',
    );
  }
  try {
    return await mediaDevices.getUserMedia(constraints);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return await mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw err;
  }
}

/** Reads the microphone permission without prompting. Returns 'unknown' where unsupported (e.g. older iOS). */
export async function queryMicPermission(
  permissions: MicPermissionsApi | undefined,
): Promise<MicPermissionState> {
  if (!permissions || typeof permissions.query !== 'function') return 'unknown';
  try {
    const status = await permissions.query({ name: 'microphone' as PermissionName });
    return status.state === 'granted' || status.state === 'denied' || status.state === 'prompt'
      ? status.state
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Identifies the device and browser from a user agent string. */
export function detectBrowser(userAgent: string): { os: PlatformOs; browser: BrowserFamily } {
  const os: PlatformOs = /iPhone|iPad|iPod/.test(userAgent)
    ? 'ios'
    : /Android/.test(userAgent)
      ? 'android'
      : 'desktop';

  let browser: BrowserFamily = 'other';
  if (/SamsungBrowser/.test(userAgent)) browser = 'samsung';
  else if (/FxiOS|Firefox\//.test(userAgent)) browser = 'firefox';
  else if (/CriOS|EdgiOS|EdgA\/|Chrome\/|Chromium\//.test(userAgent)) browser = 'chrome';
  else if (/Safari\//.test(userAgent)) browser = 'safari';

  return { os, browser };
}

export interface MicGuide {
  readonly id: string;
  readonly title: string;
  readonly steps: readonly string[];
}

/** Step-by-step permission instructions. Paths are the ones each platform currently shows. */
export const MIC_GUIDES: readonly MicGuide[] = [
  {
    id: 'ios-safari',
    title: 'Safari on iPhone',
    steps: [
      'Tap the "aA" button in the address bar.',
      'Tap "Website Settings", then set Microphone to Allow.',
      'Reload the page and tap Listen.',
      'If there is no Microphone option: iPhone Settings → Apps → Safari → Microphone → Allow.',
    ],
  },
  {
    id: 'ios-chrome',
    title: 'Chrome on iPhone',
    steps: [
      'Chrome on iPhone uses Apple’s Safari engine, so the iPhone setting controls the microphone.',
      'iPhone Settings → Apps → Chrome → Microphone → turn on.',
      'Reopen Chrome, reload the page and tap Listen.',
    ],
  },
  {
    id: 'ios-firefox',
    title: 'Firefox on iPhone',
    steps: [
      'Firefox on iPhone also uses Apple’s Safari engine, so the iPhone setting controls the microphone.',
      'iPhone Settings → Apps → Firefox → Microphone → turn on.',
      'Reopen Firefox, reload the page and tap Listen.',
    ],
  },
  {
    id: 'android-chrome',
    title: 'Chrome on Android',
    steps: [
      'Tap the lock icon next to the address.',
      'Tap Permissions (or Site settings), then set Microphone to Allow.',
      'Reload the page and tap Listen.',
      'If the site was blocked before, Chrome will not ask again until you change it here.',
    ],
  },
  {
    id: 'android-firefox',
    title: 'Firefox on Android',
    steps: [
      'Tap the icon on the left of the address bar and open the site permissions.',
      'Set Microphone to Allow.',
      'Reload the page and tap Listen.',
      'Alternative: Android Settings → Apps → Firefox → Permissions → Microphone → Allow.',
    ],
  },
  {
    id: 'android-samsung',
    title: 'Samsung Internet',
    steps: [
      'Android Settings → Apps → Samsung Internet → Permissions → Microphone → Allow.',
      'Reload the page and tap Listen.',
    ],
  },
  {
    id: 'android-other',
    title: 'Other browser on Android',
    steps: [
      'Android Settings → Apps → your browser → Permissions → Microphone → Allow.',
      'Reload the page and tap Listen.',
    ],
  },
  {
    id: 'android-installed-app',
    title: 'Installed app (Home Screen icon) on Android',
    steps: [
      'Android Settings → Apps → RadioChat → Permissions → Microphone → Allow.',
    ],
  },
  {
    id: 'desktop',
    title: 'Desktop browser',
    steps: [
      'Click the lock or site icon in the address bar.',
      'Set Microphone to Allow.',
      'Reload the page and tap Listen.',
    ],
  },
];

/** Picks the guide that matches the detected platform. */
export function micGuideIdFor(os: PlatformOs, browser: BrowserFamily): string {
  if (os === 'ios') {
    if (browser === 'chrome') return 'ios-chrome';
    if (browser === 'firefox') return 'ios-firefox';
    return 'ios-safari';
  }
  if (os === 'android') {
    if (browser === 'chrome') return 'android-chrome';
    if (browser === 'firefox') return 'android-firefox';
    if (browser === 'samsung') return 'android-samsung';
    return 'android-other';
  }
  return 'desktop';
}
