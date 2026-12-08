import { describe, expect, it, vi } from 'vitest';
import {
  describeOfflineState,
  requestPersistentStorage,
  watchOfflineState,
  type OfflineState,
} from '../../src/pwa/offline-status.js';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('describeOfflineState', () => {
  it('tells the user the app is saved and needs no install', () => {
    const copy = describeOfflineState('saved');
    expect(copy.status).toBe('Offline ready');
    expect(copy.note).toContain('no install needed');
  });

  it('never claims offline readiness before the app is saved', () => {
    for (const state of ['checking', 'saving', 'unsupported'] as const) {
      expect(describeOfflineState(state).status).not.toContain('Offline ready');
    }
  });
});

describe('watchOfflineState', () => {
  it('reports saving, then saved once the service worker is active', async () => {
    const seen: OfflineState[] = [];
    let activate: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      activate = resolve;
    });
    watchOfflineState({ controller: null, ready }, (s) => seen.push(s));
    expect(seen).toEqual(['saving']);
    activate();
    await flush();
    expect(seen).toEqual(['saving', 'saved']);
  });

  it('reports saved straight away on a repeat visit', async () => {
    const seen: OfflineState[] = [];
    watchOfflineState({ controller: {}, ready: Promise.resolve() }, (s) => seen.push(s));
    expect(seen[0]).toBe('saved');
    await flush();
    expect(seen.every((s) => s === 'saved')).toBe(true);
  });

  it('reports unsupported without a service worker container', () => {
    const onChange = vi.fn();
    watchOfflineState(undefined, onChange);
    expect(onChange).toHaveBeenCalledWith('unsupported');
  });

  it('reports unsupported when the ready promise rejects', async () => {
    const seen: OfflineState[] = [];
    watchOfflineState({ controller: null, ready: Promise.reject(new Error('blocked')) }, (s) =>
      seen.push(s),
    );
    await flush();
    expect(seen).toEqual(['saving', 'unsupported']);
  });
});

describe('requestPersistentStorage', () => {
  it('returns null when the Storage API is missing', async () => {
    await expect(requestPersistentStorage(undefined)).resolves.toBeNull();
    await expect(requestPersistentStorage({})).resolves.toBeNull();
  });

  it('skips the request when storage is already persistent', async () => {
    const persist = vi.fn(async () => true);
    await expect(
      requestPersistentStorage({ persist, persisted: async () => true }),
    ).resolves.toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it('asks for persistence and returns the browser answer', async () => {
    await expect(
      requestPersistentStorage({ persist: async () => false, persisted: async () => false }),
    ).resolves.toBe(false);
    await expect(requestPersistentStorage({ persist: async () => true })).resolves.toBe(true);
  });

  it('never throws when the browser rejects', async () => {
    await expect(
      requestPersistentStorage({
        persist: async () => {
          throw new Error('SecurityError');
        },
      }),
    ).resolves.toBeNull();
  });
});
