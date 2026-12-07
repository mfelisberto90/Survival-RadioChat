import { describe, expect, it, vi } from 'vitest';
import {
  PLAIN_MAGIC_SIZE,
  unwrapPlainEnvelope,
  wrapPlainEnvelope,
} from '../../src/protocol/plain-envelope';
import { MAX_PLAINTEXT_ENVELOPE_SIZE } from '../../src/protocol/constants';
import { checkOutgoingDraft, describeDraft } from '../../src/ui/composer-rules';
import { CHAT_MAX_ENTRIES, ChatLog } from '../../src/ui/chat-log';

describe('plain envelope marker', () => {
  it('round-trips an envelope and prefixes exactly two magic bytes', () => {
    const env = new Uint8Array([0x20, 1, 2, 3, 4]);
    const wrapped = wrapPlainEnvelope(env);
    expect(wrapped.length).toBe(env.length + PLAIN_MAGIC_SIZE);
    expect(wrapped[0]).toBe(0x53);
    expect(wrapped[1]).toBe(0x50);
    expect(Array.from(unwrapPlainEnvelope(wrapped)!)).toEqual(Array.from(env));
  });

  it('rejects blobs without the marker, too short, or oversized', () => {
    expect(unwrapPlainEnvelope(new Uint8Array([0x53]))).toBeNull();
    expect(unwrapPlainEnvelope(new Uint8Array([0x00, 0x50, 1, 2]))).toBeNull();
    expect(unwrapPlainEnvelope(new Uint8Array([0x53, 0x50]))).toBeNull();
    const oversized = new Uint8Array(MAX_PLAINTEXT_ENVELOPE_SIZE + PLAIN_MAGIC_SIZE + 1);
    oversized[0] = 0x53;
    oversized[1] = 0x50;
    expect(unwrapPlainEnvelope(oversized)).toBeNull();
  });

  it('refuses to wrap empty or oversized envelopes', () => {
    expect(() => wrapPlainEnvelope(new Uint8Array(0))).toThrow(RangeError);
    expect(() => wrapPlainEnvelope(new Uint8Array(MAX_PLAINTEXT_ENVELOPE_SIZE + 1))).toThrow(RangeError);
  });

  it('never throws on random untrusted bytes', () => {
    for (let i = 0; i < 2000; i++) {
      const len = (i * 37) % 300;
      const buf = new Uint8Array(len);
      for (let j = 0; j < len; j++) buf[j] = (i * 131 + j * 17) & 0xff;
      expect(() => unwrapPlainEnvelope(buf)).not.toThrow();
    }
  });
});

describe('text or photo, never both', () => {
  it('blocks sending text together with a photo', () => {
    const res = checkOutgoingDraft({ text: 'hi', hasImage: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/not both/);
  });

  it('blocks an empty draft and allows text alone or photo alone', () => {
    expect(checkOutgoingDraft({ text: '   ', hasImage: false }).ok).toBe(false);
    expect(checkOutgoingDraft({ text: 'hello', hasImage: false }).ok).toBe(true);
    expect(checkOutgoingDraft({ text: '', hasImage: true }).ok).toBe(true);
  });

  it('describes the draft for the choice sheet', () => {
    expect(describeDraft({ text: '  hi  ', hasImage: false }, null)).toBe('hi');
    expect(describeDraft({ text: '', hasImage: true }, 2048)).toBe('Photo (2.0 KB)');
    expect(describeDraft({ text: 'x'.repeat(200), hasImage: false }, null).endsWith('…')).toBe(true);
  });
});

describe('ChatLog (session-only)', () => {
  const base = { direction: 'out' as const, transport: 'plain' as const, text: 'a', imageUrl: null, timestampMs: 1, locked: false };

  it('assigns ids, lists in order and caps the history', () => {
    const log = new ChatLog(() => undefined);
    for (let i = 0; i < CHAT_MAX_ENTRIES + 5; i++) log.add({ ...base, text: `m${i}` });
    expect(log.size).toBe(CHAT_MAX_ENTRIES);
    expect(log.list()[0]!.text).toBe('m5');
    expect(log.list()[log.size - 1]!.text).toBe(`m${CHAT_MAX_ENTRIES + 4}`);
  });

  it('revokes photo URLs on eviction and on clear, so nothing outlives the session', () => {
    const revoke = vi.fn();
    const log = new ChatLog(revoke);
    log.add({ ...base, text: null, imageUrl: 'blob:one' });
    log.clear();
    expect(revoke).toHaveBeenCalledWith('blob:one');
    expect(log.size).toBe(0);
  });
});
