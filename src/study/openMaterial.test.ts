import { beforeEach, describe, expect, it, vi } from "vitest";

// The store persists through the IPC boundary; the test only needs the call to
// resolve, the state is the observable behavior.
vi.mock("@/lib/tauri", () => ({ api: { saveAppConfig: async () => {} } }));

import { setConfigSnapshot, useAppStore } from "@/state/appStore";
import { emptyStudyHistory } from "./history";
import { openStudyMaterial } from "./openMaterial";

const PDF = {
  kind: "pdf",
  path: "/v/pdfs/a.pdf",
  relPath: "pdfs/a.pdf",
  title: "A",
  at: 1,
} as const;

beforeEach(() => {
  setConfigSnapshot({});
  useAppStore.setState({
    mode: "notes",
    studyContent: null,
    studyWereadBook: null,
    studyHistory: emptyStudyHistory(),
  });
});

describe("openStudyMaterial: the one way to switch the middle column", () => {
  it("opens the PDF, records the open at the front, and enters study mode", () => {
    useAppStore.setState({
      mode: "notes",
      studyHistory: {
        ...emptyStudyHistory(),
        pdfs: [{ path: "/v/pdfs/b.pdf", relPath: "pdfs/b.pdf", title: "B", at: 9 }],
      },
    });
    openStudyMaterial(PDF);
    const state = useAppStore.getState();
    expect(state.mode).toBe("study");
    expect(state.studyContent).toEqual({ kind: "pdf", path: PDF.path, title: PDF.title });
    expect(state.studyHistory.pdfs.map((e) => e.title)).toEqual(["A", "B"]);
  });

  it("the chosen material wins over the one the config would restore", () => {
    setConfigSnapshot({
      studyContent: { kind: "pdf", path: "/v/pdfs/old.pdf", title: "旧" },
    });
    openStudyMaterial(PDF);
    // setStudyContent runs before setMode enters study, so the restore has
    // nothing to do and cannot replace the user's pick.
    expect(useAppStore.getState().studyContent?.title).toBe("A");
  });

  it("a page opens under the user's name and is recorded under its derived title", () => {
    const entry = {
      kind: "url" as const,
      url: "https://a.dev",
      title: "a.dev",
      name: "我的页面",
      at: 1,
    };
    openStudyMaterial(entry);
    const state = useAppStore.getState();
    expect(state.studyContent).toEqual({ kind: "url", url: entry.url, title: "我的页面" });
    expect(state.studyHistory.urls[0]).toMatchObject({ url: entry.url, title: "a.dev" });
  });

  it("a book goes to the weread list, not the web list", () => {
    openStudyMaterial({
      kind: "weread",
      url: "https://weread.qq.com/web/reader/c",
      title: "C",
      at: 1,
    });
    const state = useAppStore.getState();
    expect(state.studyContent).toEqual({
      kind: "url",
      url: "https://weread.qq.com/web/reader/c",
      title: "C",
    });
    expect(state.studyHistory.weread.map((e) => e.title)).toEqual(["C"]);
    expect(state.studyHistory.urls).toEqual([]);
  });

  it("a weread URL left in the web list opens, but is not recorded there again", () => {
    openStudyMaterial({
      kind: "url",
      url: "https://weread.qq.com/web/reader/c",
      title: "C",
      at: 1,
    });
    expect(useAppStore.getState().studyHistory.urls).toEqual([]);
  });
});
