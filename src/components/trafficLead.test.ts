import { describe, expect, it } from "vitest";
import { readAllCss } from "@/styles/cssSource";
import { readFileSync } from "node:fs";

/**
 * The macOS traffic lights (overlay title bar) cover the top-left 78px of the
 * window. Which column reaches that corner is not fixed: the focused swap
 * (`.agent-focused`, driven by mainColumn) moves the content column to
 * `order: 0`. The clearance must follow the order, never stay on the
 * assistant header - otherwise the code toolbar's first buttons (file tree /
 * diff / terminal) sit under the traffic lights in code mode (observed).
 */
const css = readAllCss().replace(/\/\*[\s\S]*?\*\//g, "");
const studyLayout = readFileSync("src/components/study/StudyLayout.tsx", "utf8");
const codeLayout = readFileSync("src/components/code/CodeLayout.tsx", "utf8");
const investLayout = readFileSync("src/components/invest/InvestLayout.tsx", "utf8");
const mermaidBlock = readFileSync("src/components/agent/MermaidBlock.tsx", "utf8");

/** The declarations of every rule block whose selector list contains `selector`. */
const declsOf = (selector: string): string => {
  const out: string[] = [];
  for (const block of css.split("}")) {
    const at = block.lastIndexOf("{");
    if (at < 0) continue;
    const selectors = block
      .slice(0, at)
      .split(",")
      .map((s) => s.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) out.push(block.slice(at + 1));
  }
  return out.join("\n");
};

describe("traffic-light clearance follows the leftmost column", () => {
  it("the assistant header yields while the assistant is leftmost", () => {
    expect(declsOf(".study-layout:not(.agent-focused) .agent-header")).toMatch(
      /padding-left:\s*var\(--study-lead/,
    );
  });

  it("the content headers yield once the focused swap moves them to the far left", () => {
    expect(declsOf(".study-layout.agent-focused:not(.pure-mode) .content-toolbar")).toMatch(
      /padding-left:\s*var\(--study-lead/,
    );
    expect(declsOf(".study-layout.agent-focused:not(.pure-mode) .code-toolbar")).toMatch(
      /padding-left:\s*var\(--study-lead/,
    );
  });

  it("pure mode has no middle column, so the clearance follows the agent even when agent-focused", () => {
    expect(declsOf(".code-layout.pure-mode:not(.with-projects) .agent-header")).toMatch(
      /padding-left:\s*var\(--study-lead/,
    );
    // The content column is on the right in pure mode: the swap's clearance
    // must not stay on its toolbar.
    expect(css).not.toMatch(/\.study-layout\.agent-focused\s+\.content-toolbar/);
    expect(css).not.toMatch(/\.study-layout\.agent-focused\s+\.code-toolbar/);
  });

  it("every three-column layout derives its arrangement class from the one state", () => {
    for (const source of [studyLayout, codeLayout]) {
      expect(source).toContain("focusedClass(mainColumn)");
    }
    // Invest swaps the agent and the chart only; the notes never move there.
    expect(investLayout).toContain("investFocusedClass(mainColumn)");
    const model = readFileSync("src/study/layoutModel.ts", "utf8");
    expect(model).toContain('"agent-focused" | "notes-focused" | null');
    expect(model).toContain('investFocusedClass(mainColumn: MainColumn): "agent-focused" | null');
  });

  it("invest's flat list rail owns the clearance and the agent header returns to normal padding", () => {
    expect(declsOf(".invest-list-head")).toMatch(/padding-left:\s*var\(--study-lead/);
    expect(declsOf(".study-layout.invest-layout .agent-header")).toMatch(/padding-left:\s*12px/);
  });
});

/**
 * Pure mode is a two-column arrangement of its own.
 *
 * Regression (observed 2026-12-14): entering pure mode while the agent held
 * the middle column (`mainColumn = "agent"`, what ⌘⌥A leaves behind) kept the
 * agent-focused order and widths, so the pure layout came out content |
 * agent — the exact mirror of the contract (agent left, content right).
 */
describe("pure mode is its own two-column arrangement", () => {
  it("puts the agent left at its own width, whatever mainColumn says", () => {
    expect(declsOf(".code-layout.pure-mode > .study-left")).toMatch(/order:\s*0/);
    expect(declsOf(".code-layout.pure-mode > .study-left")).toMatch(/width:\s*var\(--agent-w\)/);
    expect(declsOf(".code-layout.pure-mode > .resizer-agent")).toMatch(/order:\s*1/);
  });

  it("gives the content the remainder on the right", () => {
    const content = declsOf(".code-layout.pure-mode > .content-pane");
    expect(content).toMatch(/order:\s*2/);
    expect(content).toMatch(/flex:\s*1 1 0/);
  });

  it("keeps the hidden notes column and its divider out of the row", () => {
    expect(declsOf(".code-layout.pure-mode > .study-right")).toMatch(/display:\s*none/);
    expect(declsOf(".code-layout.pure-mode > .resizer-content")).toMatch(/display:\s*none/);
  });
});

/**
 * The fullscreen Mermaid viewer is a window-level overlay (`inset: 0`,
 * portaled to the body), so it covers every column header. It must own the
 * window chrome those headers otherwise provide: the 78px traffic-light
 * clearance on its title bar, and the window drag region. Regression
 * (observed 2026-12-05): at 100% the traffic lights painted over the title's
 * first glyphs because the bar's only padding was 16px, and with the overlay
 * open the window had no drag handle at all.
 */
describe("the Mermaid viewer owns the window chrome it covers", () => {
  it("its bar yields the traffic-light corner", () => {
    expect(css).toMatch(/\.agent-mermaid-viewer-bar\s*\{[^}]*padding:[^;}]*var\(--study-lead/);
  });

  it("its bar is the drag region", () => {
    expect(mermaidBlock).toMatch(/className="agent-mermaid-viewer-bar"[^>]*data-tauri-drag-region/);
  });
});

/**
 * The swap follows the click, not the press.
 *
 * Regression (2026-12-01): the swap ran on pointerdown. Reordering the panes
 * at press time moved the pressed element (a file-tree row, a panel button)
 * out from under the pointer before mouseup, so no click was dispatched to
 * it: clicking a file while the assistant was in the middle swapped the
 * column and opened nothing. The click capture runs before the target's own
 * handler and the DOM only moves after the event.
 */
describe("the focused swap follows a completed click", () => {
  const panelView = readFileSync("src/components/agent/AgentPanelView.tsx", "utf8");
  it("every swap site listens to click, never pointerdown", () => {
    for (const source of [studyLayout, codeLayout, investLayout, panelView]) {
      expect(source).not.toMatch(/onPointerDownCapture/);
      expect(source).toMatch(/onClickCapture/);
    }
  });

  it("a side notes column never claims the middle on a click", () => {
    // Regression (2026-12-06): clicking the rightmost notes reordered all
    // three columns under the pointer and dropped the caret into a read-only
    // preview. The notes move to the middle only through ⌘⌥N (region.focus-notes)
    // and the pane is typable only when it is the middle (notesColumnEditable).
    for (const source of [studyLayout, codeLayout, investLayout]) {
      expect(source).not.toMatch(/setMainColumn\("notes"\)/);
    }
  });
});

/**
 * The focused swap moves the two panes between columns; the **column** widths
 * must not move with them. Each column keeps its width and the pane that lands
 * in it is resized to it, so the three columns (and the notes column) stay
 * exactly where they were.
 */
describe("the focused swap keeps the column widths, not the pane widths", () => {
  const ruleOf = (selector: string): string => {
    for (const block of css.split("}")) {
      const at = block.lastIndexOf("{");
      if (at < 0) continue;
      if (block.slice(0, at).trim() === selector) return block.slice(at + 1);
    }
    throw new Error(`${selector} 规则消失`);
  };

  it("the pane that moves left takes the left column's width", () => {
    expect(ruleOf(".study-layout.agent-focused .content-pane")).toMatch(
      /width:\s*var\(--agent-w\)/,
    );
  });

  it("the pane that moves to the middle takes the middle column's width", () => {
    const rule = ruleOf(".study-layout.agent-focused .study-left");
    expect(rule).toMatch(/flex:\s*0 0 var\(--content-w\)/);
    expect(rule).toMatch(/width:\s*var\(--content-w\)/);
  });

  it("the notes column in the middle takes the middle width, the content column the remainder", () => {
    const notes = ruleOf(".study-layout.notes-focused .study-right");
    expect(notes).toMatch(/order:\s*2/);
    expect(notes).toMatch(/flex:\s*0 0 var\(--content-w\)/);
    expect(notes).toMatch(/width:\s*var\(--content-w\)/);

    const content = ruleOf(".study-layout.notes-focused .content-pane");
    expect(content).toMatch(/order:\s*4/);
    expect(content).toMatch(/flex:\s*1 1 0/);
  });

  it("a divider finds its neighbours by geometry, whatever arrangement is on screen", () => {
    // The left / middle / right role of a pane is a rendering fact (CSS
    // `order` decides it). Deriving it from mainColumn again would be a second
    // copy of the arrangement logic, and the two would drift the moment a new
    // arrangement exists — so the drag reads the columns' real positions.
    for (const layout of [studyLayout, codeLayout, investLayout]) {
      expect(layout).toContain("columnsInOrder(host)");
      expect(layout).not.toMatch(/\bconst swapped\b/);
    }
    const columns = readFileSync("src/components/layoutColumns.ts", "utf8");
    expect(columns).toMatch(/getBoundingClientRect\(\)\.left\s*-/);
  });

  it("dragging goes through the seam functions, never the raw drag model", () => {
    // docs/TESTING.md registry "seam drift": a component that calls the
    // propagation model directly can pass measurements in the wrong argument
    // positions (the shipped divider bug). The call shape must live in the
    // model module's seam functions; raw dragLeftEdge/dragMiddleEdge calls in
    // a component file are the bug reintroduced.
    for (const layout of [studyLayout, codeLayout, investLayout]) {
      expect(layout).toMatch(/leftDividerWidths\(/);
      expect(layout).toMatch(/middleDividerWidth\(/);
      expect(layout).not.toMatch(/dragLeftEdge\(/);
      expect(layout).not.toMatch(/dragMiddleEdge\(/);
      // No "swap the roles of the widths while swapped" mapping: that was the
      // pane-width model (each pane dragging its own width around).
      expect(layout).not.toMatch(/swapped\s*\?\s*widths\./);
      expect(layout).not.toMatch(/widths\.(agent|content)/);
    }
  });
});
