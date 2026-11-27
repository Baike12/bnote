import { describe, expect, it } from "vitest";
import { beginPendingContent, contentPending } from "./pendingContent";

/**
 * The registry the landing waits on: a transcript is unveiled only when every
 * block whose height is still coming (a diagram rendering, an image decoding)
 * has landed.
 */
describe("pendingContent", () => {
  it("is empty with nothing registered", () => {
    expect(contentPending()).toBe(false);
  });

  it("counts every open block until its own release runs", () => {
    const first = beginPendingContent();
    const second = beginPendingContent();
    expect(contentPending()).toBe(true);

    first();
    expect(contentPending()).toBe(true);
    second();
    expect(contentPending()).toBe(false);
  });

  it("ignores a release called twice", () => {
    const release = beginPendingContent();
    release();
    release();
    expect(contentPending()).toBe(false);

    // A double release must not unregister another block's wait.
    const other = beginPendingContent();
    expect(contentPending()).toBe(true);
    other();
  });
});
