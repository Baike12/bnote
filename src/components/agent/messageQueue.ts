import type { AgentImage } from "@/study/agentImages";

/**
 * The messages waiting for a running session (ZCode's queued send, CC's
 * "keep typing while it works").
 *
 * They leave the composer the moment they are queued and are sent one by one
 * when the session's turn ends. "Send immediately" is the same queue with the
 * new message at the front: the caller aborts the running turn, so the message
 * starts as soon as the turn has stopped — CC's interrupt-and-send.
 *
 * Pure list operations so the ordering rules are testable outside the panel.
 */
export interface QueuedMessage {
  id: number;
  text: string;
  images: AgentImage[];
  /**
   * The backend refused this send. The queue stops at the head: a failed
   * message waits for the user to retry or remove it instead of retrying a
   * dead session on every idle transition.
   */
  error?: string;
}

/** Adds a message at the back (queue) or the front (send immediately). */
export function queueEnqueue(
  queue: QueuedMessage[],
  item: QueuedMessage,
  front: boolean,
): QueuedMessage[] {
  return front ? [item, ...queue] : [...queue, item];
}

export function queueRemove(queue: QueuedMessage[], id: number): QueuedMessage[] {
  return queue.filter((message) => message.id !== id);
}

/**
 * "Send now": one message moves to the head, keeping the rest in order, and
 * loses a previous refusal mark (it is about to be delivered again against a
 * fresh turn). The caller stops the running turn, so the queue's head is what
 * the next idle transition sends.
 */
export function queuePromote(queue: QueuedMessage[], id: number): QueuedMessage[] {
  const target = queue.find((message) => message.id === id);
  if (!target) return queue;
  const rest = queue.filter((message) => message.id !== id);
  return [{ ...target, error: undefined }, ...rest];
}

/** The message that may be sent now: the head, unless it failed (FIFO holds). */
export function queueHead(queue: QueuedMessage[]): QueuedMessage | null {
  const head = queue[0];
  return head && head.error === undefined ? head : null;
}

/**
 * Enter in an empty composer, while messages wait: the oldest one is sent now,
 * exactly as the strip's 立即 button on that row does — the running turn is
 * stopped first by the caller. The head is taken even after a refusal: pressing
 * Enter is a deliberate retry, and `queuePromote` drops the mark.
 */
export function queueEnterTarget(queue: QueuedMessage[]): QueuedMessage | null {
  return queue[0] ?? null;
}

export function queueFail(queue: QueuedMessage[], id: number, error: string): QueuedMessage[] {
  return queue.map((message) => (message.id === id ? { ...message, error } : message));
}

/** Clears a failed head so the drain can try again. */
export function queueRetry(queue: QueuedMessage[], id: number): QueuedMessage[] {
  return queue.map((message) => (message.id === id ? { ...message, error: undefined } : message));
}
