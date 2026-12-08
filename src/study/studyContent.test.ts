import { describe, expect, it } from "vitest";
import type { StudyContent } from "@/lib/tauri";
import {
  currentMaterialKey,
  normalizePersistedStudyContent,
  normalizePersistedWereadBook,
  resolveRestoredStudyContent,
} from "./studyContent";

const VAULT = "/Users/me/vault";
const PDF: StudyContent = {
  kind: "pdf",
  path: `${VAULT}/.bnote/materials/pdfs/paper/paper.pdf`,
  title: "论文",
};
const URL_CONTENT: StudyContent = {
  kind: "url",
  url: "https://example.dev/a",
  title: "example.dev",
};
const SHELF: StudyContent = { kind: "url", url: "https://weread.qq.com/", title: "微信读书" };
const BOOK = { url: "https://weread.qq.com/web/reader/abc123", title: "一本书" };

describe("normalizePersistedStudyContent", () => {
  it("keeps a complete PDF or page reference and trims the title", () => {
    expect(normalizePersistedStudyContent({ ...PDF, title: " 论文 " })).toEqual(PDF);
    expect(normalizePersistedStudyContent(URL_CONTENT)).toEqual(URL_CONTENT);
    // A local HTML page is a file:// URL; the reader opens it in place.
    const local = { kind: "url", url: "file:///Users/me/page.html", title: "page.html" };
    expect(normalizePersistedStudyContent(local)).toEqual(local);
  });

  it("drops an incomplete or unknown material", () => {
    expect(normalizePersistedStudyContent(null)).toBeNull();
    expect(normalizePersistedStudyContent([])).toBeNull();
    expect(normalizePersistedStudyContent({})).toBeNull();
    expect(normalizePersistedStudyContent({ kind: "video", path: "/x" })).toBeNull();
    expect(normalizePersistedStudyContent({ kind: "pdf", path: "", title: "x" })).toBeNull();
    expect(normalizePersistedStudyContent({ kind: "pdf", path: "/x.pdf", title: "  " })).toBeNull();
    expect(normalizePersistedStudyContent({ kind: "url", url: "https://x.dev" })).toBeNull();
  });

  it("accepts only the protocols the page box itself can produce", () => {
    // A hand-edited scheme would be loaded into the native child webview.
    expect(
      normalizePersistedStudyContent({ kind: "url", url: "javascript:alert(1)", title: "x" }),
    ).toBeNull();
    expect(
      normalizePersistedStudyContent({ kind: "url", url: "data:text/html,x", title: "x" }),
    ).toBeNull();
    expect(
      normalizePersistedStudyContent({ kind: "url", url: "not a url", title: "x" }),
    ).toBeNull();
    expect(
      normalizePersistedStudyContent({ kind: "url", url: "http://x.dev", title: "x" }),
    ).toEqual({ kind: "url", url: "http://x.dev", title: "x" });
  });
});

describe("normalizePersistedWereadBook", () => {
  it("accepts a reader route with a title", () => {
    expect(normalizePersistedWereadBook(BOOK)).toEqual(BOOK);
    expect(normalizePersistedWereadBook({ ...BOOK, title: " 一本书 " })).toEqual(BOOK);
  });

  it("rejects a shelf page, another host, or an empty title", () => {
    expect(normalizePersistedWereadBook(SHELF)).toBeNull();
    expect(
      normalizePersistedWereadBook({ url: "https://example.dev/web/reader/x", title: "x" }),
    ).toBeNull();
    expect(normalizePersistedWereadBook({ ...BOOK, title: "  " })).toBeNull();
    expect(normalizePersistedWereadBook(null)).toBeNull();
  });
});

describe("resolveRestoredStudyContent", () => {
  it("restores a PDF that belongs to the open vault", () => {
    expect(resolveRestoredStudyContent(PDF, null, VAULT, null)).toEqual(PDF);
    // A trailing slash on the vault root must not break the containment test.
    expect(resolveRestoredStudyContent(PDF, null, `${VAULT}/`, null)).toEqual(PDF);
  });

  it("skips a PDF from another vault (the reader is vault confined)", () => {
    expect(resolveRestoredStudyContent(PDF, null, "/Users/me/other", null)).toBeNull();
    expect(resolveRestoredStudyContent(PDF, null, null, null)).toBeNull();
  });

  it("restores a page as it is; the book only applies to WeRead", () => {
    expect(resolveRestoredStudyContent(URL_CONTENT, BOOK, null, null)).toEqual(URL_CONTENT);
    expect(resolveRestoredStudyContent(URL_CONTENT, null, VAULT, null)).toEqual(URL_CONTENT);
  });

  it("reopens the WeRead book rather than the shelf it was opened from", () => {
    expect(resolveRestoredStudyContent(SHELF, BOOK, VAULT, null)).toEqual({
      kind: "url",
      url: BOOK.url,
      title: BOOK.title,
    });
  });

  it("falls back to the shelf when the saved book is missing or invalid", () => {
    expect(resolveRestoredStudyContent(SHELF, null, VAULT, null)).toEqual(SHELF);
    expect(resolveRestoredStudyContent(SHELF, { url: SHELF.url, title: "x" }, VAULT, null)).toEqual(
      SHELF,
    );
  });

  it("returns null for a corrupt material", () => {
    expect(resolveRestoredStudyContent({ kind: "pdf" }, BOOK, VAULT, null)).toBeNull();
  });
});

describe("currentMaterialKey", () => {
  it("names a PDF by its path, in the list's key shape", () => {
    expect(currentMaterialKey(PDF, null)).toBe(`pdf:${PDF.path}`);
  });

  it("names a page by its URL", () => {
    expect(currentMaterialKey(URL_CONTENT, null)).toBe(`url:${URL_CONTENT.url}`);
  });

  it("uses the book's reader route while the column shows the shelf", () => {
    // The middle column holds the shelf URL; the book on screen is the route
    // the page reported, and the weread history keys the book, not the shelf.
    expect(currentMaterialKey(SHELF, BOOK)).toBe(`url:${BOOK.url}`);
    // The shelf itself is not a list entry: without a route it is just a URL.
    expect(currentMaterialKey(SHELF, null)).toBe(`url:${SHELF.url}`);
  });

  it("has no identity without content (the empty state)", () => {
    expect(currentMaterialKey(null, null)).toBeNull();
  });
});
