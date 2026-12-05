import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => ({ writes: [] as unknown[] }));

vi.mock("@/lib/tauri", () => ({
  api: {
    saveAppConfig: async (config: unknown) => {
      saved.writes.push(config);
    },
  },
}));

import type { StudyContent } from "@/lib/tauri";
import {
  DEFAULT_SETTINGS,
  flushPersistConfig,
  getConfigSnapshot,
  setConfigSnapshot,
  toggleStudyMode,
  useAppStore,
} from "./appStore";
import type { PersistedConfig } from "./persist";

const VAULT = "/Users/me/vault";
const PDF: StudyContent = {
  kind: "pdf",
  path: `${VAULT}/.bnote/materials/pdfs/paper/paper.pdf`,
  title: "论文",
};
const PAGE: StudyContent = { kind: "url", url: "https://example.dev/a", title: "example.dev" };
const SHELF: StudyContent = { kind: "url", url: "https://weread.qq.com/", title: "微信读书" };
const BOOK = { url: "https://weread.qq.com/web/reader/abc123", title: "一本书" };

const state = () => useAppStore.getState();
/** The config a restart would read back (the last debounced write). */
const lastPersisted = (): PersistedConfig | undefined =>
  saved.writes.length > 0 ? (saved.writes[saved.writes.length - 1] as PersistedConfig) : undefined;

function simulateRestart() {
  flushPersistConfig();
  const persisted = lastPersisted();
  useAppStore.setState({ mode: "notes", studyContent: null, studyWereadBook: null });
  setConfigSnapshot(persisted ?? {});
}

beforeEach(() => {
  flushPersistConfig();
  setConfigSnapshot({});
  saved.writes.length = 0;
  useAppStore.setState({
    vaultPath: VAULT,
    mode: "notes",
    sidebarOpen: true,
    settings: { ...DEFAULT_SETTINGS },
    studyContent: null,
    studyWereadBook: null,
    studyHistory: { pdfs: [], urls: [], weread: [] },
  });
});

afterEach(() => {
  // Do not leave the last debounced save running past the test file.
  flushPersistConfig();
});

describe("the study material is written to the config", () => {
  it("setStudyContent persists the material", () => {
    state().setStudyContent(PDF);

    expect(state().studyContent).toEqual(PDF);
    expect(getConfigSnapshot().studyContent).toEqual(PDF);
    flushPersistConfig();
    expect(lastPersisted()?.studyContent).toEqual(PDF);
  });

  it("closing the content persists null, so the next session opens empty", () => {
    state().setStudyContent(PDF);
    state().setStudyContent(null);

    expect(getConfigSnapshot().studyContent).toBeNull();
  });

  it("renaming the open page follows into the persisted copy", () => {
    state().recordStudyUrl({ url: PAGE.url, title: PAGE.title });
    state().setStudyContent(PAGE);

    state().renameStudyUrl(PAGE.url, "我的资料");

    expect(getConfigSnapshot().studyContent).toEqual({
      kind: "url",
      url: PAGE.url,
      title: "我的资料",
    });
  });

  it("deleting the open page clears the persisted copy", () => {
    state().recordStudyUrl({ url: PAGE.url, title: PAGE.title });
    state().setStudyContent(PAGE);

    state().deleteStudyUrl(PAGE.url);

    expect(getConfigSnapshot().studyContent).toBeNull();
  });

  it("a new material drops the previous WeRead book in the same save", () => {
    state().setStudyWereadBook(BOOK);
    state().setStudyContent(SHELF);

    expect(getConfigSnapshot().studyContent).toEqual(SHELF);
    expect(getConfigSnapshot().studyWereadBook).toBeNull();
  });

  it("setStudyWereadBook persists the book route", () => {
    state().setStudyWereadBook(BOOK);

    expect(getConfigSnapshot().studyWereadBook).toEqual(BOOK);
  });

  it("the pane's content-change reset does not erase the saved book", () => {
    // StudyLayout is mounted at startup (parked) with no content, and that
    // effect clears the live book; the saved one must survive for the restore.
    state().setStudyWereadBook(BOOK);

    state().setStudyWereadBook(null);

    expect(state().studyWereadBook).toBeNull();
    expect(getConfigSnapshot().studyWereadBook).toEqual(BOOK);
  });
});

describe("entering study mode restores the material", () => {
  it("reopens the PDF through a restart", () => {
    state().setStudyContent(PDF);
    simulateRestart();

    toggleStudyMode();

    expect(state().mode).toBe("study");
    expect(state().studyContent).toEqual(PDF);
  });

  it("does not overwrite the material already in the middle column", () => {
    state().setStudyContent(PAGE);
    setConfigSnapshot({ studyContent: PDF });

    toggleStudyMode();

    expect(state().studyContent).toEqual(PAGE);
  });

  it("a material the user closed does not come back", () => {
    state().setStudyContent(PDF);
    state().setStudyContent(null);

    toggleStudyMode();

    expect(state().studyContent).toBeNull();
  });

  it("skips a PDF from another vault (the reader cannot read it)", () => {
    setConfigSnapshot({
      studyContent: { kind: "pdf", path: "/Users/me/other/paper.pdf", title: "论文" },
    });

    toggleStudyMode();

    expect(state().mode).toBe("study");
    expect(state().studyContent).toBeNull();
  });

  it("reopens the WeRead book, not the shelf it was opened from", () => {
    setConfigSnapshot({ studyContent: SHELF, studyWereadBook: BOOK });

    toggleStudyMode();

    expect(state().studyContent).toEqual({
      kind: "url",
      url: BOOK.url,
      title: BOOK.title,
    });
    // The live book is re-announced by the page's route event on load.
    expect(state().studyWereadBook).toBeNull();
  });

  it("ignores a corrupt persisted value", () => {
    setConfigSnapshot({
      studyContent: { kind: "url", url: "javascript:alert(1)", title: "x" },
    });

    toggleStudyMode();

    expect(state().studyContent).toBeNull();
  });
});
