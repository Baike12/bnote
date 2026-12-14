import { describe, expect, it } from "vitest";
import {
  queueEnqueue,
  queueEnterTarget,
  queueFail,
  queueHead,
  queuePromote,
  queueRemove,
  queueRetry,
  type QueuedMessage,
} from "./messageQueue";

const msg = (id: number, text = `m${id}`): QueuedMessage => ({ id, text, images: [] });

describe("the queued-send list", () => {
  it("appends a queued message and puts an immediate one first", () => {
    const first = queueEnqueue([], msg(1), false);
    expect(first.map((m) => m.id)).toEqual([1]);
    expect(queueEnqueue(first, msg(2), false).map((m) => m.id)).toEqual([1, 2]);
    expect(queueEnqueue(first, msg(3), true).map((m) => m.id)).toEqual([3, 1]);
    // Pure: the original list is untouched.
    expect(first.map((m) => m.id)).toEqual([1]);
  });

  it("removes by id and leaves the rest in order", () => {
    const queue = [msg(1), msg(2), msg(3)];
    expect(queueRemove(queue, 2).map((m) => m.id)).toEqual([1, 3]);
    expect(queueRemove(queue, 9)).toEqual(queue);
  });

  it("only the head is sendable, and a failed head blocks the queue", () => {
    expect(queueHead([])).toBeNull();
    expect(queueHead([msg(1), msg(2)])?.id).toBe(1);
    const failed = queueFail([msg(1), msg(2)], 1, "SESSION_NOT_FOUND");
    expect(queueHead(failed)).toBeNull();
    // A failure further down does not stop the head.
    const behind = queueFail([msg(1), msg(2)], 2, "boom");
    expect(queueHead(behind)?.id).toBe(1);
  });

  it("a retry clears the error so the next drain may send it", () => {
    const failed = queueFail([msg(1)], 1, "boom");
    const retried = queueRetry(failed, 1);
    expect(retried[0].error).toBeUndefined();
    expect(queueHead(retried)?.id).toBe(1);
  });

  it("send now moves one message to the head and keeps the rest in order", () => {
    const queue = [msg(1), msg(2), msg(3)];
    expect(queuePromote(queue, 3).map((m) => m.id)).toEqual([3, 1, 2]);
    expect(queuePromote(queue, 1).map((m) => m.id)).toEqual([1, 2, 3]);
    expect(queuePromote(queue, 9)).toEqual(queue);
    // The message is the same text, and a refusal does not follow it to the head.
    const failed = queueFail(queue, 2, "boom");
    const promoted = queuePromote(failed, 2);
    expect(promoted[0].text).toBe("m2");
    expect(queueHead(promoted)?.id).toBe(2);
  });

  it("Enter in an empty box targets the oldest waiting message, refusal or not", () => {
    expect(queueEnterTarget([])).toBeNull();
    expect(queueEnterTarget([msg(1), msg(2)])?.id).toBe(1);
    // An empty queue sends nothing, but a refused head is retried by the same
    // gesture: the 立即 button's rule, without the mouse.
    const failed = queueFail([msg(1), msg(2)], 1, "boom");
    expect(queueEnterTarget(failed)?.id).toBe(1);
  });
});
