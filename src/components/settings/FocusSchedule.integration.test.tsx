/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FocusScheduleCard } from "./FocusSchedule";
import { useFocusStore } from "@/focus/store";
import { useAppStore } from "@/state/appStore";
import { createTimerState } from "@/focus/timer";
import { dayKey, emptySchedule } from "@/focus/schedule";

/**
 * The plan grid is the other way out of the focus contract. A click on a
 * focused hour must not write anything by itself: it opens the reason form,
 * and only a reason that passes the exit rule writes that one hour and spends
 * one exit. Taking a rest hour back is free and immediate.
 */

/** The same twenty-one distinct characters the store tests use. */
const REASON = "今天身体不舒服需要去医院检查一下顺便开点药";

const TODAY = dayKey(new Date());
const hosts: HTMLDivElement[] = [];

async function mount(): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(FocusScheduleCard));
  });
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function cell(host: HTMLElement, hour: number): HTMLButtonElement {
  const el = host.querySelector<HTMLButtonElement>(
    `.focus-schedule-cell[data-day="${TODAY}"][data-hour="${hour}"]`,
  );
  if (!el) throw new Error("the grid did not render the cell");
  return el;
}

/** A controlled textarea only sees the native setter plus an input event. */
function type(textarea: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, text);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  useFocusStore.setState({
    timer: createTimerState(),
    schedule: emptySchedule(),
    exitedBlock: null,
    now: Date.now(),
    locked: false,
    hardLock: false,
    hardActive: false,
    exitLedger: { day: TODAY, count: 0 },
    exitQuota: null,
  });
  useAppStore.setState({ homePath: "/home/.bnote", toast: null });
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("the plan grid charges a reason per hour", () => {
  it("a click opens the form and writes nothing until it is submitted", async () => {
    const { host, unmount } = await mount();

    await act(async () => cell(host, 12).click());

    expect(host.querySelector("textarea")).not.toBeNull();
    expect(useFocusStore.getState().schedule.rest[TODAY]).toBeUndefined();
    expect(useFocusStore.getState().exitLedger.count).toBe(0);

    await unmount();
  });

  it("a reason that breaks the rule is refused and the hour stays focused", async () => {
    const { host, unmount } = await mount();
    await act(async () => cell(host, 12).click());
    const textarea = host.querySelector("textarea");
    if (!textarea) throw new Error("the form did not open");

    await act(async () => type(textarea, "太累"));
    const submit = host.querySelector<HTMLButtonElement>(".exit-reason-actions .btn.primary");
    await act(async () => submit?.click());

    expect(host.querySelector(".settings-error")?.textContent).toContain("至少 20 个字");
    expect(useFocusStore.getState().schedule.rest[TODAY]).toBeUndefined();
    expect(useFocusStore.getState().exitLedger.count).toBe(0);

    await unmount();
  });

  it("a valid reason writes that one hour and spends one exit", async () => {
    const { host, unmount } = await mount();
    await act(async () => cell(host, 12).click());
    const textarea = host.querySelector("textarea");
    if (!textarea) throw new Error("the form did not open");

    await act(async () => type(textarea, REASON));
    const submit = host.querySelector<HTMLButtonElement>(".exit-reason-actions .btn.primary");
    await act(async () => submit?.click());

    expect(useFocusStore.getState().schedule.rest[TODAY]).toEqual([12]);
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 1 });
    expect(host.querySelector("textarea")).toBeNull();
    expect(useAppStore.getState().toast).toContain("改为不专注");

    await unmount();
  });

  it("taking a rest hour back is immediate and free", async () => {
    useFocusStore.setState({ schedule: { rest: { [TODAY]: [12, 13] } } });
    const { host, unmount } = await mount();

    await act(async () => cell(host, 12).click());

    expect(host.querySelector("textarea")).toBeNull();
    expect(useFocusStore.getState().schedule.rest[TODAY]).toEqual([13]);
    expect(useFocusStore.getState().exitLedger.count).toBe(0);

    await unmount();
  });
});
