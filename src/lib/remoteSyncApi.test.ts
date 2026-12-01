import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The remote-access and daily-sync IPC wrappers.
 *
 * `tauri.contract.test.ts` sweeps the groups it knows; these two groups are the
 * credential-carrying boundary (the remote key, the sync key travel as plain
 * arguments), so their command names and payload field names are pinned here
 * explicitly: a renamed Rust parameter deserializes to a missing value and the
 * call fails at runtime, long after the change landed.
 */

const invokeMock = vi.hoisted(() => vi.fn(async (_command: string, _args?: unknown) => null));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { remoteApi, syncApi } from "./tauri";

type Call = { command: string; args: unknown };

async function record(run: () => Promise<unknown>): Promise<Call> {
  invokeMock.mockClear();
  await run();
  expect(invokeMock).toHaveBeenCalledTimes(1);
  const [command, args] = invokeMock.mock.calls[0] as [string, unknown];
  return { command, args };
}

beforeEach(() => {
  invokeMock.mockClear();
});

describe("the remote-access commands", () => {
  it("settings commands carry only the field they change", async () => {
    expect(await record(() => remoteApi.status())).toEqual({
      command: "remote_status",
      args: undefined,
    });
    expect(await record(() => remoteApi.setEnabled(true))).toEqual({
      command: "remote_set_enabled",
      args: { enabled: true },
    });
    expect(await record(() => remoteApi.setBaseUrl("https://host/bnote"))).toEqual({
      command: "remote_set_base_url",
      args: { baseUrl: "https://host/bnote" },
    });
    expect(await record(() => remoteApi.setAllowedProjects(["/p/a"]))).toEqual({
      command: "remote_set_allowed_projects",
      args: { projects: ["/p/a"] },
    });
  });

  it("the key commands take no arguments", async () => {
    for (const [method, command] of [
      [remoteApi.keyGenerate, "remote_key_generate"],
      [remoteApi.keyReveal, "remote_key_reveal"],
      [remoteApi.keyRotate, "remote_key_rotate"],
    ] as const) {
      expect(await record(() => method())).toEqual({ command, args: undefined });
    }
  });

  it("an audit tail without a limit sends null, not an omitted field", async () => {
    // The Rust side reads `limit: Option<u32>`; an omitted field is the same
    // as null there, but the wrapper's contract is the explicit null so the
    // payload matches what `serde` sees from the UI.
    expect(await record(() => remoteApi.auditTail())).toEqual({
      command: "remote_audit_tail",
      args: { limit: null },
    });
    expect(await record(() => remoteApi.auditTail(25))).toEqual({
      command: "remote_audit_tail",
      args: { limit: 25 },
    });
  });

  it("live sessions and attach use the transcript id the backend keys on", async () => {
    expect(await record(() => remoteApi.liveSessions())).toEqual({
      command: "agent_live_sessions",
      args: undefined,
    });
    expect(await record(() => remoteApi.attachSession("t-1"))).toEqual({
      command: "agent_attach_session",
      args: { transcriptId: "t-1" },
    });
  });
});

describe("the daily-sync commands", () => {
  it("the form test and the session commands carry the server and key", async () => {
    expect(await record(() => syncApi.test("https://s", "k"))).toEqual({
      command: "sync_test",
      args: { server: "https://s", key: "k" },
    });
    expect(await record(() => syncApi.connect("https://s", "k", "dev-1"))).toEqual({
      command: "sync_connect",
      args: { server: "https://s", key: "k", deviceId: "dev-1" },
    });
    expect(await record(() => syncApi.disconnect())).toEqual({
      command: "sync_disconnect",
      args: undefined,
    });
    expect(await record(() => syncApi.status())).toEqual({
      command: "sync_status",
      args: undefined,
    });
  });

  it("push carries the day documents verbatim", async () => {
    const days = [{ date: "2026-12-01", content: "x", baseRev: 2, force: false }];
    expect(await record(() => syncApi.pushDays("https://s", "k", days))).toEqual({
      command: "sync_push_days",
      args: { server: "https://s", key: "k", days },
    });
  });

  it("pull keeps the explicit null that means every stored day", async () => {
    expect(await record(() => syncApi.pullDays("https://s", "k", null))).toEqual({
      command: "sync_pull_days",
      args: { server: "https://s", key: "k", dates: null },
    });
    expect(await record(() => syncApi.pullDays("https://s", "k", ["2026-12-01"]))).toEqual({
      command: "sync_pull_days",
      args: { server: "https://s", key: "k", dates: ["2026-12-01"] },
    });
  });
});
