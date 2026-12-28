/**
 * @vitest-environment jsdom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { FileRootContext, ToolCard } from "./transcriptCards";
import { DisclosureContext, type DisclosureStore } from "./transcriptDisclosure";
import type { ToolRecord } from "./model";

/**
 * File tool rows show the absolute path the tool touched, not just the file
 * name: the model may pass a path relative to the session's working directory,
 * and the reader still needs to know where the write or read landed. The raw
 * call stays in the expanded arguments.
 */

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const ROOT = "/Users/baike3/CodeRepo/h20-gpu";

function mount(tool: ToolRecord, fileRoot: string | null, open = false): HTMLDivElement {
  const store: DisclosureStore = {
    get: () => ({ open, touched: true }),
    set: () => {},
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(
        DisclosureContext.Provider,
        { value: { store, prefix: "" } },
        createElement(
          FileRootContext.Provider,
          { value: fileRoot },
          createElement(ToolCard, { tool, disclosureKey: "k" }) as ReactNode,
        ),
      ),
    ),
  );
  return host;
}

describe("a file tool row's path", () => {
  it("shows a relative Write path as absolute under the file name", () => {
    const card = mount(
      {
        id: "t1",
        name: "Write",
        input: { file_path: "docs/references/style-contract.md", content: "a\nb" },
        output: "wrote",
        ok: true,
      },
      ROOT,
    );
    expect(card.querySelector(".agent-file-name")?.textContent).toBe("style-contract.md");
    expect(card.querySelector(".agent-file-path")?.textContent).toBe(
      `${ROOT}/docs/references/style-contract.md`,
    );
    expect(card.querySelector(".agent-file")?.getAttribute("title")).toBe(
      `${ROOT}/docs/references/style-contract.md`,
    );
  });

  it("shows every file tool's absolute path: Read, Edit, NotebookEdit", () => {
    const rows: Array<{ tool: ToolRecord; path: string }> = [
      {
        tool: { id: "r", name: "Read", input: { file_path: "src/lib.rs" }, ok: true },
        path: `${ROOT}/src/lib.rs`,
      },
      {
        tool: {
          id: "e",
          name: "Edit",
          input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
          ok: true,
        },
        path: `${ROOT}/src/a.ts`,
      },
      {
        tool: {
          id: "n",
          name: "NotebookEdit",
          input: { notebook_path: "notes/n.ipynb" },
          ok: true,
        },
        path: `${ROOT}/notes/n.ipynb`,
      },
    ];
    for (const row of rows) {
      const card = mount(row.tool, ROOT);
      expect(card.querySelector(".agent-file-path")?.textContent).toBe(row.path);
      act(() => root?.unmount());
      host?.remove();
      root = null;
      host = null;
    }
  });

  it("keeps an absolute path unchanged", () => {
    const card = mount(
      { id: "t2", name: "Read", input: { file_path: `${ROOT}/SKILL.md` }, ok: true },
      ROOT,
    );
    expect(card.querySelector(".agent-file-path")?.textContent).toBe(`${ROOT}/SKILL.md`);
  });

  it("shows no second line when the path is just the file name", () => {
    const card = mount({ id: "t3", name: "Read", input: { file_path: "a.md" }, ok: true }, null);
    expect(card.querySelector(".agent-file-name")?.textContent).toBe("a.md");
    expect(card.querySelector(".agent-file-path")).toBeNull();
  });

  it("keeps the model's relative path in the expanded arguments", () => {
    const card = mount(
      {
        id: "t4",
        name: "Write",
        input: { file_path: "docs/a.md", content: "x" },
        output: "wrote",
        ok: true,
      },
      ROOT,
      true,
    );
    const args = card.querySelector(".agent-tool-args pre")?.textContent ?? "";
    expect(args).toContain('"file_path": "docs/a.md"');
  });
});
