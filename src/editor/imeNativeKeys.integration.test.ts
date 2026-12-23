import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The page half of native raw key capture: the Rust monitor calls
 * `window.__bnoteNativeKey(payload)` with a plain key that must never reach the
 * system IME. The adapter dispatches a real DOM KeyboardEvent on the focused
 * element (so the vim engine and composer routing run unchanged) and gives
 * printable characters the browser editing step synthetic events lack.
 */

const tauri = vi.hoisted(() => ({
  setInputSource: vi.fn(),
  getCurrentInputSource: vi.fn(),
  listInputSources: vi.fn(),
  setImeKeyCapture: vi.fn(async () => {}),
}));

vi.mock("@/lib/tauri", () => ({ api: tauri }));

import { dispatchNativeKey } from "./imeNativeKeys";
import { imeYield } from "./imeSwitch";

const ABC = "com.apple.keylayout.ABC";

const hosts: HTMLElement[] = [];

function mountHost(focus = true): HTMLDivElement {
  const host = document.createElement("div");
  host.tabIndex = -1;
  document.body.appendChild(host);
  hosts.push(host);
  if (focus) host.focus();
  return host;
}

let execCommand: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  tauri.getCurrentInputSource.mockResolvedValue(ABC);
  tauri.listInputSources.mockResolvedValue([]);
  tauri.setInputSource.mockResolvedValue({
    switched: true,
    tisMs: 1,
    contextApplied: true,
    contextMs: 0,
  });
  execCommand = vi.fn(() => true);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: execCommand,
  });
});

afterEach(async () => {
  // Focus on a plain host switches the source away from the writing one (the
  // focus reconciliation runs the real policy); settle that intent before the
  // next test.
  imeYield();
  await new Promise((r) => setTimeout(r, 0));
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (const host of hosts.splice(0)) host.remove();
  // Remove the own property so another test file sees jsdom's original shape.
  Reflect.deleteProperty(document, "execCommand");
});

describe("native key forwarding", () => {
  it("dispatches a synthetic keydown and inserts an unhandled printable character", () => {
    const host = mountHost();
    const seen: KeyboardEvent[] = [];
    host.addEventListener("keydown", (event) => seen.push(event));

    dispatchNativeKey({
      key: "e",
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: true,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].key).toBe("e");
    expect(seen[0].shiftKey).toBe(true);
    expect(seen[0].repeat).toBe(true);
    expect(seen[0].bubbles).toBe(true);
    expect(seen[0].cancelable).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "e");
  });

  it("does not duplicate text when the vim engine or a key handler took the key", () => {
    const host = mountHost();
    host.addEventListener("keydown", (event) => event.preventDefault());

    dispatchNativeKey({ key: "b" });

    expect(execCommand).not.toHaveBeenCalled();
  });

  it("never types for named keys or modifier chords", () => {
    const host = mountHost();
    const seen: string[] = [];
    host.addEventListener("keydown", (event) => seen.push(event.key));

    dispatchNativeKey({ key: "Escape" });
    dispatchNativeKey({ key: "Enter" });
    dispatchNativeKey({ key: "d", ctrlKey: true });
    dispatchNativeKey({ key: "a", metaKey: true });
    dispatchNativeKey({ key: "x", altKey: true });

    expect(seen).toEqual(["Escape", "Enter", "d", "a", "x"]);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("inserts into a focused line input through setRangeText and fires input", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    hosts.push(input);
    input.focus();
    const onInput = vi.fn();
    input.addEventListener("input", onInput);

    dispatchNativeKey({ key: "q" });

    expect(input.value).toBe("q");
    expect(onInput).toHaveBeenCalledTimes(1);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("the global bridge is installed for the native monitor", () => {
    const bridge = (window as Window & { __bnoteNativeKey?: unknown }).__bnoteNativeKey;
    expect(bridge).toBe(dispatchNativeKey);
  });
});
