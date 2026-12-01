import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindingLabel,
  pageOwnsPaging,
  previewBounds,
  previewInitScript,
  readPageKeyBindings,
  urlMaterialDir,
} from "./previewScript";
import { emptyStudyHistory } from "./history";

/** The web preview's pure pieces: key labels, the page-ownership gate, the injected script and the placeholder rectangle. */

vi.mock("@/study/pageTurn", () => ({
  // The content column owns the keys until the assistant takes the middle.
  pageTurnTarget: vi.fn(() => "content"),
}));

vi.mock("@/study/materials", () => ({
  ensureMaterial: vi.fn(),
}));

vi.mock("@/commands/keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/keys")>();
  return {
    ...actual,
    bindingsForCommand: vi.fn((id: string) => (id === "view.page-next" ? ["j"] : ["k"])),
    formatBinding: vi.fn((b: string) => b.toUpperCase()),
  };
});

describe("the web preview's page keys", () => {
  it("the page owns paging only while the content column holds the middle", async () => {
    const { pageTurnTarget } = await import("@/study/pageTurn");
    vi.mocked(pageTurnTarget).mockReturnValue("content");
    expect(pageOwnsPaging()).toBe(true);
    vi.mocked(pageTurnTarget).mockReturnValue("agent");
    expect(pageOwnsPaging()).toBe(false);
  });

  it("readPageKeyBindings is empty once the page forwards its keys", async () => {
    const { pageTurnTarget } = await import("@/study/pageTurn");
    vi.mocked(pageTurnTarget).mockReturnValue("agent");
    expect(readPageKeyBindings()).toEqual({ prev: [], next: [] });
  });

  it("the tooltip label follows the current binding, and says unbound when there is none", async () => {
    expect(bindingLabel("view.page-next")).toBe("J");
    const keys = await import("@/commands/keys");
    vi.mocked(keys.bindingsForCommand).mockReturnValueOnce([]);
    expect(bindingLabel("view.page-next")).toBe("未绑定");
  });
});

describe("the injected init script", () => {
  it("carries the normalized step, the translation flag and the paging keys", async () => {
    const { pageTurnTarget } = await import("@/study/pageTurn");
    vi.mocked(pageTurnTarget).mockReturnValue("content");
    const script = previewInitScript(0.5, true);
    expect(script).toContain("setStep(0.5)");
    expect(script).toContain("setTranslate(true)");
    expect(script).toContain('setKeys(["k"], ["j"])');
    const { pageForwardKeys } = await import("@/commands/keys");
    expect(script).toContain(`setHostKeys(${JSON.stringify(pageForwardKeys(false))})`);
  });

  it("forwards the keys to the page once the assistant owns the middle", async () => {
    const { pageTurnTarget } = await import("@/study/pageTurn");
    vi.mocked(pageTurnTarget).mockReturnValue("agent");
    expect(previewInitScript(1, false)).toContain("setHostKeys(");
    expect(previewInitScript(1, false)).not.toContain("setHostKeys([])");
  });
});

describe("the placeholder rectangle", () => {
  it("converts the DOM rect into rounded logical pixels", () => {
    const rect = { left: 10.4, top: 20.6, width: 300.2, height: 200.5 };
    const el = { getBoundingClientRect: () => rect } as unknown as HTMLElement;
    expect(previewBounds(el)).toEqual({ x: 10, y: 21, width: 300, height: 201 });
  });
});

describe("the material directory of a web page", () => {
  const url = "https://weread.qq.com/web/reader/abc";
  const material = {
    kind: "wxreads" as const,
    dir: "san_ti",
    relDir: "materials/wxreads/san_ti",
    title: "三体",
  };

  beforeEach(async () => {
    const { useAppStore } = await import("@/state/appStore");
    useAppStore.setState({ studyWereadBook: null, studyHistory: emptyStudyHistory() });
    const { ensureMaterial } = await import("@/study/materials");
    vi.mocked(ensureMaterial).mockReset();
  });

  it("the book being read names the material, ahead of the history entry", async () => {
    const { useAppStore } = await import("@/state/appStore");
    const { ensureMaterial } = await import("@/study/materials");
    useAppStore.setState({
      studyWereadBook: { url, title: "三体" },
      studyHistory: { ...emptyStudyHistory(), weread: [{ url, title: "旧标题", at: 1 }] },
    });
    vi.mocked(ensureMaterial).mockResolvedValue(material);

    await expect(urlMaterialDir("/vault", url)).resolves.toBe("materials/wxreads/san_ti");
    expect(ensureMaterial).toHaveBeenCalledWith("/vault", { kind: "url", url, title: "三体" });
  });

  it("without the open book the history title is used, and with neither the title is empty", async () => {
    const { useAppStore } = await import("@/state/appStore");
    const { ensureMaterial } = await import("@/study/materials");
    vi.mocked(ensureMaterial).mockResolvedValue(material);

    useAppStore.setState({
      studyHistory: { ...emptyStudyHistory(), weread: [{ url, title: "看的书", at: 1 }] },
    });
    await urlMaterialDir("/vault", url);
    expect(ensureMaterial).toHaveBeenLastCalledWith("/vault", {
      kind: "url",
      url,
      title: "看的书",
    });

    useAppStore.setState({ studyHistory: emptyStudyHistory() });
    await urlMaterialDir("/vault", url);
    expect(ensureMaterial).toHaveBeenLastCalledWith("/vault", { kind: "url", url, title: "" });
  });

  it("when the material cannot be created there is no directory to persist into", async () => {
    const { ensureMaterial } = await import("@/study/materials");
    vi.mocked(ensureMaterial).mockResolvedValue(null);
    await expect(urlMaterialDir("/vault", "https://example.com/a")).resolves.toBeNull();
  });
});
