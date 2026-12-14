import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mode: "code" as "code" | "notes" | "study" | "invest" | "projects",
  root: "/Users/me/repo" as string | null,
  openWebTab: vi.fn(),
  openUrl: vi.fn(async () => {}),
}));

vi.mock("@/state/appStore", () => ({
  useAppStore: { getState: () => ({ mode: mocks.mode }) },
}));
vi.mock("@/code/store", () => ({
  useCodeStore: {
    getState: () => ({
      project: mocks.root ? { root: mocks.root } : null,
      openWebTab: mocks.openWebTab,
    }),
  },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));

import { openAgentLink } from "./agentLinks";

/** The two attributes the click handler reads; the DOM is not involved. */
function anchor(href: string, file?: string): HTMLAnchorElement {
  return {
    getAttribute: (name: string) => (name === "href" ? href : null),
    dataset: file ? { bnoteFile: file } : {},
  } as unknown as HTMLAnchorElement;
}

beforeEach(() => {
  mocks.mode = "code";
  mocks.root = "/Users/me/repo";
  mocks.openWebTab.mockReset();
  mocks.openUrl.mockReset();
  mocks.openUrl.mockResolvedValue(undefined);
});

describe("agent reply links", () => {
  it("code mode opens an http link in the web pane", () => {
    expect(openAgentLink(anchor("https://example.com/a"))).toBe(true);
    expect(mocks.openWebTab).toHaveBeenCalledWith("https://example.com/a");
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });

  it("code mode resolves a local HTML path against the open project", () => {
    expect(openAgentLink(anchor("#", "reports/a.html"))).toBe(true);
    expect(mocks.openWebTab).toHaveBeenCalledWith("file:///Users/me/repo/reports/a.html");
  });

  it("a relative path without an open project is not opened anywhere", () => {
    mocks.root = null;
    expect(openAgentLink(anchor("#", "reports/a.html"))).toBe(false);
    expect(mocks.openWebTab).not.toHaveBeenCalled();
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });

  it("outside code mode the system browser takes the link", () => {
    mocks.mode = "notes";
    expect(openAgentLink(anchor("https://example.com/a"))).toBe(true);
    expect(mocks.openUrl).toHaveBeenCalledWith("https://example.com/a");
    expect(mocks.openWebTab).not.toHaveBeenCalled();
  });

  it("outside code mode a local path still opens, resolved by the last project", () => {
    mocks.mode = "study";
    expect(openAgentLink(anchor("#", "reports/a.html"))).toBe(true);
    expect(mocks.openUrl).toHaveBeenCalledWith("file:///Users/me/repo/reports/a.html");
  });

  it("leaves anchors that are not documents alone", () => {
    expect(openAgentLink(anchor("#section"))).toBe(false);
    expect(mocks.openWebTab).not.toHaveBeenCalled();
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });
});
