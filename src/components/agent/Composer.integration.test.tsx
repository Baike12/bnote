import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
);

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { AgentMeta } from "./Composer";
import type { ProviderQuota } from "@/lib/tauri";
import type { AgentUsage, UsageRequest } from "@/study/agentUsage";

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
  quota: ProviderQuota | null = null,
  usageRequests: UsageRequest[] = [],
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
        quota,
        compacting,
        modelControl,
        busy: false,
        sessionId: "s1",
        usageRequests,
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

  it("orders the footnote speed, context occupancy, ring, model", async () => {
    const model = createElement("span", { className: "test-model" }, "deepseek");
    const { host, unmount } = await mount(usage(10_000), null, false, model);
    const meta = host.querySelector(".agent-meta");
    expect(
      Array.from(meta?.querySelectorAll("[data-meta-key]") ?? []).map((el) =>
        el.getAttribute("data-meta-key"),
      ),
    ).toEqual(["speed", "tokens", "context", "model"]);
    expect(meta?.lastElementChild?.className).toBe("agent-send");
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

  it("shows the provider quota percentage right after the context ring", async () => {
    const quota: ProviderQuota = {
      providerId: "provider-2",
      providerName: "MiniMax",
      remainingPercent: 62.5,
      windows: [
        { label: "5 小时额度", remainingPercent: 80 },
        { label: "本周额度", remainingPercent: 62.5 },
      ],
    };
    const { host, unmount } = await mount(usage(10_000), null, false, null, quota);
    const meta = host.querySelector(".agent-meta");
    expect(
      Array.from(meta?.querySelectorAll("[data-meta-key]") ?? []).map((el) =>
        el.getAttribute("data-meta-key"),
      ),
    ).toEqual(["speed", "tokens", "context", "quota"]);
    expect(meta?.lastElementChild?.className).toBe("agent-send");
    const badge = host.querySelector(".agent-meta-quota");
    expect(badge?.textContent).toBe("62.5%");
    expect(badge?.getAttribute("title")).toBe(
      "MiniMax 剩余额度 62.5% · 5 小时额度 80% · 本周额度 62.5%",
    );
    await unmount();
  });
});

/**
 * The context card's tool rows: the group totals stay percentages, and each
 * group expands into its tools with their token estimates, largest first.
 */
describe("AgentMeta's context breakdown tool list", () => {
  it("expands a tool group into named per-tool token costs", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "agent_context_breakdown") return null;
      return {
        system: 1_000,
        tools: 2_500,
        mcpTools: 700,
        messages: 9_000,
        toolCosts: [
          { name: "Read", tokens: 1_400, mcp: false },
          { name: "Edit", tokens: 900, mcp: false },
          { name: "mcp__browseros__run", tokens: 700, mcp: true },
        ],
      };
    });
    const { host, unmount } = await mount(usage(10_000));
    await act(async () => {
      (host.querySelector(".agent-ctx-trigger") as HTMLElement).click();
    });
    await act(async () => {});

    const toggles = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".agent-ctx-toggle"));
    const tools = toggles().find((b) => b.textContent?.includes("系统工具"));
    expect(tools?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll(".agent-ctx-tools")).toHaveLength(0);

    await act(async () => {
      tools?.click();
    });
    expect(tools?.getAttribute("aria-expanded")).toBe("true");
    const rows = Array.from(host.querySelectorAll(".agent-ctx-tools li")).map(
      (li) => li.textContent,
    );
    expect(rows).toEqual(["Read1.4k tok", "Edit900 tok"]);

    // The MCP group expands on its own; the built-in list stays open beside it.
    const mcp = toggles().find((b) => b.textContent?.includes("MCP 工具"));
    await act(async () => {
      mcp?.click();
    });
    const mcpRows = Array.from(host.querySelectorAll(".agent-ctx-tools li")).map(
      (li) => li.textContent,
    );
    expect(mcpRows).toContain("mcp__browseros__run700 tok");
    expect(host.querySelectorAll(".agent-ctx-tools")).toHaveLength(2);
    await unmount();
  });
});

/**
 * The per-request cache list: the expand button on the cache hit rate row
 * opens every request with its model, the API-reported cached token count and
 * that request's own hit rate, newest first.
 */
describe("AgentMeta's per-request cache list", () => {
  it("expands the cache hit rate into each request's model, tokens and rate", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "agent_context_breakdown") return null;
      return { system: 0, tools: 0, mcpTools: 0, messages: 2_000, toolCosts: [] };
    });
    const requests: UsageRequest[] = [
      { at: 10, model: "deepseek-v4.1-flash", input: 1_000, cacheRead: 0 },
      { at: 20, model: "deepseek-v4.1-pro", input: 2_000, cacheRead: 1_500 },
    ];
    const { host, unmount } = await mount(
      { ...usage(10_000), sessionInput: 3_000, sessionCacheRead: 1_500, sessionRequests: 2 },
      null,
      false,
      null,
      null,
      requests,
    );
    await act(async () => {
      (host.querySelector(".agent-ctx-trigger") as HTMLElement).click();
    });
    await act(async () => {});
    expect(host.querySelectorAll(".agent-ctx-requests")).toHaveLength(0);

    const toggle = () => host.querySelector<HTMLButtonElement>(".agent-ctx-cache-toggle");
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      toggle()?.click();
    });
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    const rows = Array.from(host.querySelectorAll(".agent-ctx-reqs li")).map((li) => ({
      cells: Array.from(li.querySelectorAll("span")).map((s) => s.textContent),
      title: li.getAttribute("title"),
    }));
    // Newest first: the model, the API-returned hit tokens and the request's rate.
    expect(rows).toEqual([
      {
        cells: ["deepseek-v4.1-pro", "1.5k tok", "75%"],
        title: "缓存命中 1500 / 输入 2000 tokens",
      },
      {
        cells: ["deepseek-v4.1-flash", "0 tok", "0%"],
        title: "缓存命中 0 / 输入 1000 tokens",
      },
    ]);

    await act(async () => {
      toggle()?.click();
    });
    expect(host.querySelectorAll(".agent-ctx-requests")).toHaveLength(0);
    await unmount();
  });

  it("hides the expand button when the session reported no requests", async () => {
    const { host, unmount } = await mount(usage(10_000));
    await act(async () => {
      (host.querySelector(".agent-ctx-trigger") as HTMLElement).click();
    });
    await act(async () => {});
    expect(host.querySelector(".agent-ctx-cache-toggle")).toBeNull();
    await unmount();
  });
});
