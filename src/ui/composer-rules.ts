/** Rules applied before a message leaves the composer. Pure, so they can be unit tested. */

export interface OutgoingDraft {
  readonly text: string;
  readonly hasImage: boolean;
}

export type OutgoingCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** One transmission carries either text or a photo, never both. */
export function checkOutgoingDraft(draft: OutgoingDraft): OutgoingCheck {
  const hasText = draft.text.trim().length > 0;
  if (hasText && draft.hasImage) {
    return { ok: false, message: 'Send text or a photo, not both. Remove one and try again.' };
  }
  if (!hasText && !draft.hasImage) {
    return { ok: false, message: 'Enter a message or attach a photo to transmit' };
  }
  return { ok: true };
}

/** Short label for the transmit choice sheet. */
export function describeDraft(draft: OutgoingDraft, photoBytes: number | null): string {
  if (draft.hasImage) {
    const kb = photoBytes === null ? '' : ` (${(photoBytes / 1024).toFixed(1)} KB)`;
    return `Photo${kb}`;
  }
  const text = draft.text.trim();
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
