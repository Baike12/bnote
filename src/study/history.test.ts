import { describe, expect, it } from "vitest";
import {
  emptyStudyHistory,
  filterMaterials,
  materialKey,
  materialKeyOf,
  normalizeStudyHistory,
  pdfHistoryForVault,
  pushPdfEntry,
  pushUrlEntry,
  pushWereadBook,
  recentMaterials,
  removeUrlEntry,
  renameUrlEntry,
  STUDY_HISTORY_LIMIT,
  urlTitle,
} from "./history";

const pdf = (path: string, title = path) => ({ path, relPath: title, title });

describe("study history: PDFs and web pages are kept apart", () => {
  it("the two kinds of records never mix", () => {
    let h = emptyStudyHistory();
    h = pushPdfEntry(h, pdf("/v/pdfs/a.pdf", "A"));
    h = pushUrlEntry(h, { url: "https://example.com", title: "Example" });
    expect(h.pdfs.map((e) => e.path)).toEqual(["/v/pdfs/a.pdf"]);
    expect(h.urls.map((e) => e.url)).toEqual(["https://example.com"]);
  });

  it("opening the same item again keeps a single entry and moves it to the front", () => {
    let h = emptyStudyHistory();
    h = pushPdfEntry(h, { ...pdf("/v/pdfs/a.pdf", "A"), at: 1 });
    h = pushPdfEntry(h, { ...pdf("/v/pdfs/b.pdf", "B"), at: 2 });
    h = pushPdfEntry(h, { ...pdf("/v/pdfs/a.pdf", "A"), at: 3 });
    expect(h.pdfs.map((e) => e.title)).toEqual(["A", "B"]);
    expect(h.pdfs[0].at).toBe(3);
  });

  it("web pages are deduplicated by URL", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev", title: "A" });
    h = pushUrlEntry(h, { url: "https://b.dev", title: "B" });
    h = pushUrlEntry(h, { url: "https://a.dev", title: "A 新标题" });
    expect(h.urls).toHaveLength(2);
    expect(h.urls[0].title).toBe("A 新标题");
  });

  it("entries beyond the limit are dropped", () => {
    let h = emptyStudyHistory();
    for (let i = 0; i < STUDY_HISTORY_LIMIT + 5; i++) {
      h = pushPdfEntry(h, pdf(`/v/pdfs/${i}.pdf`));
    }
    expect(h.pdfs).toHaveLength(STUDY_HISTORY_LIMIT);
    expect(h.pdfs[0].path).toBe(`/v/pdfs/${STUDY_HISTORY_LIMIT + 4}.pdf`);
  });
});

describe("study history: renaming an opened web page", () => {
  it("a name wins over the derived title everywhere the entry is shown", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev/x", title: "a.dev" });
    h = renameUrlEntry(h, "https://a.dev/x", "  Agent memory  ");
    expect(h.urls[0].title).toBe("a.dev");
    expect(h.urls[0].name).toBe("Agent memory");
    expect(urlTitle(h.urls[0])).toBe("Agent memory");
  });

  it("reopening a page keeps the name: the derived title written on open must not erase it", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev", title: "a.dev", at: 1 });
    h = renameUrlEntry(h, "https://a.dev", "我的页面");
    h = pushUrlEntry(h, { url: "https://a.dev", title: "a.dev", at: 2 });
    expect(h.urls[0].name).toBe("我的页面");
    expect(h.urls[0].at).toBe(2);
  });

  it("renaming keeps the entry's place and timestamp (it is not an open)", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev", title: "A", at: 1 });
    h = pushUrlEntry(h, { url: "https://b.dev", title: "B", at: 2 });
    h = renameUrlEntry(h, "https://a.dev", "A2");
    expect(h.urls.map((e) => e.url)).toEqual(["https://b.dev", "https://a.dev"]);
    expect(h.urls[1]).toEqual({ url: "https://a.dev", title: "A", name: "A2", at: 1 });
  });

  it("an empty name clears the field, falling back to the derived title", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev", title: "A", at: 1 });
    h = renameUrlEntry(h, "https://a.dev", "名字");
    h = renameUrlEntry(h, "https://a.dev", "   ");
    expect(h.urls[0]).toEqual({ url: "https://a.dev", title: "A", at: 1 });
    expect(urlTitle(h.urls[0])).toBe("A");
  });

  it("renaming an unknown URL changes nothing (no ghost entry appears)", () => {
    const h = pushUrlEntry(emptyStudyHistory(), { url: "https://a.dev", title: "A" });
    expect(renameUrlEntry(h, "https://nope.dev", "x")).toBe(h);
  });

  it("deleting a page drops only its own row, keeping the other kinds untouched", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://a.dev", title: "A", at: 1 });
    h = pushUrlEntry(h, { url: "https://b.dev", title: "B", at: 2 });
    h = pushPdfEntry(h, pdf("/v/pdfs/a.pdf", "A"));
    const next = removeUrlEntry(h, "https://a.dev");
    expect(next.urls.map((e) => e.url)).toEqual(["https://b.dev"]);
    expect(next.pdfs).toBe(h.pdfs);
    // An unknown URL is not a change: the store must not re-render for it.
    expect(removeUrlEntry(next, "https://nope.dev")).toBe(next);
  });

  it("the name survives a config round trip and bad names are dropped", () => {
    const h = normalizeStudyHistory({
      urls: [
        { url: "https://a.dev", title: "A", name: "名字", at: 1 },
        { url: "https://b.dev", title: "B", name: "   ", at: 2 },
        { url: "https://c.dev", title: "C", name: 42, at: 3 },
      ],
    });
    expect(h.urls[0].name).toBe("名字");
    expect(h.urls[1].name).toBeUndefined();
    expect(h.urls[2].name).toBeUndefined();
  });
});

