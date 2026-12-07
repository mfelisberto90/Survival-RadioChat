/**
 * In-memory conversation for the chat screen. It is session-only: nothing is persisted,
 * and clear() (called on Zeroize) revokes every photo object URL it created.
 */

export type ChatDirection = 'out' | 'in';
export type ChatTransport = 'plain' | 'encrypted';

export interface ChatEntry {
  readonly id: number;
  readonly direction: ChatDirection;
  readonly transport: ChatTransport;
  readonly text: string | null;
  readonly imageUrl: string | null;
  readonly timestampMs: number;
  readonly locked: boolean;
}

export const CHAT_MAX_ENTRIES = 200;

export class ChatLog {
  private entries: ChatEntry[] = [];
  private nextId = 1;
  private readonly revoke: (url: string) => void;

  constructor(revoke: (url: string) => void = (url) => URL.revokeObjectURL(url)) {
    this.revoke = revoke;
  }

  add(entry: Omit<ChatEntry, 'id'>): ChatEntry {
    const full: ChatEntry = { ...entry, id: this.nextId++ };
    this.entries.push(full);
    while (this.entries.length > CHAT_MAX_ENTRIES) {
      const dropped = this.entries.shift();
      if (dropped?.imageUrl) this.revoke(dropped.imageUrl);
    }
    return full;
  }

  list(): readonly ChatEntry[] {
    return this.entries;
  }

  clear(): void {
    for (const entry of this.entries) {
      if (entry.imageUrl) this.revoke(entry.imageUrl);
    }
    this.entries = [];
  }

  get size(): number {
    return this.entries.length;
  }
}
