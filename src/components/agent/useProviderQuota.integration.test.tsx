import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
);

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import type { ProviderQuota } from "@/lib/tauri";
import { useProviderQuota } from "./useProviderQuota";

function Probe({ providerId, refreshKey }: { providerId: string | null; refreshKey: number }) {
  const quota = useProviderQuota(providerId, refreshKey);
  return createElement(
    "span",
    null,
    quota ? `${quota.providerId}:${quota.remainingPercent}` : "none",
  );
}

const hosts: HTMLDivElement[] = [];
const roots: ReturnType<typeof createRoot>[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  for (const host of hosts.splice(0)) host.remove();
  invokeMock.mockReset();
});

function quota(providerId: string, remainingPercent: number): ProviderQuota {
  return { providerId, providerName: providerId, remainingPercent, windows: [] };
}

describe("useProviderQuota", () => {
  it("drops the old provider's figure on switch and ignores a late response", async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));

    const host = document.createElement("div");
    document.body.append(host);
    hosts.push(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(createElement(Probe, { providerId: "p1", refreshKey: 0 }));
    });
    // Switching before the first provider answered must not keep p1's slot.
    await act(async () => {
      root.render(createElement(Probe, { providerId: "p2", refreshKey: 0 }));
    });
    expect(host.textContent).toBe("none");
    await act(async () => resolveSecond(quota("p2", 40)));
    expect(host.textContent).toBe("p2:40");
    // The late p1 answer lands after the switch and is discarded.
    await act(async () => resolveFirst(quota("p1", 55)));
    expect(host.textContent).toBe("p2:40");
  });

  it("refreshes when a request finished without clearing the last figure", async () => {
    invokeMock.mockImplementation(async (_command, args) => {
      const providerId = (args as { providerId: string }).providerId;
      return quota(providerId, invokeMock.mock.calls.length === 1 ? 70 : 60);
    });
    const host = document.createElement("div");
    document.body.append(host);
    hosts.push(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(createElement(Probe, { providerId: "p1", refreshKey: 0 }));
    });
    expect(host.textContent).toBe("p1:70");
    await act(async () => {
      root.render(createElement(Probe, { providerId: "p1", refreshKey: 1 }));
    });
    expect(host.textContent).toBe("p1:60");
  });
});