describe("study history: WeRead has its own list", () => {
  const reader = (hash: string) => `https://weread.qq.com/web/reader/${hash}`;

  it("books never mix with web pages or PDFs", () => {
    let h = emptyStudyHistory();
    h = pushUrlEntry(h, { url: "https://example.com", title: "Example" });
    h = pushWereadBook(h, { url: reader("abc"), title: "三体" });
    expect(h.urls).toHaveLength(1);
    expect(h.weread.map((e) => e.title)).toEqual(["三体"]);
  });

  it("the same book is deduplicated and moved to the top, and the later title overrides the earlier one", () => {
    // The first report has no extracted title yet (fallback title); the correct one is reported once extraction finishes.
    let h = emptyStudyHistory();
    h = pushWereadBook(h, { url: reader("abc"), title: "微信读书 abc", at: 1 });
    h = pushWereadBook(h, { url: reader("def"), title: "算法导论", at: 2 });
    h = pushWereadBook(h, { url: reader("abc"), title: "三体", at: 3 });
    expect(h.weread.map((e) => e.title)).toEqual(["三体", "算法导论"]);
    expect(h.weread[0].at).toBe(3);
  });

  it("entries beyond the limit are dropped", () => {
    let h = emptyStudyHistory();
    for (let i = 0; i < STUDY_HISTORY_LIMIT + 3; i++) {
      h = pushWereadBook(h, { url: reader(String(i)), title: `书${i}` });
    }
    expect(h.weread).toHaveLength(STUDY_HISTORY_LIMIT);
    expect(h.weread[0].url).toBe(reader(String(STUDY_HISTORY_LIMIT + 2)));
  });

  it("an old config without a weread field still normalizes (compatible upgrade)", () => {
    const h = normalizeStudyHistory({
      pdfs: [],
      urls: [{ url: "https://a.dev", title: "A" }],
    });
    expect(h.weread).toEqual([]);
  });

  it("bad entries in weread are dropped one by one", () => {
    const h = normalizeStudyHistory({
      weread: [
        { url: reader("abc"), title: "三体", at: 1 },
        { url: "", title: "no url" },
        { url: reader("def") },
        "junk",
      ],
    });
    expect(h.weread.map((e) => e.title)).toEqual(["三体"]);
  });
});

describe("study history: code projects are no longer part of it", () => {
  it("a legacy codes array is dropped during normalization (code mode owns its own list)", () => {
    const h = normalizeStudyHistory({
      pdfs: [],
      urls: [],
      codes: [{ path: "/a", title: "A", at: 1 }],
    });
    expect(h).toEqual({ pdfs: [], urls: [], weread: [] });
  });

  it("a record produced without codes never regains the field", () => {
    const h = emptyStudyHistory();
    expect(Object.keys(h).sort()).toEqual(["pdfs", "urls", "weread"]);
  });
});

describe("normalizeStudyHistory", () => {
  it("a bad config does not throw, illegal entries are dropped one by one", () => {
    const h = normalizeStudyHistory({
      pdfs: [
        { path: "/v/pdfs/a.pdf", relPath: "pdfs/a.pdf", title: "A", at: 1 },
        { path: "", title: "empty path" },
        { path: "/v/pdfs/b.pdf" },
        "junk",
      ],
      urls: [{ url: "https://a.dev", title: "A" }, { title: "no url" }],
    });
    expect(h.pdfs.map((e) => e.title)).toEqual(["A"]);
    expect(h.urls.map((e) => e.title)).toEqual(["A"]);
  });

  it("a non-object returns an empty history", () => {
    expect(normalizeStudyHistory(null)).toEqual(emptyStudyHistory());
    expect(normalizeStudyHistory("nope")).toEqual(emptyStudyHistory());
  });
});

