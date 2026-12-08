import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The sync orchestrator's ordering contract, against in-memory doubles of the
 * IPC surface. Every case starts from a blank module state (a fresh vault
 * path plus `__resetSyncForTests`), mirroring how links.test.ts treats its
 * per-vault singleton.
 */

const writes: Array<{ path: string; contents: string }> = [];
const files = new Map<string, string>();
const pushes: Array<{ server: string; key: string; days: unknown[] }> = [];
const pulls: Array<{ server: string; key: string; dates: unknown }> = [];
let pushResults: Array<{
  date: string;
  ok: boolean;
  rev: number | null;
  conflictRev: number | null;
  conflictContent: string | null;
  error: string | null;
}> = [];
let pullResults: Array<{
  date: string;
  rev: number;
  updatedBy: string;
  updatedAt: number;
  content: string;
}> = [];
let connectResult: boolean | Error = true;
const disconnects = vi.fn();

vi.mock("@/lib/tauri", () => ({
  api: {
    readFile: vi.fn(async (path: string) => {
      const v = files.get(path);
      return v === undefined ? Promise.reject(new Error("missing")) : v;
    }),
    writeFile: vi.fn(async (path: string, contents: string) => {
      files.set(path, contents);
      writes.push({ path, contents });
    }),
    readDir: vi.fn(async () => []),
  },
  syncApi: {
    connect: vi.fn(async () => {
      if (connectResult instanceof Error) throw connectResult;
      return connectResult;
    }),
    disconnect: vi.fn(async () => disconnects()),
    test: vi.fn(async () => "连接成功"),
    pushDays: vi.fn(async (server: string, key: string, days: unknown[]) => {
      pushes.push({ server, key, days });
      return pushResults;
    }),
    pullDays: vi.fn(async (server: string, key: string, dates: unknown) => {
      pulls.push({ server, key, dates });
      return pullResults;
    }),
  },
}));

const settings = {
  daily: { numberHeadings: false, sync: { enabled: true, server: "http://sync.local", key: "k" } },
};
let vaultPath: string | null = null;
let vaultStatePath: string | null = null;

vi.mock("@/state/appStore", () => ({
  useAppStore: {
    getState: () => ({ settings, vaultPath, vaultStatePath }),
  },
}));

const editors = vi.hoisted(() => ({
  view: null as unknown,
}));

vi.mock("@/editor/api", () => ({
  findEditorFor: () => editors.view,
}));

import { syncApi } from "@/lib/tauri";
import {
  __resetSyncForTests,
  configureSync,
  handleSyncDayEvent,
  noteDailySyncPaths,
  syncRuntime,
} from "./sync";

function seedVaultFiles(day: string, content: string | null): void {
  if (content !== null) files.set(`${vaultPath}/Daily/${day}.md`, content);
}

