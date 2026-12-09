import { EditorSelection, EditorState } from "@codemirror/state";
import type { ChangeSet, Extension, Text, TransactionSpec } from "@codemirror/state";

/**
 * Pending image attachments live **inside the composer document**, one
 * private-use character per image, separated by a single space (so each image
 * is one word for `w`/`e`/`b` rather than a run of symbols).
 *
 * The composer is a real editor carrying the notes area's vim engine, so the
 * only way an image can be a motion target is to be a character: `j`/`k` can
 * reach its line, `w`/`e`/`b` cross it as one unit (a private-use code point
 * is neither whitespace nor a word character, so the engine's word classes
 * make it a symbol of exactly one character), `x`/`dd`/Backspace/Delete
 * remove it, and undo puts it back. Holding the images in React state and
 * intercepting vim keys outside the document would be a second vim model,
 * which this repo rejects (see AgentComposer's header).
 *
 * A token's image data cannot live in the document (base64 in the text would
 * turn every motion into a scan of megabytes), so the composer keeps a
 * registry keyed by the token's slot; this module owns the format and the
 * document-shape rules, the registry stays in the component.
 *
 * Document shape: **line 1 is the attachment row and holds nothing but
 * tokens; when it exists it is always followed by a line break, and the
 * user's text starts on line 2.** That is what keeps the row visually above
 * the prompt, like the thumbnail strip it replaces. `attachmentEdit` is the
 * transaction filter that keeps the shape:
 *
 *  - text may not be typed into the row (the spec: the only operation on an
 *    image line is deletion);
 *  - the row may not be pushed off line 1 or split onto several lines;
 *  - deleting the last image also removes the now empty row, so the text
 *    moves back to the top instead of leaving a blank first line.
 */

/** First code point of the token range (Unicode private use area). */
export const IMAGE_TOKEN_BASE = 0xe000;
/** Last code point of the token range. */
export const IMAGE_TOKEN_END = 0xf8ff;
/** How many distinct tokens one composer can hand out at a time. */
export const IMAGE_TOKEN_SLOTS = IMAGE_TOKEN_END - IMAGE_TOKEN_BASE + 1;

/** The slot a character carries, or null when it is not an image token. */
export function imageTokenSlot(ch: string | undefined): number | null {
  if (!ch) return null;
  const code = ch.charCodeAt(0);
  return code >= IMAGE_TOKEN_BASE && code <= IMAGE_TOKEN_END ? code - IMAGE_TOKEN_BASE : null;
}

export function isImageToken(ch: string | undefined): boolean {
  return imageTokenSlot(ch) !== null;
}

/** The character of a slot (the caller keeps slots unique, see the registry). */
export function imageToken(slot: number): string {
  return String.fromCharCode(IMAGE_TOKEN_BASE + slot);
}

/** Whether a line holds at least one image. */
export function hasImageToken(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (isImageToken(text[i])) return true;
  return false;
}

/** The text without its attachment tokens (what the model reads). */
export function stripImageTokens(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) if (!isImageToken(text[i])) out += text[i];
  return out;
}

/**
 * The user's prompt inside a document: everything after the attachment row.
 * A document without a row is all prompt.
 */
export function promptText(doc: string): string {
  const firstLine = doc.split("\n", 1)[0] ?? "";
  if (!hasImageToken(firstLine)) return doc;
  return doc.length > firstLine.length ? doc.slice(firstLine.length + 1) : "";
}

/** The prompt part of a document given as a Text (the filter's hot path). */
export function promptTextOf(doc: Text): string {
  const first = doc.line(1);
  if (!hasImageToken(first.text)) return doc.toString();
  return doc.length > first.to ? doc.sliceString(first.to + 1) : "";
}

/**
 * Where the prompt begins: 0, or just after the attachment row when the
 * document has one. A decoration that belongs to the prompt (the `/name`
 * skill pill) anchors here, so the row above it is never mistaken for text.
 */
export function promptStartOf(doc: Text): number {
  const first = doc.line(1);
  if (!hasImageToken(first.text)) return 0;
  return doc.length > first.to ? first.to + 1 : doc.length;
}

/** What a transaction does to the document's attachment shape. */
export type AttachmentEdit =
  | { kind: "keep" }
  | { kind: "reject" }
  /** The row lost its last image: delete the leftover separator at `at`. */
  | { kind: "tidy"; at: number }
  /** The row lost its separator: put one back at `at`. */
  | { kind: "separate"; at: number };

/**
 * Review one document change against the shape above. `old` and `next` are
 * the documents before and after the change; positions in the result are in
 * `next` (the intermediate document), which is what a sequential spec in the
 * transaction filter expects.
 */
export function reviewAttachmentEdit(old: Text, next: Text, changes: ChangeSet): AttachmentEdit {
  const oldRow = old.line(1);
  if (!hasImageToken(oldRow.text)) return { kind: "keep" };

  // The row is line 1 and only line 1. A line break inserted before the row's
  // end (typing above it, splitting it) pushes tokens down, and the prompt
  // would then carry them into what the model reads. A replacement that
  // starts with a whole row (restoring a message) is not such a split.
  let split = false;
  changes.iterChanges((fromA, _toA, _fromB, _toB, inserted) => {
    if (fromA >= oldRow.to) return; // below the row: the prompt's own newline
    const text = inserted.toString();
    const breakAt = text.indexOf("\n");
    if (breakAt >= 0 && !hasImageToken(text.slice(0, breakAt))) split = true;
  });
  if (split) return { kind: "reject" };

  const separatorAt = oldRow.to;
  const separatorExists = separatorAt < old.length;
  // The separator character is gone when a change covers it — `dd` of the
  // row, `dd` of the line below it, `J`, a Backspace at the prompt's start.
  // A plain insertion above it (more tokens, a new line) leaves it in place.
  let separatorGone = false;
  if (separatorExists) {
    changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= separatorAt && toA >= separatorAt + 1) separatorGone = true;
    });
  }

  const row = next.line(1);
  if (hasImageToken(row.text)) {
    // Text typed into the row (insert mode on the image line) is not an
    // operation the row supports; deletion is. The spaces between tokens are
    // the row's own separators (each image is a word for w/e/b).
    if (stripImageTokens(row.text).trim() !== "") return { kind: "reject" };
    // Deleting the text line with `dd` takes the separator with it; the row
    // must keep one or the prompt has nowhere to start.
    if (separatorGone) {
      return next.lines === 1 ? { kind: "separate", at: row.to } : { kind: "keep" };
    }
    return { kind: "keep" };
  }

  // The row lost its last image.
  if (separatorGone) return { kind: "keep" }; // `dd` removed the whole row
  if (row.text !== "") return { kind: "reject" }; // joined with the prompt
  if (next.lines < 2) return { kind: "keep" };
  return { kind: "tidy", at: row.to };
}

/**
 * The composer extension that enforces the document shape: reject edits that
 * would break it, and repair the separator when the last image leaves.
 */
export function attachmentShape(): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    const edit = reviewAttachmentEdit(tr.startState.doc, tr.newDoc, tr.changes);
    switch (edit.kind) {
      case "keep":
        return tr;
      case "reject":
        return [];
      case "tidy":
        return [tr, { sequential: true, changes: { from: edit.at, to: edit.at + 1 } }];
      case "separate":
        return [
          tr,
          {
            sequential: true,
            changes: { from: edit.at, insert: "\n" },
            selection: EditorSelection.cursor(edit.at + 1),
          } satisfies TransactionSpec,
        ];
    }
  });
}
