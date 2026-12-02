import { describe, expect, it } from "vitest";
import {
  loadSessionRecency,
  parseSessionRecency,
  rememberSessionOpened,
  SESSION_RECENCY_KEY,
  SESSION_RECENCY_LIMIT,
  sessionRecencyKey,
  type RecencyStorage,
} from "./sessionRecency";

function fakeStorage(initial: Record<string, string> = {}): {
  storage: RecencyStorage;
  map: Map<string, string>;
} {
  const map = new Map(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
    },
  };
}

describe("the session MRU", () => {
  it("keys a session by its checkout as well as its id", () => {
    expect(sessionRecencyKey("/repo/a", "s1")).not.toBe(sessionRecencyKey("/repo/b", "s1"));
  });

  it("drops entries that are not positive timestamps", () => {
    const parsed = parseSessionRecency(
      JSON.stringify({
        ok: 12,
        zero: 0,
        negative: -1,
        text: "12",
        object: { at: 1 },
        nullish: null,
      }),
    );
    expect(parsed).toEqual({ ok: 12 });
  });

  it("reads a missing, empty or corrupt value as an empty map", () => {
    expect(parseSessionRecency(null)).toEqual({});
    expect(parseSessionRecency("")).toEqual({});
    expect(parseSessionRecency("{oops")).toEqual({});
    expect(parseSessionRecency("[1,2]")).toEqual({});
    expect(loadSessionRecency(fakeStorage().storage)).toEqual({});
  });

  it("records the newest time for a session and keeps it across reads", () => {
    const { storage, map } = fakeStorage();
    rememberSessionOpened("/repo/a", "s1", 100, storage);
    rememberSessionOpened("/repo/a", "s1", 300, storage);
    expect(loadSessionRecency(storage)).toEqual({ [sessionRecencyKey("/repo/a", "s1")]: 300 });
    expect(map.has(SESSION_RECENCY_KEY)).toBe(true);
  });

  it("prunes the oldest entries once the map reaches its cap", () => {
    const { storage } = fakeStorage();
    const total = SESSION_RECENCY_LIMIT + 5;
    for (let i = 0; i < total; i += 1) rememberSessionOpened("/repo/a", `s${i}`, 1000 + i, storage);
    const map = loadSessionRecency(storage);
    expect(Object.keys(map)).toHaveLength(SESSION_RECENCY_LIMIT);
    expect(map[sessionRecencyKey("/repo/a", "s0")]).toBeUndefined();
    expect(map[sessionRecencyKey("/repo/a", `s${total - 1}`)]).toBe(1000 + total - 1);
  });

  it("survives a storage that refuses writes", () => {
    const storage: RecencyStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => rememberSessionOpened("/repo/a", "s1", 1, storage)).not.toThrow();
  });
});
