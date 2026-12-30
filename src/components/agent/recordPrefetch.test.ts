import { describe, expect, it } from "vitest";
import { createRecordPrefetch } from "./recordPrefetch";
import type { ParsedTranscript, TranscriptCache } from "./transcriptCache";

/**
 * The family's not-yet-started records are read off the switch path: the
 * activation must be able to take the parse from memory (peek) instead of
 * waiting on a disk read inside the click.
 */

function parsed(lines: ParsedTranscript["lines"]): ParsedTranscript {
  return { fingerprint: "f", lines, meta: null, usage: null, usageRequests: [] };
}

function cacheWith(records: Record<string, ParsedTranscript>): TranscriptCache {
  return {
    get(path) {
      const hit = records[path];
      if (!hit) throw new Error(`unexpected parse of ${path}`);
      return hit;
    },
    clear() {},
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("recordPrefetch", () => {
  it("peek stays undefined while the background read is in flight and returns the parse once settled", async () => {
    const record = parsed([
      { type: "user", text: "hi", at: 1 },
      { type: "assistant", at: 2, items: [] },
    ] as unknown as ParsedTranscript["lines"]);
    const cache = cacheWith({ "/s/a.jsonl": record });
    const read = deferred<string | null>();
    let reads = 0;
    const prefetch = createRecordPrefetch(cache);

    prefetch.request("/s/a.jsonl", () => {
      reads += 1;
      return read.promise;
    });
    expect(prefetch.peek("/s/a.jsonl")).toBeUndefined();

    read.resolve("raw");
    await Promise.resolve();
    await Promise.resolve();

    expect(prefetch.peek("/s/a.jsonl")).toBe(record);
    expect(reads).toBe(1);
    // A repeated request never reads again once settled.
    prefetch.request("/s/a.jsonl", () => {
      reads += 1;
      return Promise.resolve("raw");
    });
    expect(reads).toBe(1);
  });

  it("wait joins the in-flight read instead of starting a second one", async () => {
    const record = parsed([]);
    const cache = cacheWith({ "/s/a.jsonl": record });
    const read = deferred<string | null>();
    let reads = 0;
    const prefetch = createRecordPrefetch(cache);

    prefetch.request("/s/a.jsonl", () => {
      reads += 1;
      return read.promise;
    });
    const waiting = prefetch.wait("/s/a.jsonl", () => {
      reads += 1;
      return Promise.resolve("raw");
    });
    read.resolve("raw");
    await expect(waiting).resolves.toBe(record);
    expect(reads).toBe(1);
  });

  it("an unreadable record settles as null so the activation does not read again", async () => {
    const cache = cacheWith({});
    let reads = 0;
    const prefetch = createRecordPrefetch(cache);
    prefetch.request("/s/missing.jsonl", () => {
      reads += 1;
      return Promise.resolve(null);
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetch.peek("/s/missing.jsonl")).toBeNull();
    await expect(
      prefetch.wait("/s/missing.jsonl", () => {
        reads += 1;
        return Promise.resolve("raw");
      }),
    ).resolves.toBeNull();
    expect(reads).toBe(1);
  });

  it("reset drops the old family's records and ignores reads that were still in flight", async () => {
    const stale = parsed([]);
    const fresh = parsed([]);
    const cache = cacheWith({ "/s/old.jsonl": stale, "/s/new.jsonl": fresh });
    const oldRead = deferred<string | null>();
    const prefetch = createRecordPrefetch(cache);

    prefetch.request("/s/old.jsonl", () => oldRead.promise);
    prefetch.reset();
    prefetch.request("/s/new.jsonl", () => Promise.resolve("raw"));
    await Promise.resolve();
    await Promise.resolve();
    oldRead.resolve("raw");
    await Promise.resolve();
    await Promise.resolve();

    expect(prefetch.peek("/s/old.jsonl")).toBeUndefined();
    expect(prefetch.peek("/s/new.jsonl")).toBe(fresh);
  });
});