describe("pdfHistoryForVault", () => {
  it("only lists the PDFs of the current vault (records from another vault cannot be opened)", () => {
    let h = emptyStudyHistory();
    h = pushPdfEntry(h, pdf("/v1/pdfs/a.pdf"));
    h = pushPdfEntry(h, pdf("/v2/pdfs/b.pdf"));
    h = pushPdfEntry(h, pdf("/v1x/pdfs/c.pdf"));
    expect(pdfHistoryForVault(h, "/v1", null).map((e) => e.path)).toEqual(["/v1/pdfs/a.pdf"]);
  });

  it("returns the entries unchanged when there is no vault", () => {
    let h = emptyStudyHistory();
    h = pushPdfEntry(h, pdf("/v1/pdfs/a.pdf"));
    expect(pdfHistoryForVault(h, null, null)).toEqual(h.pdfs);
  });

  it("a bad record mixed in at runtime does not throw (only that row is dropped)", () => {
    const bad = {
      pdfs: [{ title: "坏", relPath: "x", at: 1 }],
      urls: [],
    } as unknown as Parameters<typeof pdfHistoryForVault>[0];
    expect(pdfHistoryForVault(bad, "/v1", null)).toEqual([]);
  });
});

describe("recentMaterials: the switcher's one list, ordered by the last open", () => {
  const history = {
    pdfs: [{ path: "/v/pdfs/a.pdf", relPath: "pdfs/a.pdf", title: "A", at: 10 }],
    urls: [{ url: "https://b.dev", title: "B", at: 30 }],
    weread: [{ url: "https://weread.qq.com/web/reader/c", title: "C", at: 20 }],
  };

  it("mixes the three kinds, newest first", () => {
    const rows = recentMaterials(history, "/v", null);
    expect(rows.map((m) => m.title)).toEqual(["B", "C", "A"]);
    expect(rows.map((m) => m.kind)).toEqual(["url", "weread", "pdf"]);
  });

  it("drops the PDFs of another vault, keeping the vault-independent rows", () => {
    expect(recentMaterials(history, "/other", null).map((m) => m.title)).toEqual(["B", "C"]);
    expect(recentMaterials(history, null, null).map((m) => m.title)).toEqual(["B", "C", "A"]);
  });

  it("a URL an old config left in both lists appears once, with its newest record", () => {
    const legacy = {
      ...history,
      urls: [{ url: "https://weread.qq.com/web/reader/c", title: "C(旧)", at: 5 }],
    };
    const rows = recentMaterials(legacy, "/v", null);
    const book = rows.filter(
      (m) => m.kind !== "pdf" && m.url === "https://weread.qq.com/web/reader/c",
    );
    expect(book).toHaveLength(1);
    expect(book[0]?.kind).toBe("weread");
  });

  it("equal timestamps keep pdf → url → weread order instead of shuffling between renders", () => {
    const tied = {
      pdfs: [{ path: "/v/a.pdf", relPath: "a.pdf", title: "A", at: 1 }],
      urls: [{ url: "https://b.dev", title: "B", at: 1 }],
      weread: [{ url: "https://weread.qq.com/web/reader/c", title: "C", at: 1 }],
    };
    expect(recentMaterials(tied, "/v", null).map((m) => m.kind)).toEqual(["pdf", "url", "weread"]);
  });

  it("material keys keep a path and a URL apart, and name the same row on every open", () => {
    expect(materialKeyOf("pdf", "/v/a.pdf")).toBe("pdf:/v/a.pdf");
    expect(materialKeyOf("url", "/v/a.pdf")).toBe("url:/v/a.pdf");
    expect(
      materialKey({ kind: "pdf", path: "/v/a.pdf", relPath: "a.pdf", title: "A", at: 0 }),
    ).toBe("pdf:/v/a.pdf");
    expect(materialKey({ kind: "weread", url: "https://w.dev", title: "W", at: 0 })).toBe(
      "url:https://w.dev",
    );
  });
});

describe("filterMaterials: the switcher's search", () => {
  const rows = [
    { kind: "url" as const, url: "https://b.dev/agents", title: "Agent 记忆", at: 30 },
    {
      kind: "pdf" as const,
      path: "/v/pdfs/rag.pdf",
      relPath: "pdfs/rag.pdf",
      title: "RAG 综述",
      at: 20,
    },
    {
      kind: "weread" as const,
      url: "https://weread.qq.com/web/reader/c",
      title: "Rust 程序设计",
      at: 10,
    },
  ];

  it("narrows without re-ranking: the MRU order survives the filter", () => {
    expect(filterMaterials(rows, "e").map((m) => m.title)).toEqual(["Agent 记忆", "Rust 程序设计"]);
  });

  it("searches the title, the location and the kind's id", () => {
    expect(filterMaterials(rows, "rag.pdf").map((m) => m.title)).toEqual(["RAG 综述"]);
    expect(filterMaterials(rows, "b.dev").map((m) => m.title)).toEqual(["Agent 记忆"]);
    expect(filterMaterials(rows, "weread").map((m) => m.title)).toEqual(["Rust 程序设计"]);
  });

  it("every term must match, and case does not matter", () => {
    expect(filterMaterials(rows, "AGENT 记忆").map((m) => m.title)).toEqual(["Agent 记忆"]);
    expect(filterMaterials(rows, "agent rust")).toEqual([]);
  });

  it("an empty or blank query returns the list unchanged (a copy, not the same array)", () => {
    expect(filterMaterials(rows, "   ").map((m) => m.title)).toEqual(rows.map((m) => m.title));
    const copy = filterMaterials(rows, "");
    expect(copy).not.toBe(rows);
  });
});
