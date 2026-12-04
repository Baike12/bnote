import { beforeEach, describe, expect, it } from "vitest";
import {
  clearMermaidCache,
  mermaidCacheKey,
  nextMermaidId,
  readMermaidSvg,
  storeMermaidSvg,
} from "./mermaidCache";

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