beforeEach(() => {
  __resetSyncForTests();
  vi.useFakeTimers();
  writes.length = 0;
  files.clear();
  pushes.length = 0;
  pulls.length = 0;
  pushResults = [];
  pullResults = [];
  connectResult = true;
  disconnects.mockClear();
  vaultPath = `/tmp/bnote-sync-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  vaultStatePath = `${vaultPath}/state`;
  settings.daily.sync = { enabled: true, server: "http://sync.local", key: "k" };
});

afterEach(() => {
  vi.useRealTimers();
});

/** A day the server and the local file already agree on; returns the content. */
async function connectAgreedDay(
  date = "2026-11-19",
  content = "# 2026-11-19\n\n- [ ] 甲\n",
): Promise<string> {
  seedVaultFiles(date, content);
  pullResults = [{ date, rev: 3, updatedBy: "x", updatedAt: 1, content }];
  await configureSync();
  return content;
}

describe("reconciliation failures", () => {
  it("a failed pull reports the reason and keeps the channel connected", async () => {
    vi.mocked(syncApi.pullDays).mockRejectedValueOnce("NETWORK: 无法连接服务器");
    await configureSync();
    expect(syncRuntime().connected).toBe(true);
    expect(syncRuntime().detail).toBe("无法连接服务器");
  });

  it("an edit made while disconnected is pushed on the next reconnect", async () => {
    const agreed = await connectAgreedDay();
    const edited = `${agreed}- [ ] 离线时加的\n`;
    files.set(`${vaultPath}/Daily/2026-11-19.md`, edited);
    pushResults = [
      {
        date: "2026-11-19",
        ok: true,
        rev: 4,
        conflictRev: null,
        conflictContent: null,
        error: null,
      },
    ];

    // Same vault: the base snapshot survives the reconnect.
    await configureSync();
    await vi.advanceTimersByTimeAsync(700);

    expect(pushes).toHaveLength(1);
    expect((pushes[0]!.days[0] as { content: string }).content).toBe(edited);
  });
});

describe("push failures", () => {
  it("a rejected push names the reason", async () => {
    const agreed = await connectAgreedDay();
    files.set(`${vaultPath}/Daily/2026-11-19.md`, `${agreed}- [ ] 新的\n`);
    vi.mocked(syncApi.pushDays).mockRejectedValueOnce("NETWORK: 无法连接");

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    expect(syncRuntime().detail).toBe("无法连接");
  });

  it("a per-day error answer names the reason", async () => {
    const agreed = await connectAgreedDay();
    files.set(`${vaultPath}/Daily/2026-11-19.md`, `${agreed}- [ ] 新的\n`);
    pushResults = [
      {
        date: "2026-11-19",
        ok: false,
        rev: null,
        conflictRev: null,
        conflictContent: null,
        error: "QUOTA: 超过配额",
      },
    ];

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    expect(syncRuntime().detail).toBe("超过配额");
  });

  it("a conflict without a common base is left unresolved and blocks later remote edits", async () => {
    await configureSync(); // no server day, so no base snapshot
    const local = "# 2026-11-19\n\n- [ ] 只在本地\n";
    files.set(`${vaultPath}/Daily/2026-11-19.md`, local);
    vi.mocked(syncApi.pushDays).mockResolvedValueOnce([
      {
        date: "2026-11-19",
        ok: false,
        rev: null,
        conflictRev: 4,
        conflictContent: "# 2026-11-19\n\n- [ ] 只在远端\n",
        error: null,
      },
    ]);

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    expect(syncRuntime().unresolvedCount).toBe(1);
    // The file was not overwritten and no merge was guessed.
    expect(files.get(`${vaultPath}/Daily/2026-11-19.md`)).toBe(local);

    await handleSyncDayEvent({
      date: "2026-11-19",
      rev: 9,
      device: "phone-1",
      content: "# 2026-11-19\n\n- [ ] 远端覆盖\n",
    });
    expect(files.get(`${vaultPath}/Daily/2026-11-19.md`)).toBe(local);
  });
});

describe("the merge re-push", () => {
  it("a second 409 leaves the day unresolved instead of looping", async () => {
    const agreed = await connectAgreedDay();
    files.set(`${vaultPath}/Daily/2026-11-19.md`, `${agreed}- [ ] 本地\n`);
    const conflict = {
      date: "2026-11-19",
      ok: false,
      rev: null,
      conflictRev: 4,
      conflictContent: "# 2026-11-19\n\n- [ ] 手机\n",
      error: null,
    };
    vi.mocked(syncApi.pushDays)
      .mockResolvedValueOnce([conflict])
      .mockResolvedValueOnce([{ ...conflict, conflictRev: 5 }]);

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    const merged = files.get(`${vaultPath}/Daily/2026-11-19.md`)!;
    expect(merged).toContain("本地");
    expect(merged).toContain("手机");
    expect(syncRuntime().unresolvedCount).toBe(1);
    // A later remote event waits for the force-sync decision.
    await handleSyncDayEvent({
      date: "2026-11-19",
      rev: 10,
      device: "phone-1",
      content: "# 2026-11-19\n\n- [ ] 第三次\n",
    });
    expect(files.get(`${vaultPath}/Daily/2026-11-19.md`)).toBe(merged);
  });

  it("an error answer after the merge surfaces the reason", async () => {
    const agreed = await connectAgreedDay();
    files.set(`${vaultPath}/Daily/2026-11-19.md`, `${agreed}- [ ] 本地\n`);
    vi.mocked(syncApi.pushDays)
      .mockResolvedValueOnce([
        {
          date: "2026-11-19",
          ok: false,
          rev: null,
          conflictRev: 4,
          conflictContent: "# 2026-11-19\n\n- [ ] 手机\n",
          error: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          date: "2026-11-19",
          ok: false,
          rev: null,
          conflictRev: null,
          conflictContent: null,
          error: "SERVER: 不可用",
        },
      ]);

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    expect(syncRuntime().detail).toBe("不可用");
  });

  it("a rejected merge re-push ends quietly (the next local edit retries)", async () => {
    const agreed = await connectAgreedDay();
    files.set(`${vaultPath}/Daily/2026-11-19.md`, `${agreed}- [ ] 本地\n`);
    vi.mocked(syncApi.pushDays)
      .mockResolvedValueOnce([
        {
          date: "2026-11-19",
          ok: false,
          rev: null,
          conflictRev: 4,
          conflictContent: "# 2026-11-19\n\n- [ ] 手机\n",
          error: null,
        },
      ])
      .mockRejectedValueOnce("NETWORK: 掉线");

    noteDailySyncPaths([`${vaultPath}/Daily/2026-11-19.md`]);
    await vi.advanceTimersByTimeAsync(700);

    expect(syncRuntime().detail).not.toBe("掉线");
  });
});
