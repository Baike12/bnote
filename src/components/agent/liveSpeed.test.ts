import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@/lib/tauri";
import {
  LIVE_SPEED_DELAY_MS,
  LIVE_SPEED_REFRESH_MS,
  createLiveSpeedMeter,
  tokenUnits,
} from "./liveSpeed";

/** A manual monotonic clock: the meter's cadence is the only thing under test. */
function clock() {
  let ms = 0;
  return {
    now: () => ms,
    advance: (by: number) => {
      ms += by;
    },
  };
}

const text = (value: string): AgentEvent => ({ type: "text_delta", text: value });
const think = (value: string): AgentEvent => ({ type: "thinking_delta", text: value });

describe("tokenUnits", () => {
  it("weights CJK characters twice and everything else once", () => {
    expect(tokenUnits("")).toBe(0);
    expect(tokenUnits("abc")).toBe(3);
    expect(tokenUnits("你好")).toBe(4);
    expect(tokenUnits("a你 b")).toBe(5);
  });
});

/**
 * The footer shows the model's output rate from one second into a reply and
 * keeps it moving while the reply streams. The estimate rides the raw event
 * intake; the request's reported usage replaces it when the stream ends.
 */
describe("createLiveSpeedMeter", () => {
  it("waits a second after the first delta before publishing", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    expect(meter.observe("s1", text("hello"))).toBeNull();
    c.advance(LIVE_SPEED_DELAY_MS - 1);
    expect(meter.observe("s1", text(" world"))).toBeNull();
  });

  it("reports streamed tokens over the decode window so far", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    // 30 English characters = 10 tokens in the first second.
    meter.observe("s1", text("x".repeat(30)));
    c.advance(LIVE_SPEED_DELAY_MS);
    expect(meter.observe("s1", text(""))).toBeCloseTo(10);
  });

  it("refreshes at the refresh interval, cumulatively", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    meter.observe("s1", text("x".repeat(30)));
    c.advance(LIVE_SPEED_DELAY_MS);
    expect(meter.observe("s1", text("x".repeat(30)))).toBeCloseTo(20); // 60 chars / 1 s
    c.advance(LIVE_SPEED_REFRESH_MS - 1);
    expect(meter.observe("s1", text("x".repeat(30)))).toBeNull();
    c.advance(1);
    // 90 chars = 30 tokens over 1.5 s.
    expect(meter.observe("s1", text(""))).toBeCloseTo(20);
  });

  it("counts thinking as output and keeps sessions apart", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    meter.observe("s1", think("x".repeat(30)));
    meter.observe("s2", text("y".repeat(300)));
    c.advance(LIVE_SPEED_DELAY_MS);
    expect(meter.observe("s1", text(""))).toBeCloseTo(10);
    expect(meter.observe("s2", text(""))).toBeCloseTo(100);
  });

  it("drops the window when the request or the turn ends", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    meter.observe("s1", text("x".repeat(30)));
    c.advance(LIVE_SPEED_DELAY_MS);
    expect(meter.observe("s1", text(""))).not.toBeNull();

    // The window restarts at the next request's first delta; nothing from the
    // old request may leak into the new rate.
    meter.observe("s1", {
      type: "usage",
      input: 1,
      output: 1,
      cacheRead: 0,
      model: "m1",
      sessionInput: 1,
      sessionCacheRead: 0,
      sessionRequests: 1,
      decodeMs: null,
    });
    c.advance(10_000);
    meter.observe("s1", text("x".repeat(30)));
    c.advance(500);
    expect(meter.observe("s1", text(""))).toBeNull();
    c.advance(500);
    expect(meter.observe("s1", text(""))).toBeCloseTo(10);
  });

  it("a turn that fails without usage still clears the window", () => {
    const c = clock();
    const meter = createLiveSpeedMeter(c.now);
    meter.observe("s1", text("x".repeat(30)));
    c.advance(LIVE_SPEED_DELAY_MS);
    expect(meter.observe("s1", text(""))).not.toBeNull();
    meter.observe("s1", { type: "error", message: "boom", items: 0 });
    c.advance(2_000);
    meter.observe("s1", text("x".repeat(30)));
    expect(meter.observe("s1", text(""))).toBeNull();
  });
});
