import { describe, expect, it } from "vitest";
import { ChangeSet, Text } from "@codemirror/state";
import type { ChangeSpec } from "@codemirror/state";
import {
  hasImageToken,
  imageToken,
  imageTokenSlot,
  isImageToken,
  promptText,
  reviewAttachmentEdit,
  stripImageTokens,
} from "./attachments";

/**
 * The attachment row's model: one private-use character per image on the
 * document's first line, the prompt below it. The rules locked here are the
 * ones the transaction filter enforces — an image is reachable by the
 * keyboard exactly because it is a character, and the document shape is what
 * keeps the row visually above the prompt.
 */

const text = (doc: string): Text => Text.of(doc.split("\n"));

function review(oldDoc: string, spec: ChangeSpec) {
  const old = text(oldDoc);
  const changes = ChangeSet.of(spec, old.length);
  return reviewAttachmentEdit(old, changes.apply(old), changes);
}

describe("tokens", () => {
  it("round-trips a slot and identifies only its own range", () => {
    expect(imageToken(0)).toBe(String.fromCharCode(0xe000));
    expect(imageTokenSlot(imageToken(37))).toBe(37);
    expect(isImageToken(imageToken(5))).toBe(true);
    expect(isImageToken("a")).toBe(false);
    expect(isImageToken("\n")).toBe(false);
    expect(imageTokenSlot(undefined)).toBe(null);
  });

  it("keeps the prompt and drops the row", () => {
    expect(stripImageTokens(`${imageToken(0)}${imageToken(1)}问题`)).toBe("问题");
    expect(stripImageTokens("问题")).toBe("问题");
    expect(promptText(`${imageToken(0)} ${imageToken(1)}\n你要问什么`)).toBe("你要问什么");
    expect(promptText(`${imageToken(0)}\n`)).toBe("");
    expect(promptText(imageToken(0))).toBe("");
    expect(promptText("只有文字")).toBe("只有文字");
    expect(hasImageToken(`${imageToken(2)}\n`)).toBe(true);
  });
});

describe("a document without an attachment row", () => {
  it("is never touched", () => {
    expect(review("hello", { from: 5, insert: " world" })).toEqual({ kind: "keep" });
    expect(review("hello", { from: 0, insert: "\n" })).toEqual({ kind: "keep" });
  });
});

describe("the row's shape", () => {
  const row = `${imageToken(0)} ${imageToken(1)}`;

  it("typing into the row is rejected (the only operation there is deletion)", () => {
    expect(review(`${row}\n问题`, { from: 0, insert: "a" })).toEqual({ kind: "reject" });
    expect(review(`${row}\n问题`, { from: 1, insert: "a" })).toEqual({ kind: "reject" });
  });

  it("typing in the prompt is the prompt's own business", () => {
    expect(review(`${row}\n问题`, { from: 5, insert: "什么" })).toEqual({ kind: "keep" });
    expect(review(`${row}\n问题`, { from: 4, to: 6 })).toEqual({ kind: "keep" });
  });

  it("the spaces between images are the row's own separators", () => {
    // Each image is one word for w/e/b; a typed space does not break the row.
    expect(review(`${row}\n问题`, { from: 1, insert: " " })).toEqual({ kind: "keep" });
  });

  it("deleting one of several images keeps the row", () => {
    expect(review(`${row}\n问题`, { from: 0, to: 1 })).toEqual({ kind: "keep" });
  });

  it("deleting the last image removes the row's leftover separator", () => {
    const old = `${imageToken(0)}\n问题`;
    expect(review(old, { from: 0, to: 1 })).toEqual({ kind: "tidy", at: 0 });
    // An empty prompt leaves just the separator behind.
    expect(review(`${imageToken(0)}\n`, { from: 0, to: 1 })).toEqual({ kind: "tidy", at: 0 });
  });

  it("deleting the whole row needs no repair", () => {
    // `dd` on the row takes the separator with it; the prompt moves up.
    expect(review(`${imageToken(0)}\n问题`, { from: 0, to: 2 })).toEqual({ kind: "keep" });
  });

  it("joining the row with the prompt is rejected (it would mix text into the row)", () => {
    expect(review(`${imageToken(0)}\n问题`, { from: 1, to: 2 })).toEqual({ kind: "reject" });
  });

  it("removing the text line gives the row its separator back", () => {
    // `dd` on the prompt line deletes the line break that separated it from
    // the row; without a repair the row would be the whole document and the
    // prompt would have nowhere to start.
    expect(review(`${imageToken(0)}\n问题`, { from: 1, to: 4 })).toEqual({
      kind: "separate",
      at: 1,
    });
  });

  it("pushing the row off line 1 is rejected", () => {
    expect(review(`${imageToken(0)}\n问题`, { from: 0, insert: "\n" })).toEqual({ kind: "reject" });
    // Splitting the row itself is the same break.
    expect(review(`${row}\n问题`, { from: 1, insert: "\n" })).toEqual({ kind: "reject" });
  });

  it("restoring a message is a whole-document replacement, not a split", () => {
    // setContent writes the row and the prompt in one change.
    expect(review(`${imageToken(0)}\n旧`, { from: 0, to: 3, insert: `${row}\n新问题` })).toEqual({
      kind: "keep",
    });
  });
});
