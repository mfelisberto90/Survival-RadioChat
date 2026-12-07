import { describe, expect, it, vi } from 'vitest';
import {
  MIC_DENIED_MESSAGE,
  MIC_GUIDES,
  acquireMicStream,
  describeMicError,
  detectBrowser,
  micGuideIdFor,
  queryMicPermission,
} from '../../src/audio/mic-access';

function namedError(name: string, message = ''): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

describe('describeMicError', () => {
  it('tells the user how to unblock a denied or previously blocked microphone', () => {
    expect(describeMicError(namedError('NotAllowedError'))).toBe(MIC_DENIED_MESSAGE);
    expect(MIC_DENIED_MESSAGE).toMatch(/Tap \? to see how to allow it/);
    expect(MIC_DENIED_MESSAGE).toMatch(/tap Listen again/i);
  });

  it('explains insecure context, missing device, busy device and interruption', () => {
    expect(describeMicError(namedError('SecurityError'))).toMatch(/HTTPS/);
    expect(describeMicError(namedError('NotFoundError'))).toMatch(/No microphone found/);
    expect(describeMicError(namedError('DevicesNotFoundError'))).toMatch(/No microphone found/);
    expect(describeMicError(namedError('NotReadableError'))).toMatch(/in use by another app/);
    expect(describeMicError(namedError('AbortError'))).toMatch(/interrupted/);
  });

  it('falls back to the raw message for unknown errors and never returns an empty string', () => {
    expect(describeMicError(namedError('TypeError', 'boom'))).toBe('Microphone unavailable: boom');
    expect(describeMicError(new Error(''))).toBe('Microphone unavailable. Tap Listen again.');
    expect(describeMicError('weird')).toBe('Microphone unavailable. Tap Listen again.');
  });

  it('reads the name from plain objects (DOMException-like)', () => {
    expect(describeMicError({ name: 'NotAllowedError' })).toBe(MIC_DENIED_MESSAGE);
  });
});

describe('acquireMicStream', () => {
  const constraints: MediaStreamConstraints = { audio: { channelCount: { ideal: 1 } }, video: false };

  it('returns the stream on the first attempt when the device accepts the constraints', async () => {
    const stream = { id: 'ok' } as unknown as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    await expect(acquireMicStream({ getUserMedia }, constraints)).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith(constraints);
  });

  it('retries with plain audio once when the ideal constraints are rejected (OverconstrainedError)', async () => {
    const stream = { id: 'retry' } as unknown as MediaStream;
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(namedError('OverconstrainedError'))
      .mockResolvedValueOnce(stream);
    await expect(acquireMicStream({ getUserMedia }, constraints)).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: true, video: false });
  });

  it('does not retry on a permission denial, so the user sees the actionable message', async () => {
    const getUserMedia = vi.fn().mockRejectedValue(namedError('NotAllowedError'));
    await expect(acquireMicStream({ getUserMedia }, constraints)).rejects.toMatchObject({
      name: 'NotAllowedError',
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('throws a clear error when the browser has no mediaDevices.getUserMedia', async () => {
    await expect(acquireMicStream(undefined, constraints)).rejects.toThrow(/not available in this browser/);
    await expect(acquireMicStream({} as never, constraints)).rejects.toThrow(/HTTPS/);
  });
});

const UA = {
  iosSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  iosChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1',
  iosFirefox: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/126.0 Mobile/15E148 Safari/605.1.15',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:126.0) Gecko/126.0 Firefox/126.0',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36',
  desktopSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
};

describe('detectBrowser and guide selection', () => {
  it('identifies the OS and browser family for every supported combination', () => {
    expect(detectBrowser(UA.iosSafari)).toEqual({ os: 'ios', browser: 'safari' });
    expect(detectBrowser(UA.iosChrome)).toEqual({ os: 'ios', browser: 'chrome' });
    expect(detectBrowser(UA.iosFirefox)).toEqual({ os: 'ios', browser: 'firefox' });
    expect(detectBrowser(UA.androidChrome)).toEqual({ os: 'android', browser: 'chrome' });
    expect(detectBrowser(UA.androidFirefox)).toEqual({ os: 'android', browser: 'firefox' });
    expect(detectBrowser(UA.androidSamsung)).toEqual({ os: 'android', browser: 'samsung' });
    expect(detectBrowser(UA.desktopSafari)).toEqual({ os: 'desktop', browser: 'safari' });
    expect(detectBrowser('')).toEqual({ os: 'desktop', browser: 'other' });
  });

  it('maps each detected device to a guide that exists', () => {
    const ids = new Set(MIC_GUIDES.map((g) => g.id));
    for (const ua of Object.values(UA)) {
      const { os, browser } = detectBrowser(ua);
      expect(ids.has(micGuideIdFor(os, browser))).toBe(true);
    }
    expect(micGuideIdFor('ios', 'safari')).toBe('ios-safari');
    expect(micGuideIdFor('android', 'other')).toBe('android-other');
  });

  it('ships unique guide ids and non-empty steps for every guide', () => {
    expect(new Set(MIC_GUIDES.map((g) => g.id)).size).toBe(MIC_GUIDES.length);
    for (const guide of MIC_GUIDES) {
      expect(guide.steps.length).toBeGreaterThan(0);
      for (const step of guide.steps) expect(step.trim().length).toBeGreaterThan(5);
    }
  });
});

describe('queryMicPermission', () => {
  it('reports the browser state without prompting', async () => {
    const query = vi.fn().mockResolvedValue({ state: 'denied' });
    await expect(queryMicPermission({ query })).resolves.toBe('denied');
    expect(query).toHaveBeenCalledWith({ name: 'microphone' });
  });

  it('returns unknown where the Permissions API is missing or throws (older iOS)', async () => {
    await expect(queryMicPermission(undefined)).resolves.toBe('unknown');
    const query = vi.fn().mockRejectedValue(new TypeError('not supported'));
    await expect(queryMicPermission({ query })).resolves.toBe('unknown');
    const weird = vi.fn().mockResolvedValue({ state: 'something' });
    await expect(queryMicPermission({ query: weird })).resolves.toBe('unknown');
  });
});
