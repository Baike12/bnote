/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from "vitest";
import { releaseColumnCaret } from "./columnCaret";

/** A focused input inside a key region, attached to the document. */
function field(region: string): HTMLInputElement {
  const host = document.createElement("div");
  host.setAttribute("data-key-region", region);
  const input = document.createElement("input");
  host.append(input);
  document.body.append(host);
  return input;
}

afterEach(() => document.body.replaceChildren());

describe("releaseColumnCaret", () => {
  it("releases the caret from another column", () => {
    const notes = field("notes");
    notes.focus();
    expect(document.activeElement).toBe(notes);

    releaseColumnCaret("reading");

    expect(document.activeElement).not.toBe(notes);
  });

  it("keeps the caret inside the column that claimed the middle", () => {
    const reading = field("reading");
    reading.focus();

    releaseColumnCaret("reading");

    expect(document.activeElement).toBe(reading);
  });

  it("leaves elements outside the key regions alone", () => {
    const loose = document.createElement("input");
    document.body.append(loose);
    loose.focus();

    releaseColumnCaret("reading");

    expect(document.activeElement).toBe(loose);
  });

  it("does nothing without an active element", () => {
    releaseColumnCaret("notes");
    expect(document.activeElement).toBe(document.body);
  });
});
