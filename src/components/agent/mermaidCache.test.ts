import { beforeEach, describe, expect, it } from "vitest";
import {
  clearMermaidCache,
  hoistSvgTitle,
  mermaidCacheKey,
  nextMermaidId,
  readMermaidSvg,
  storeMermaidSvg,
} from "./mermaidCache";

describe("the mermaid accessibility title", () => {
  it("moves the root <title> into aria-label so no native tooltip appears", () => {
    const svg =
      `<svg id="d" role="graphics-document document" aria-labelledby="chart-title-d">` +
      `<title id="chart-title-d">一次请求 &amp; 回环</title>` +
      `<g><title>节点说明</title></g></svg>`;
    expect(hoistSvgTitle(svg)).toBe(
      `<svg id="d" role="graphics-document document" aria-label="一次请求 &amp; 回环">` +
        `<g><title>节点说明</title></g></svg>`,
    );
  });

  it("escapes quotes in the label and leaves untitled diagrams untouched", () => {
    const svg =
      `<svg id="d" aria-labelledby="chart-title-d">` +
      `<title id="chart-title-d">"引号"</title></svg>`;
    expect(hoistSvgTitle(svg)).toBe(`<svg id="d" aria-label="&quot;引号&quot;"></svg>`);
    expect(hoistSvgTitle(`<svg id="d"></svg>`)).toBe(`<svg id="d"></svg>`);
  });
});

describe("the mermaid render cache", () => {
  beforeEach(() => clearMermaidCache());

  it("keeps a rendered diagram across mounts, keyed by every render input", () => {
    const key = mermaidCacheKey("graph TD; A-->B", "dark", 15);
    const id = nextMermaidId();
    storeMermaidSvg(key, `<svg id="${id}"><use href="#${id}-marker"/></svg>`, id);

    const mountId = nextMermaidId();
    expect(readMermaidSvg(key, mountId)).toBe(
      `<svg id="${mountId}"><use href="#${mountId}-marker"/></svg>`,
    );
    expect(readMermaidSvg(mermaidCacheKey("graph TD; A-->B", "light", 15), id)).toBeNull();
    expect(readMermaidSvg(mermaidCacheKey("graph TD; A-->B", "dark", 16), id)).toBeNull();
    expect(readMermaidSvg(mermaidCacheKey("graph TD; A-->C", "dark", 15), id)).toBeNull();
  });

  it("gives every mount its own DOM id", () => {
    const key = mermaidCacheKey("graph TD; A-->B", "dark", 15);
    const renderedId = nextMermaidId();
    storeMermaidSvg(key, `<svg id="${renderedId}"/>`, renderedId);

    const firstId = nextMermaidId();
    const secondId = nextMermaidId();
    const first = readMermaidSvg(key, firstId);
    const second = readMermaidSvg(key, secondId);

    expect(first).toBe(`<svg id="${firstId}"/>`);
    expect(second).toBe(`<svg id="${secondId}"/>`);
    expect(first).not.toBe(second);
  });

  it("evicts the least recently used diagram at the bound", () => {
    for (let i = 0; i < 60; i += 1) storeMermaidSvg(`key-${i}`, `<svg>${i}</svg>`, "unused-id");
    // Touch key-0 so the next insert must evict key-1 instead.
    expect(readMermaidSvg("key-0", "id-0")).toBe("<svg>0</svg>");

    storeMermaidSvg("key-60", "<svg>60</svg>", "unused-id");

    expect(readMermaidSvg("key-0", "id-0")).toBe("<svg>0</svg>");
    expect(readMermaidSvg("key-1", "id-1")).toBeNull();
    expect(readMermaidSvg("key-60", "id-60")).toBe("<svg>60</svg>");
  });
});
