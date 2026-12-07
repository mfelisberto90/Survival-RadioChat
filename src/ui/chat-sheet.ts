import type { ChatEntry } from './chat-log.js';
import { attachModalSheetBehavior } from './sheet-modal.js';

/**
 * Full-screen conversation view in bubbles. The composer is mounted in the footer by the app,
 * so text and photos are sent from here with the same transmit rules.
 */
export class ChatSheet {
  private readonly dialog: HTMLDialogElement;
  private readonly controller: { open: () => void; close: () => void; destroy: () => void };
  private readonly listEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  private readonly composerHost: HTMLElement;

  constructor(parent: HTMLElement, chromeEl: HTMLElement | null) {
    this.dialog = document.createElement('dialog');
    this.dialog.className = 'tactical-sheet chat-sheet';
    this.dialog.setAttribute('closedby', 'any');
    this.dialog.setAttribute('aria-labelledby', 'chat-title');

    const surface = document.createElement('div');
    surface.className = 'sheet-surface chat-surface';

    const header = document.createElement('div');
    header.className = 'sheet-header';

    const title = document.createElement('h2');
    title.id = 'chat-title';
    title.className = 'sheet-title';
    title.textContent = 'Chat';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-compact';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => this.close());
    header.append(title, closeBtn);

    this.listEl = document.createElement('div');
    this.listEl.className = 'chat-list';
    this.listEl.setAttribute('role', 'log');
    this.listEl.setAttribute('aria-live', 'polite');

    this.emptyEl = document.createElement('p');
    this.emptyEl.className = 'chat-empty';
    this.emptyEl.textContent =
      'No messages yet. Write below, then tap Transmit. Keys stay in RAM and disappear on Zeroize.';

    this.composerHost = document.createElement('div');
    this.composerHost.className = 'chat-composer';

    surface.append(header, this.listEl, this.composerHost);
    this.dialog.append(surface);
    parent.append(this.dialog);

    this.controller = attachModalSheetBehavior(this.dialog, chromeEl);
  }

  get composerElement(): HTMLElement {
    return this.composerHost;
  }

  open(): void {
    this.controller.open();
    this.scrollToEnd();
  }

  close(): void {
    this.controller.close();
  }

  destroy(): void {
    this.controller.destroy();
    this.dialog.remove();
  }

  render(entries: readonly ChatEntry[]): void {
    this.listEl.replaceChildren();
    this.emptyEl.remove();
    if (entries.length === 0) {
      this.listEl.append(this.emptyEl);
      return;
    }
    for (const entry of entries) {
      this.listEl.append(this.bubble(entry));
    }
    this.scrollToEnd();
  }

  private bubble(entry: ChatEntry): HTMLElement {
    const row = document.createElement('div');
    row.className = 'chat-row';
    row.dataset['direction'] = entry.direction;

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.dataset['transport'] = entry.transport;

    if (entry.locked) {
      bubble.dataset['locked'] = 'true';
      const note = document.createElement('p');
      note.className = 'chat-text';
      note.textContent = 'Encrypted message. Enter the code in Keys to read it.';
      bubble.append(note);
    } else {
      if (entry.text) {
        const text = document.createElement('p');
        text.className = 'chat-text';
        text.textContent = entry.text;
        bubble.append(text);
      }
      if (entry.imageUrl) {
        const img = document.createElement('img');
        img.className = 'chat-image';
        img.alt = entry.direction === 'out' ? 'Photo you sent' : 'Photo received';
        img.src = entry.imageUrl;
        bubble.append(img);
      }
    }

    const meta = document.createElement('span');
    meta.className = 'chat-meta';
    const label = entry.transport === 'plain' ? 'PLAIN' : 'ENCRYPTED';
    const time = new Date(entry.timestampMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    meta.textContent = `${label} · ${time}`;
    bubble.append(meta);

    row.append(bubble);
    return row;
  }

  private scrollToEnd(): void {
    this.listEl.scrollTop = this.listEl.scrollHeight;
  }
}
