/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerUseStatus } from "@/lib/tauri";
import { ComputerUseTab } from "./ComputerUseTab";
import { useAppStore } from "@/state/appStore";

const state = vi.hoisted(() => ({
  status: {
    enabled: false,
    allowSystemInput: false,
    apps: [] as ComputerUseStatus["apps"],
    accessibility: false,
    screenRecording: false,
    platform: "macos",
    configError: null as string | null,
  } as ComputerUseStatus,
  calls: [] as string[],
}));

const api = vi.hoisted(() => ({
  status: vi.fn(async () => state.status),
  setEnabled: vi.fn(async (enabled: boolean) => {
    state.calls.push(`enabled:${enabled}`);
    state.status = { ...state.status, enabled };
    return state.status;
  }),
  setAllowSystemInput: vi.fn(async (enabled: boolean) => {
    state.calls.push(`system:${enabled}`);
    state.status = { ...state.status, allowSystemInput: enabled };
    return state.status;
  }),
  setAppDecision: vi.fn(async () => state.status),
  revokeApp: vi.fn(async (bundleId: string) => {
    state.calls.push(`revoke:${bundleId}`);
    state.status = {
      ...state.status,
      apps: state.status.apps.filter((app) => app.bundleId !== bundleId),
    };
    return state.status;
  }),
  requestPermission: vi.fn(async (kind: string) => {
    state.calls.push(`permission:${kind}`);
    state.status = {
      ...state.status,
      ...(kind === "accessibility" ? { accessibility: true } : { screenRecording: true }),
    };
    return state.status;
  }),
}));

const openUrl = vi.hoisted(() =>
  vi.fn(async (_url: string) => {
    state.calls.push("open");
  }),
);

vi.mock("@/lib/tauri", () => ({ computerUseApi: api }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const hosts: HTMLDivElement[] = [];

async function mount(): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(ComputerUseTab));
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((el) =>
    el.textContent?.includes(text),
  );
  if (!found) throw new Error(`button "${text}" not found`);
  return found;
}

function switchAt(host: HTMLElement, index: number): HTMLButtonElement {
  const found = host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[index];
  if (!found) throw new Error(`switch ${index} not found`);
  return found;
}

async function click(el: HTMLButtonElement): Promise<void> {
  await act(async () => {
    el.click();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  state.status = {
    enabled: false,
    allowSystemInput: false,
    apps: [],
    accessibility: false,
    screenRecording: false,
    platform: "macos",
    configError: null,
  };
  state.calls = [];
  api.status.mockClear();
  api.setEnabled.mockClear();
  api.setAllowSystemInput.mockClear();
  api.revokeApp.mockClear();
  api.requestPermission.mockClear();
  openUrl.mockClear();
  useAppStore.setState({ toast: null });
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("Computer Use settings tab", () => {
  it("loads status and gates system input behind the global switch", async () => {
    const host = await mount();
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(switchAt(host, 0).getAttribute("aria-checked")).toBe("false");
    expect(switchAt(host, 1).disabled).toBe(true);

    await click(switchAt(host, 0));
    expect(state.calls).toContain("enabled:true");
    expect(switchAt(host, 1).disabled).toBe(false);

    await click(switchAt(host, 1));
    expect(state.calls).toContain("system:true");
    expect(switchAt(host, 1).getAttribute("aria-checked")).toBe("true");
  });

  it("opens the macOS permission panel and refreshes the granted state", async () => {
    const host = await mount();
    expect(host.textContent).not.toContain("已授权");

    await click(button(host, "去授权"));
    expect(state.calls).toContain("permission:accessibility");
    expect(openUrl).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    );
    expect(host.textContent).toContain("已授权");
  });

  it("lists remembered apps and revokes one", async () => {
    state.status = {
      ...state.status,
      apps: [{ bundleId: "com.apple.TextEdit", name: "TextEdit", decision: "allow" }],
    };
    const host = await mount();
    expect(host.textContent).toContain("TextEdit");
    expect(host.textContent).toContain("com.apple.TextEdit");
    expect(host.textContent).toContain("允许");

    await click(button(host, "撤销"));
    expect(state.calls).toContain("revoke:com.apple.TextEdit");
    expect(host.textContent).toContain("还没有记住的应用权限");
  });

  it("surfaces a malformed config file instead of hiding it", async () => {
    state.status = { ...state.status, configError: "CONFIG_INVALID: bad json" };
    const host = await mount();
    expect(host.textContent).toContain("配置文件无效");
    expect(host.textContent).toContain("bad json");
  });
});
