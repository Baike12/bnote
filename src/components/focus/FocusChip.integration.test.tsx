/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { FocusChip } from "./FocusChip";
import { useFocusStore } from "@/focus/store";
import { createTimerState } from "@/focus/timer";

/**
 * The status-bar row in the two states that change what it shows: a running
 * stretch replaces the duration chips with one status chip, and a plan break
 * keeps a countdown in the row instead of leaving it empty.
 */

const DAY = "2026-11-07";

/** A local instant, independent of the machine's time zone. */
function local(hour: number, minute: number): number {
  return new Date(2026, 10, 7, hour, minute).getTime();
}

const hosts: HTMLDivElement[] = [];

async function mount(): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(FocusChip));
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
  useFocusStore.setState({
    timer: createTimerState(),
    schedule: { rest: {} },
    exitedBlock: null,
    now: Date.now(),
    locked: false,
  });
});

describe("the focus row", () => {
  it("offers one chip per configured duration while nothing runs", async () => {
    // A focus window, so the row is not also showing a break countdown.
    useFocusStore.setState({ now: local(9, 10) });
    const { host, unmount } = await mount();
    const chips = [...host.querySelectorAll(".focus-chip")];
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toBe("25:00");
    await unmount();
  });

  it("counts a plan break down to the next cycle", async () => {
    useFocusStore.setState({ now: local(9, 26), exitedBlock: null });
    const { host, unmount } = await mount();
    const rest = host.querySelector(".focus-chip.rest");
    expect(rest?.textContent).toContain("休息");
    expect(rest?.textContent).toContain("04:00");
    // The duration chips stay: a manual stretch can still be started.
    expect(host.querySelectorAll(".focus-chip")).toHaveLength(2);
    await unmount();
  });

  it("shows no break in an hour the user exited", async () => {
    useFocusStore.setState({ now: local(9, 26), exitedBlock: `${DAY}:9` });
    const { host, unmount } = await mount();
    expect(host.querySelector(".focus-chip.rest")).toBeNull();
    await unmount();
  });

  it("replaces the chips with the running countdown while a stretch runs", async () => {
    useFocusStore.setState({
      now: local(9, 10),
      timer: { ...createTimerState(), phase: "focus", endsAt: local(9, 25) },
    });
    const { host, unmount } = await mount();
    const running = host.querySelector(".focus-chip.running");
    expect(running?.textContent).toContain("专注中");
    expect(running?.textContent).toContain("15:00");
    expect(host.querySelector(".focus-chip.rest")).toBeNull();
    await unmount();
  });
});
