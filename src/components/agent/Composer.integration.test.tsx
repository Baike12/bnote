import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AgentMeta } from "./Composer";
import type { AgentUsage } from "@/study/agentUsage";

/** One request: 1_660 output tokens decode to 166 tok/s in 10 s. */
const usage = (decodeMs: number | null): AgentUsage => ({
  input: 2_000,
  output: 1_660,
  cacheRead: 0,
  sessionInput: 2_000,
  sessionCacheRead: 0,
  sessionRequests: 1,
  decodeMs,
});

const hosts: HTMLDivElement[] = [];

async function mount(
  measured: AgentUsage | null,
  liveSpeed: number | null = null,
  compacting = false,
  modelControl: ReactNode = null,
): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(AgentMeta, {
        usage: measured,
        liveSpeed,
        contextLimit: 420_000,
        compacting,
        modelControl,
        busy: false,
        sessionId: "s1",
        canSend: true,
        sendTitle: "发送",
        onSend: () => {},
        onStop: () => {},
      }),
    );
  });
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

/**
 * The composer's footnote is the only place the speed is shown, so its
 * contract is the visible text and its place: the reading leads the row,
 * and nothing is invented when the request recorded no window.
 */
describe("AgentMeta's speed reading", () => {
  it("leads the footnote with the last request's measured tokens per second", async () => {
    const { host, unmount } = await mount(usage(10_000));
    const meta = host.querySelector(".agent-meta");
    expect(meta?.firstElementChild?.textContent).toBe("166 tok/s");
    expect(host.textContent).toContain("3.7k/420k");
    await unmount();
  });

  it("orders the footnote speed, context, model", async () => {
    const model = createElement("span", { className: "test-model" }, "deepseek");
    const { host, unmount } = await mount(usage(10_000), null, false, model);
    const meta = host.querySelector(".agent-meta");
    expect(Array.from(meta?.children ?? []).map((child) => child.className)).toEqual([
      "agent-meta-speed",
      "agent-ctx",
      "agent-meta-ctx",
      "test-model",
      "agent-send",
    ]);
    await unmount();
  });

  it("prefers the live estimate while the request streams", async () => {
    const { host, unmount } = await mount(usage(10_000), 88.4);
    const meta = host.querySelector(".agent-meta");
    expect(meta?.firstElementChild?.textContent).toBe("88 tok/s");
    expect(host.textContent).not.toContain("166 tok/s");
    await unmount();
  });

  it("shows nothing when the last request recorded no decode window", async () => {
    const { host, unmount } = await mount(usage(null));
    expect(host.textContent).not.toContain("tok/s");
    await unmount();
  });

  it("a compaction replaces both readings", async () => {
    const { host, unmount } = await mount(usage(10_000), null, true);
    expect(host.textContent).toContain("正在压缩上下文…");
    expect(host.textContent).not.toContain("tok/s");
    await unmount();
  });
});
