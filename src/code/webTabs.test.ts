import { describe, expect, it } from "vitest";
import {
  addWebTab,
  closeWebTabState,
  filePathOf,
  fileTabTouched,
  MAX_WEB_TABS,
  nextWebTabId,
  parseWebAddress,
  resolveProjectPath,
  setWebTabTitle,
  setWebTabUrl,
  webTabIdFromLabel,
  webTabLabel,
  webTabTitle,
  type WebTab,
} from "./webTabs";

const tab = (id: number, url = `https://example.com/${id}`, title = ""): WebTab => ({
  id,
  url,
  title,
});

describe("web tab list", () => {
  it("ids only grow, so a closed tab's native view can never be reused", () => {
    expect(nextWebTabId([])).toBe(1);
    expect(nextWebTabId([tab(1), tab(7), tab(3)])).toBe(8);
  });

  it("the cap is a hard stop", () => {
    const tabs = Array.from({ length: MAX_WEB_TABS }, (_, i) => tab(i + 1));
    expect(addWebTab(tabs, tab(99))).toBe(tabs);
    expect(addWebTab([tab(1)], tab(2))).toHaveLength(2);
  });

  it("closing the active tab picks the right neighbor, else the left one", () => {
    const tabs = [tab(1), tab(2), tab(3)];
    expect(closeWebTabState(tabs, 2, 2)).toMatchObject({ activeId: 3 });
    expect(closeWebTabState(tabs, 3, 3)).toMatchObject({ activeId: 2 });
    expect(closeWebTabState(tabs, 2, 1).activeId).toBe(2);
  });

  it("closing the last tab leaves no active tab", () => {
    expect(closeWebTabState([tab(1)], 1, 1)).toEqual({ tabs: [], activeId: null });
    expect(closeWebTabState([], null, 5)).toEqual({ tabs: [], activeId: null });
  });

  it("updates only the named tab", () => {
    const tabs = [tab(1, "https://a", "A"), tab(2, "https://b", "B")];
    expect(setWebTabUrl(tabs, 2, "https://c")[1].url).toBe("https://c");
    expect(setWebTabTitle(tabs, 1, "T")[0].title).toBe("T");
    expect(setWebTabTitle(tabs, 9, "T")).toEqual(tabs);
  });

  it("labels round-trip to tab ids and reject anything else", () => {
    expect(webTabLabel(12)).toBe("code-preview-12");
    expect(webTabIdFromLabel("code-preview-12")).toBe(12);
    for (const bad of ["code-preview-0", "code-preview-x", "study-preview-3", ""]) {
      expect(webTabIdFromLabel(bad)).toBeNull();
    }
  });

  it("the strip title falls back from the page title to the file name to the URL", () => {
    expect(webTabTitle(tab(1, "https://a", "页面"))).toBe("页面");
    expect(webTabTitle(tab(1, "file:///p/reports/a.html"))).toBe("a.html");
    expect(webTabTitle(tab(1, ""))).toBe("新标签页");
  });
});

describe("the address bar", () => {
  const root = "/Users/me/repo";

  it("passes http(s) and file URLs through", () => {
    expect(parseWebAddress("https://example.com/a", root)).toEqual({
      url: "https://example.com/a",
      kind: "url",
    });
    expect(parseWebAddress("http://localhost:5173", root)).toEqual({
      url: "http://localhost:5173",
      kind: "url",
    });
    expect(parseWebAddress("file:///tmp/a.html?x=1", root)).toEqual({
      url: "file:///tmp/a.html?x=1",
      kind: "file",
    });
  });

  it("a dev server without a scheme is http, not https", () => {
    expect(parseWebAddress("localhost:5173", root)?.url).toBe("http://localhost:5173");
    expect(parseWebAddress("127.0.0.1:3000/", root)?.url).toBe("http://127.0.0.1:3000/");
    expect(parseWebAddress("app.localhost", root)?.url).toBe("http://app.localhost");
    expect(parseWebAddress("localhost", root)?.url).toBe("http://localhost");
  });

  it("a project path becomes a file URL", () => {
    expect(parseWebAddress("reports/a.html", root)).toEqual({
      url: "file:///Users/me/repo/reports/a.html",
      kind: "file",
    });
    expect(parseWebAddress("./reports/a.html", root)?.url).toBe(
      "file:///Users/me/repo/reports/a.html",
    );
    expect(parseWebAddress("/tmp/a.html", root)?.url).toBe("file:///tmp/a.html");
  });

  it("a relative path without a project has no meaning", () => {
    expect(parseWebAddress("reports/a.html", null)).toBeNull();
    expect(parseWebAddress("./a.html", null)).toBeNull();
    expect(parseWebAddress("/tmp/a.html", null)?.url).toBe("file:///tmp/a.html");
  });

  it("a bare host is https; empty input is nothing", () => {
    expect(parseWebAddress("example.com/x", root)?.url).toBe("https://example.com/x");
    expect(parseWebAddress("   ", root)).toBeNull();
  });
});

describe("file paths", () => {
  it("fold . and .. and keep an absolute path absolute", () => {
    expect(resolveProjectPath("/Users/me/repo", "src/../reports/a.html")).toBe(
      "/Users/me/repo/reports/a.html",
    );
    expect(resolveProjectPath("/Users/me/repo", "/tmp/a.html")).toBe("/tmp/a.html");
    expect(resolveProjectPath(null, "/tmp/a.html")).toBe("/tmp/a.html");
  });

  it("decodes a file URL's path and drops query and hash", () => {
    expect(filePathOf("file:///Users/me/my%20repo/a.html?v=2#x")).toBe("/Users/me/my repo/a.html");
    expect(filePathOf("https://example.com/a.html")).toBeNull();
  });

  it("a change reloads the tab only when it touched that file", () => {
    const root = "/repo";
    const url = "file:///repo/reports/a.html";
    expect(fileTabTouched(url, root, { changed: ["reports/a.html"], removed: [], added: [] })).toBe(
      true,
    );
    // An atomic save arrives as removed + added.
    expect(fileTabTouched(url, root, { changed: [], removed: ["reports/a.html"], added: [] })).toBe(
      true,
    );
    expect(fileTabTouched(url, root, { changed: ["reports/b.html"], removed: [], added: [] })).toBe(
      false,
    );
    expect(
      fileTabTouched("http://localhost:5173", root, {
        changed: ["index.html"],
        removed: [],
        added: [],
      }),
    ).toBe(false);
  });
});
