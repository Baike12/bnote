/**
 * The live decode speed of a streaming request: streamed tokens over the
 * decode window so far, refreshed while the reply streams.
 *
 * It measures at the raw event intake, before the stream pacer: the pacer
 * reveals text on a display clock (~120 ms behind the network), so a timestamp
 * taken after it would report the painter's rate. The token count is an
 * estimate over the received text (the provider reports the exact output only
 * when the request ends); the exact figure replaces it in the footer then.
 */

import type { AgentEvent } from "@/lib/tauri";

/** The first reading waits this long after the first delta: fewer tokens
 *  would make the rate noise. */
export const LIVE_SPEED_DELAY_MS = 1_000;
/** Later readings refresh this often, so the number moves within one reply. */
export const LIVE_SPEED_REFRESH_MS = 500;

/** Weighted units behind the backend's estimate: CJK 2, every other char 1,
 *  three units per token (`compact::estimate_tokens`). */
export function tokenUnits(text: string): number {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    units += code >= 0x3400 && code <= 0x9fff ? 2 : 1;
  }
  return units;
}

interface Meter {
  /** When the request's first delta arrived. */
  firstAt: number;
  /** Weighted output units received so far. */
  units: number;
  /** When the last live reading was published. */
  emittedAt: number;
}

export interface LiveSpeedMeter {
  /**
   * Absorbs one raw stream event and returns the reading to display when one
   * is due; `usage` and the terminal events drop the session's window.
   */
  observe(sessionId: string, event: AgentEvent): number | null;
}

/**
 * One meter for the whole panel, keyed by session: a background session keeps
 * its own window while another conversation is on screen. `now` is injectable
 * for tests.
 */
export function createLiveSpeedMeter(now: () => number = () => performance.now()): LiveSpeedMeter {
  const meters = new Map<string, Meter>();
  return {
    observe(sessionId, event) {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        const at = now();
        const meter = meters.get(sessionId) ?? { firstAt: at, units: 0, emittedAt: at };
        meter.units += tokenUnits(event.text);
        meters.set(sessionId, meter);
        const elapsed = at - meter.firstAt;
        if (elapsed < LIVE_SPEED_DELAY_MS || at - meter.emittedAt < LIVE_SPEED_REFRESH_MS) {
          return null;
        }
        meter.emittedAt = at;
        return meter.units / 3 / (elapsed / 1_000);
      }
      if (event.type === "usage" || event.type === "turn_end" || event.type === "error") {
        meters.delete(sessionId);
      }
      return null;
    },
  };
}
