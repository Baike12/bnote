import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const state = { snapshot: {} as Record<string, unknown> };
  return {
    state,
    getConfigSnapshot: () => state.snapshot,
    persistConfig: vi.fn((next: Record<string, unknown>) => {
      state.snapshot = next;
    }),
  };
});

vi.mock("@/state/persist", () => ({
  getConfigSnapshot: hoisted.getConfigSnapshot,
  persistConfig: hoisted.persistConfig,
}));

import { agentDrafts, draftKeyFor, isDraftEmpty, resetAgentDrafts } from "./agentDrafts";

const image = (data: string) => ({ mediaType: "image/png", data });

type ConvLike = Parameters<typeof draftKeyFor>[1];

function conv(patch: Partial<NonNullable<ConvLike>> = {}): NonNullable<ConvLike> {
  return {
    key: "c1",
    parent: null,
    sessionFileId: "rec-1",
    sessionId: "live-1",
    fresh: undefined,
    entries: [],
    ...patch,
  };
}

beforeEach(() => {
  hoisted.state.snapshot = {};
  hoisted.persistConfig.mockClear();
  resetAgentDrafts();
});

describe("draftKeyFor: a draft follows the conversation, not the conv object", () => {
  it("keys a saved session by its record id, so a family rebuild keeps the draft", () => {
    const first = draftKeyFor("code|/p", conv({ key: "c1" }));
    const rebuilt = draftKeyFor("code|/p", conv({ key: "c9" }));
    expect(first).toBe(rebuilt);
    expect(first).toContain("session:rec-1");
  });

  it("keeps a fresh session in the scope's shared new slot until its first message", () => {
    const freshKey = draftKeyFor(
      "code|/p",
      conv({ key: "c1", fresh: true, sessionFileId: "rec-new", entries: [] }),
    );
    expect(freshKey).toBe(draftKeyFor("code|/p", conv({ key: "c2", fresh: true, entries: [] })));
    expect(freshKey).toContain("new");
    // Once the first entry lands the conversation owns a session slot.
    const started = draftKeyFor(
      "code|/p",
      conv({
        key: "c1",
        fresh: true,
        sessionFileId: "rec-new",
        entries: [{ role: "user" } as NonNullable<ConvLike>["entries"][number]],
      }),
    );
    expect(started).toContain("session:rec-new");
    expect(started).not.toBe(freshKey);
  });

  it("keys an auxiliary fork by its conv key until it has a record, then by the record id", () => {
    const before = draftKeyFor("study|/m", conv({ key: "a1", parent: "c1", sessionFileId: null }));
    expect(before).toContain("aux:a1");
    const after = draftKeyFor(
      "study|/m",
      conv({ key: "a1", parent: "c1", sessionFileId: "rec-a" }),
    );
    expect(after).toContain("session:rec-a");
  });

  it("separates scopes and gives subagent timelines no draft", () => {
    expect(draftKeyFor("scope-a", conv())).not.toBe(draftKeyFor("scope-b", conv()));
    expect(draftKeyFor("scope-a", null)).toBeNull();
    expect(
      draftKeyFor(
        "scope-a",
        conv({
          agent: {
            id: "r",
            label: "x",
            status: "running",
          } as unknown as NonNullable<ConvLike>["agent"],
        }),
      ),
    ).toBeNull();
  });
});

describe("agentDrafts: the per-conversation store", () => {
  it("stores and clears a draft, including images", () => {
    expect(agentDrafts.get("k")).toBeNull();
    agentDrafts.set("k", { text: "你好", images: [image("AAAA")] });
    expect(agentDrafts.get("k")).toEqual({ text: "你好", images: [image("AAAA")] });
    agentDrafts.set("k", { text: "", images: [] });
    expect(agentDrafts.get("k")).toBeNull();
    expect(isDraftEmpty({ text: "", images: [] })).toBe(true);
    expect(isDraftEmpty({ text: "", images: [image("A")] })).toBe(false);
  });

  it("persists text (not images) through the config and re-hydrates after a restart", () => {
    agentDrafts.set("scope\u0000new", { text: "未发送", images: [image("BBBB")] });
    const saved = hoisted.state.snapshot.agentDrafts as Record<string, { text: string }>;
    expect(saved["scope\u0000new"].text).toBe("未发送");
    expect(JSON.stringify(saved)).not.toContain("BBBB");

    // A new process: the memory is gone, the config snapshot remains.
    resetAgentDrafts();
    expect(agentDrafts.get("scope\u0000new")).toEqual({ text: "未发送", images: [] });
  });

  it("skips the config write when the draft did not change", () => {
    agentDrafts.set("k", { text: "a", images: [] });
    hoisted.persistConfig.mockClear();
    agentDrafts.set("k", { text: "a", images: [] });
    expect(hoisted.persistConfig).not.toHaveBeenCalled();
  });

  it("moves a draft to a new slot and drops the old one", () => {
    agentDrafts.set("old", { text: "迁移", images: [] });
    agentDrafts.move("old", "new");
    expect(agentDrafts.get("old")).toBeNull();
    expect(agentDrafts.get("new")?.text).toBe("迁移");
  });
});
