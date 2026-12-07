import { describe, expect, it } from "vitest";
import {
  applySectionToggle,
  openWhenSettled,
  openWhileStreaming,
  type WorkSection,
} from "./turnWork";

/**
 * The rules of a turn's work section: the streaming→done collapse, the user's
 * own choice outranking it, and the two writers that made the collapse never
 * happen — a card inside the section counted as the user's choice, and the
 * echo of our own `open` write counted as a click.
 */

const closed: WorkSection = { open: false, touched: false };
const open = (touched = false): WorkSection => ({ open: true, touched });

describe("applySectionToggle", () => {
  it("the echo of our own write changes nothing", () => {
    // The browser queues this after React sets `open={streaming}` on mount.
    const echo = { own: true, next: true, rendered: true };
    expect(applySectionToggle(open(), echo)).toEqual(open());
    expect(applySectionToggle(closed, { own: true, next: false, rendered: false })).toEqual(closed);
  });

  it("a real toggle of the section writes its state in both directions", () => {
    expect(applySectionToggle(closed, { own: true, next: true, rendered: false })).toEqual(
      open(true),
    );
    expect(applySectionToggle(open(), { own: true, next: false, rendered: true })).toEqual({
      open: false,
      touched: true,
    });
  });

  it("a second close keeps the user's choice on record", () => {
    expect(applySectionToggle(open(true), { own: true, next: false, rendered: true })).toEqual({
      open: false,
      touched: true,
    });
  });

  it("a card inside has its own writer: its toggle never touches the section", () => {
    // Opening one tool used to pin the section open, so the turn never
    // collapsed when it completed.
    expect(applySectionToggle(closed, { own: false, next: true, rendered: false })).toEqual(closed);
    expect(applySectionToggle(open(), { own: false, next: false, rendered: true })).toEqual(open());
  });
});

describe("openWhileStreaming (the answer's first text row)", () => {
  it("collapses as soon as the answer starts streaming, not at the turn's end", () => {
    expect(openWhileStreaming(open(), true)).toBe(false);
    expect(openWhileStreaming(closed, true)).toBe(false);
  });

  it("stays open while the turn has no trailing text row", () => {
    expect(openWhileStreaming(open(), false)).toBe(true);
  });

  it("a tool after the text makes it narration again: the section reopens", () => {
    // The same rule that draws the trailing text outside the section: when a
    // tool step follows, `answer` is false again and the row moves back in.
    const collapsedByRule = { open: false, touched: false };
    expect(openWhileStreaming(collapsedByRule, false)).toBe(true);
  });

  it("the user's own choice outranks the auto state in both directions", () => {
    expect(openWhileStreaming(open(true), true)).toBe(true);
    expect(openWhileStreaming({ open: false, touched: true }, false)).toBe(false);
  });
});

describe("openWhenSettled (the streaming → done edge)", () => {
  const done = { error: null, stopReason: null };

  it("collapses to 已工作 N 秒 whatever the turn ended on", () => {
    // An answer is drawn outside the section; a turn that ends on work keeps
    // its statistics on the summary. The collapse is the completion the reader
    // waits for in both cases.
    expect(openWhenSettled(open(), done)).toBe(false);
  });

  it("a turn that failed or was stopped stays open", () => {
    expect(openWhenSettled(open(), { error: "boom", stopReason: null })).toBe(true);
    expect(openWhenSettled(open(), { error: null, stopReason: "aborted" })).toBe(true);
  });

  it("the user's own choice outranks the auto-collapse in both directions", () => {
    expect(openWhenSettled(open(true), done)).toBe(true);
    // They opened something and shut the section again: leave it as they left it.
    expect(openWhenSettled({ open: false, touched: true }, done)).toBe(false);
  });
});
