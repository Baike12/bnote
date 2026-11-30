import { describe, expect, it } from "vitest";
import type { StudyContent } from "@/lib/tauri";
import { agentBindingFor, normalizeStudyContent } from "./agentBinding";

/**
 * The binding is what keeps a background panel on its own scope: the key is
 * the panel's identity, and the stored scope data is what the panel reads
 * after the app store moved to another project / material / mode.
 */
const base = {
  mode: "study" as const,
  codeProject: { path: "/repo/a", title: "a" },
  creativeMode: false,
  materialContent: { kind: "pdf", path: "/vault/a.pdf", title: "A" } as StudyContent,
  investScope: "stock:600000",
  investTitle: "浦发银行",
};

describe("agentBindingFor", () => {
  it("a code project is its own panel, keyed by the project root", () => {
    const first = agentBindingFor({ ...base, mode: "code" });
    const second = agentBindingFor({
      ...base,
      mode: "code",
      codeProject: { path: "/repo/b", title: "b" },
    });
    expect(first?.kind).toBe("code");
    expect(first?.key).toBe("code|/repo/a");
    expect(second?.key).toBe("code|/repo/b");
    expect(first?.codeProject?.path).toBe("/repo/a");
  });

  it("a study material and creative mode are different scopes", () => {
    const study = agentBindingFor(base);
    const creative = agentBindingFor({ ...base, creativeMode: true });
    expect(study?.key).toBe("study|pdf:/vault/a.pdf");
    expect(study?.materialContent).toEqual({ kind: "pdf", path: "/vault/a.pdf", title: "A" });
    expect(creative?.key).toBe("creative");
    expect(creative?.creative).toBe(true);
    expect(creative?.materialContent).toBeNull();
  });

  it("an invest instrument is its own scope and carries the title", () => {
    const binding = agentBindingFor({ ...base, mode: "invest" });
    expect(binding?.key).toBe("invest|stock:600000");
    expect(binding?.investScope).toBe("stock:600000");
    expect(binding?.investTitle).toBe("浦发银行");
  });

  it("a shape without an assistant column has no binding", () => {
    expect(agentBindingFor({ ...base, mode: "notes" })).toBeNull();
    expect(agentBindingFor({ ...base, mode: "projects" })).toBeNull();
  });
});

describe("normalizeStudyContent", () => {
  it("a WeRead shelf follows the book the reader is actually in", () => {
    const shelf: StudyContent = {
      kind: "url",
      url: "https://weread.qq.com/web/shelf",
      title: "书架",
    };
    const content = normalizeStudyContent(shelf, {
      url: "https://weread.qq.com/web/reader/1",
      title: "一本书",
    });
    expect(content).toEqual({
      kind: "url",
      url: "https://weread.qq.com/web/reader/1",
      title: "一本书",
    });
  });

  it("without a book the shelf stays its own (empty) scope", () => {
    const shelf: StudyContent = {
      kind: "url",
      url: "https://weread.qq.com/web/shelf",
      title: "书架",
    };
    expect(normalizeStudyContent(shelf, null)).toBe(shelf);
  });

  it("other content passes through untouched", () => {
    const pdf: StudyContent = { kind: "pdf", path: "/v.pdf", title: "V" };
    expect(normalizeStudyContent(pdf, null)).toBe(pdf);
    expect(normalizeStudyContent(null, null)).toBeNull();
  });
});
