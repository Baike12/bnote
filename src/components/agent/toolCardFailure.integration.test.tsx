/**
 * @vitest-environment jsdom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ToolCard } from "./transcriptCards";
import { DisclosureContext, type DisclosureStore } from "./transcriptDisclosure";
import type { ToolRecord } from "./model";

/**
 * A failed tool call, in the real DOM.
 *
 * The 2026-12-08 report — an edit row said "失败" and its expanded card showed
 * only the attempted diff — passed the summary unit tests: they never render
 * the card body, so an output the change branch swallowed was invisible to
 * them. This test mounts the card the panel mounts and reads the reason out of
 * the DOM.
 */

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

/** The disclosure store starts every row open, so the body renders on mount. */
function mountOpen(tool: ToolRecord): HTMLDivElement {
  const store: DisclosureStore = {
    get: () => ({ open: true, touched: true }),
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
        createElement(ToolCard, { tool, disclosureKey: "k" }) as ReactNode,
      ),
    ),
  );
  return host;
}

const FAILED_EDIT: ToolRecord = {
  id: "t1",
  name: "Edit",
  input: { file_path: "SKILL.zh.md", old_string: "# 收束进程级全局状态", new_string: "# 遏制" },
  output: "<tool_use_error>String to replace not found in file.</tool_use_error>",
  ok: false,
};

describe("a failed tool card", () => {
  it("shows the provider's reason above the attempted diff", () => {
    const host = mountOpen(FAILED_EDIT);
    const error = host.querySelector(".agent-tool-io.is-error");
    expect(error?.textContent).toContain("String to replace not found");
    expect(host.querySelector(".agent-diff")).not.toBeNull();
    // The reason is rendered once: the diff is the payload, not a second copy.
    expect(host.textContent?.match(/String to replace not found/g)).toHaveLength(1);
  });

  it("opens even when its success payload would have no expander", () => {
    const host = mountOpen({
      id: "t2",
      name: "Read",
      input: { file_path: "a.md" },
      ok: false,
      output: "no such file",
    });
    const card = host.querySelector("details.agent-tool");
    expect(card?.className).not.toContain("is-plain");
    expect(host.querySelector(".agent-tool-io.is-error")?.textContent).toBe("no such file");
  });

  it("keeps a successful call's output in its own block, untinted", () => {
    const host = mountOpen({ ...FAILED_EDIT, ok: true, output: "" });
    expect(host.querySelector(".agent-tool-io.is-error")).toBeNull();
  });
});
