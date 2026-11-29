import { describe, expect, it } from "vitest";
import { createEditor } from "./setup";
import { documentPath, setDocPath } from "./docPath";
import { autoNumberEnabledFor } from "./numbering";

/**
 * The document path must be part of a view's first state.
 *
 * The note editor hands a document over to a fresh instance when the layout is
 * switched (EditorPane's handoff). That instance used to be created without a
 * path and then skip the disk read, so it held a real file while claiming to be
 * an unnamed buffer: relative images lost their base and a daily note was
 * numbered by the **global** switch although the daily one is off (observed on
 * a real daily note).
 */
function mount(doc: string, docPath?: string | null) {
  const host = document.createElement("div");
  document.body.append(host);
  return createEditor(host, doc, { onDocChanged: () => {}, onCursorMoved: () => {} }, { docPath });
}

describe("a view is created for a file, not for an anonymous document", () => {
  it("the initial path is readable before any transaction", () => {
    const view = mount("# 2026-11-29\n", "/vault/Daily/2026-11-29.md");
    expect(documentPath(view.state)).toBe("/vault/Daily/2026-11-29.md");
    view.destroy();
  });

  it("a carried document keeps the path that decides its daily-note rules", () => {
    const path = "/vault/Daily/2026-11-29.md";
    const view = mount("# 2026-11-29\n\n# 待办\n", path);
    const settings = { autoNumberHeadings: true, daily: { numberHeadings: false } };

    expect(autoNumberEnabledFor(documentPath(view.state), settings)).toBe(false);
    view.destroy();
  });

  it("without a path the view is a real unnamed buffer", () => {
    const view = mount("# 标题\n");
    expect(documentPath(view.state)).toBeNull();
    view.destroy();
  });

  it("switching the file still goes through setDocPath", () => {
    const view = mount("a\n", "/vault/a.md");
    view.dispatch({ effects: setDocPath.of("/vault/b.md") });
    expect(documentPath(view.state)).toBe("/vault/b.md");
    view.destroy();
  });
});
