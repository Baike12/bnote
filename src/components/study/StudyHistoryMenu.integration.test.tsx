import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudyHistoryMenu } from "./StudyHistoryMenu";
import type { StudyMaterial } from "@/study/history";

/**
 * The materials list is the content region's switcher: the reading chord
 * opens it and the keyboard must be able to finish the job. The contract is
 * the row order (current first, then the newest open), where the focus lands,
 * and that Enter / Escape do what a menu must do.
 */

const host: HTMLDivElement[] = [];

// recentMaterials' order: newest first. The current PDF is older than the
// page on purpose — the row the user is on still leads the list.
const materials: StudyMaterial[] = [
  { kind: "url", url: "https://b.dev", title: "B", at: 30 },
  { kind: "weread", url: "https://weread.qq.com/web/reader/c", title: "C", at: 20 },
  { kind: "pdf", path: "/v/pdfs/a.pdf", relPath: "pdfs/a.pdf", title: "A", at: 10 },
];

async function mount(args?: { materials?: StudyMaterial[]; currentKey?: string | null }) {
  const el = document.createElement("div");
  document.body.append(el);
  host.push(el);
  const onOpen = vi.fn();
  const onOpenChange = vi.fn();
  const root = createRoot(el);
  await act(async () => {
    root.render(
      createElement(StudyHistoryMenu, {
        open: true,
        onOpenChange,
        title: "A",
        materials: args?.materials ?? materials,
        currentKey: args?.currentKey ?? "pdf:/v/pdfs/a.pdf",
        onOpen,
        onRenameUrl: vi.fn(),
        onDeleteUrl: vi.fn(),
        onOpenShelf: vi.fn(),
        onImportPdf: vi.fn(),
      }),
    );
  });
  return { el, onOpen, onOpenChange };
}

function rows(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>("[data-material-row]")];
}

function press(key: string) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

afterEach(() => {
  for (const el of host.splice(0)) el.remove();
});

describe("the study materials switcher", () => {
  it("pins the open material first with a 当前 tag, then the newest open", async () => {
    const { el } = await mount();
    const items = rows(el);
    expect(items.map((r) => r.querySelector(".study-history-title")?.textContent)).toEqual([
      "A",
      "B",
      "C",
    ]);
    expect(items[0]?.querySelector(".study-history-tag")?.textContent).toBe("当前");
    expect(items[1]?.querySelector(".study-history-tag")?.textContent).toBe("网页");
    expect(items[2]?.querySelector(".study-history-tag")?.textContent).toBe("微信读书");
    // The second line says what the row is (path / URL / when).
    expect(items[0]?.querySelector(".study-history-sub")?.textContent).toBe("pdfs/a.pdf");
    expect(items[1]?.querySelector(".study-history-sub")?.textContent).toBe("https://b.dev");
  });

  it("opening the list puts the keyboard on the first row", async () => {
    const { el } = await mount();
    expect(document.activeElement).toBe(rows(el)[0]);
  });

  it("↑/↓ walk the rows and wrap at either end", async () => {
    const { el } = await mount();
    const items = rows(el);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(items[2]);
  });

  it("Escape closes the list and hands the focus back to the title button", async () => {
    const { el, onOpenChange } = await mount();
    press("ArrowDown");
    press("Escape");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(document.activeElement).toBe(el.querySelector(".content-title-btn"));
  });

  it("an empty list still takes the keyboard, on its first action, so Escape keeps working", async () => {
    const { el } = await mount({ materials: [], currentKey: null });
    expect(el.querySelector(".study-history-empty")?.textContent).toBe("还没有打开过学习资料");
    expect(document.activeElement).toBe(el.querySelector(".study-history-action"));
  });

  it("choosing another row opens that material; choosing the open one only closes", async () => {
    const { el, onOpen, onOpenChange } = await mount();
    const items = rows(el);
    items[2]?.click();
    expect(onOpen).toHaveBeenCalledWith(materials[1]);

    onOpen.mockClear();
    items[0]?.click();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(document.activeElement).toBe(el.querySelector(".content-title-btn"));
  });
});
