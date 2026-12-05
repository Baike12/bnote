import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudyMaterialsSwitcher } from "./StudyMaterialsSwitcher";
import { recordCommandChord } from "@/commands/lastChord";
import { useAppStore } from "@/state/appStore";
import { emptyStudyHistory, type StudyHistory } from "@/study/history";

/**
 * The materials switcher is the content region's ⌘S overlay: the same shape
 * and the same chord-repeat as the quick switcher, over one MRU list that
 * ignores kinds. The contract is the row order, the filter, Enter, and the
 * hold-the-modifier walk (press ⌘S again → next row, release → open it).
 */

const HISTORY: StudyHistory = {
  pdfs: [{ path: "/v/pdfs/a.pdf", relPath: "pdfs/a.pdf", title: "A", at: 10 }],
  urls: [{ url: "https://b.dev", title: "B", at: 30 }],
  weread: [{ url: "https://weread.qq.com/web/reader/c", title: "C", at: 20 }],
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(StudyMaterialsSwitcher));
  });
  return host;
}

function rows(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(".switcher-row")];
}

function activeIndex(el: HTMLElement): number {
  return rows(el).findIndex((row) => row.classList.contains("active"));
}

async function press(target: EventTarget, key: string, mods: { meta?: boolean } = {}) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, metaKey: mods.meta ?? false, bubbles: true }),
    );
  });
}

async function type(el: HTMLElement, text: string) {
  const input = el.querySelector<HTMLInputElement>(".switcher-input");
  if (!input) throw new Error("no input");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  // useSwitcherChord decides which keyup means "release the modifier" from
  // the platform; pin the Mac case so the test states one behavior.
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  useAppStore.setState({
    mode: "study",
    modal: "study-materials",
    vaultPath: "/v",
    studyContent: { kind: "pdf", path: "/v/pdfs/a.pdf", title: "A" },
    studyWereadBook: null,
    studyHistory: HISTORY,
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  useAppStore.setState({ modal: null });
});

describe("the study materials switcher", () => {
  it("lists one MRU list, the open material first and tagged 当前", async () => {
    const el = await mount();
    const items = rows(el);
    expect(items.map((r) => r.querySelector(".switcher-name")?.textContent)).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(items.map((r) => r.querySelector(".switcher-project")?.textContent)).toEqual([
      "当前",
      "网页",
      "微信读书",
    ]);
    expect(items[1]?.querySelector(".switcher-path")?.textContent).toBe("https://b.dev");
    expect(activeIndex(el)).toBe(0);
  });

  it("↑/↓ move the active row and Enter opens it", async () => {
    const el = await mount();
    const input = el.querySelector(".switcher-input")!;
    await press(input, "ArrowDown");
    expect(activeIndex(el)).toBe(1);
    await press(input, "Enter");
    expect(useAppStore.getState().modal).toBeNull();
    expect(useAppStore.getState().studyContent).toEqual({
      kind: "url",
      url: "https://b.dev",
      title: "B",
    });
  });

  it("choosing the open material only closes (it must not reload the page or the PDF)", async () => {
    const el = await mount();
    const before = useAppStore.getState().studyContent;
    await press(el.querySelector(".switcher-input")!, "Enter");
    expect(useAppStore.getState().modal).toBeNull();
    expect(useAppStore.getState().studyContent).toBe(before);
  });

  it("typing narrows the list by title, path or URL and restarts at the top", async () => {
    const el = await mount();
    await press(el.querySelector(".switcher-input")!, "ArrowDown");
    await type(el, "b.dev");
    expect(rows(el).map((r) => r.querySelector(".switcher-name")?.textContent)).toEqual(["B"]);
    expect(activeIndex(el)).toBe(0);
    await type(el, "nothing-matches");
    expect(rows(el)).toHaveLength(0);
    expect(el.querySelector(".switcher-empty")?.textContent).toBe("没有匹配的学习资料");
  });

  it("holding ⌘ and pressing S again walks the list; releasing ⌘ opens the row", async () => {
    // The dispatcher records the chord, then the command opens the overlay;
    // the repeat owner (the switcher) reads that chord when it registers.
    recordCommandChord(new KeyboardEvent("keydown", { key: "s", metaKey: true }));
    const el = await mount();
    await press(window, "s", { meta: true });
    expect(activeIndex(el)).toBe(1);
    await press(window, "s", { meta: true });
    expect(activeIndex(el)).toBe(2);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" }));
    });
    expect(useAppStore.getState().modal).toBeNull();
    expect(useAppStore.getState().studyContent).toEqual({
      kind: "url",
      url: "https://weread.qq.com/web/reader/c",
      title: "C",
    });
  });

  it("an empty history says so instead of showing a blank overlay", async () => {
    useAppStore.setState({ studyHistory: emptyStudyHistory(), studyContent: null });
    const el = await mount();
    expect(el.querySelector(".switcher-empty")?.textContent).toBe("还没有打开过学习资料");
  });
});
