/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { NotesLockButton } from "./NotesLockButton";
import { DEFAULT_SETTINGS, setConfigSnapshot, useAppStore } from "@/state/appStore";
import { DEFAULT_MAIN_COLUMNS } from "@/study/layoutModel";

/**
 * The notes position lock in the notes status bar: it reflects the persisted
 * setting and toggles it on click.
 */

const hosts: HTMLDivElement[] = [];

async function mount(): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(NotesLockButton));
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
  setConfigSnapshot({});
  useAppStore.setState({
    settings: { ...DEFAULT_SETTINGS },
    mainColumns: { ...DEFAULT_MAIN_COLUMNS },
  });
});

describe("the notes lock button", () => {
  it("starts unlocked and toggles the setting on click", async () => {
    const { host, unmount } = await mount();
    const button = host.querySelector<HTMLButtonElement>(".notes-lock-btn");
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      button?.click();
    });
    expect(useAppStore.getState().settings.notesPositionLocked).toBe(true);
    expect(button?.getAttribute("aria-pressed")).toBe("true");
    expect(button?.classList.contains("locked")).toBe(true);

    await act(async () => {
      button?.click();
    });
    expect(useAppStore.getState().settings.notesPositionLocked).toBe(false);
    expect(button?.getAttribute("aria-pressed")).toBe("false");
    await unmount();
  });
});
