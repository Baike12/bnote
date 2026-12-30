import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "@/state/appStore";
import {
  canToggleHighlight,
  highlightSurfaceFor,
  registerHighlightSurface,
  toggleHighlight,
  type HighlightSurfaceSlot,
} from "./highlightTool";

function recorder(name: string, calls: string[], enabled = () => true): HighlightSurfaceSlot {
  return {
    enabled,
    toggle: () => calls.push(name),
  };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  useAppStore.setState({ modal: null, studyContent: null });
});

afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  useAppStore.setState({ modal: null, studyContent: null });
});

describe("highlightSurfaceFor", () => {
  it("targets the Agent panel in the Agent region whatever the content is", () => {
    for (const kind of [null, "pdf", "url"] as const) {
      expect(highlightSurfaceFor("agent", kind)).toBe("agent");
    }
  });

  it("targets the open study content in the reading region", () => {
    expect(highlightSurfaceFor("reading", "pdf")).toBe("pdf");
    expect(highlightSurfaceFor("reading", "url")).toBe("web");
    expect(highlightSurfaceFor("reading", null)).toBeNull();
  });

  it("has no target in the regions that cannot be highlighted", () => {
    for (const region of ["notes", "project", "code", "browser", "invest", "global"] as const) {
      expect(highlightSurfaceFor(region, "pdf")).toBeNull();
      expect(highlightSurfaceFor(region, "url")).toBeNull();
    }
  });
});

describe("routing the shortcut to a surface", () => {
  it("does nothing while no surface is registered", () => {
    expect(canToggleHighlight("agent")).toBe(false);
    expect(toggleHighlight("agent")).toBe(false);
  });

  it("toggles the registered Agent surface and forgets it on cleanup", () => {
    const calls: string[] = [];
    const off = registerHighlightSurface("agent", recorder("agent", calls));
    cleanups.push(off);

    expect(canToggleHighlight("agent")).toBe(true);
    expect(toggleHighlight("agent")).toBe(true);
    expect(calls).toEqual(["agent"]);

    off();
    expect(canToggleHighlight("agent")).toBe(false);
    expect(toggleHighlight("agent")).toBe(false);
    expect(calls).toEqual(["agent"]);
  });

  it("an old cleanup never clears the surface that replaced it", () => {
    const calls: string[] = [];
    const first = registerHighlightSurface("agent", recorder("first", calls));
    const second = registerHighlightSurface("agent", recorder("second", calls));
    cleanups.push(second);

    first();
    expect(toggleHighlight("agent")).toBe(true);
    expect(calls).toEqual(["second"]);
  });

  it("a surface that is not ready refuses the switch (the PDF while annotations load)", () => {
    const calls: string[] = [];
    let ready = false;
    useAppStore.setState({ studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" } });
    cleanups.push(
      registerHighlightSurface(
        "pdf",
        recorder("pdf", calls, () => ready),
      ),
    );

    expect(canToggleHighlight("reading")).toBe(false);
    expect(toggleHighlight("reading")).toBe(false);
    expect(calls).toEqual([]);

    ready = true;
    expect(canToggleHighlight("reading")).toBe(true);
    expect(toggleHighlight("reading")).toBe(true);
    expect(calls).toEqual(["pdf"]);
  });

  it("picks the PDF or the web surface from the open content", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("pdf", recorder("pdf", calls)));
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));

    useAppStore.setState({ studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" } });
    expect(toggleHighlight("reading")).toBe(true);

    useAppStore.setState({
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });
    expect(toggleHighlight("reading")).toBe(true);

    useAppStore.setState({ studyContent: null });
    expect(toggleHighlight("reading")).toBe(false);
    expect(calls).toEqual(["pdf", "web"]);
  });

  it("only asks the surface of the focused region", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    useAppStore.setState({ studyContent: { kind: "url", url: "https://example.com", title: "e" } });
    expect(toggleHighlight("notes")).toBe(false);
    expect(canToggleHighlight("reading")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("an open overlay blocks the switch: the columns are behind it", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    useAppStore.setState({ modal: "settings" });

    expect(canToggleHighlight("agent")).toBe(false);
    expect(toggleHighlight("agent")).toBe(false);
    expect(calls).toEqual([]);

    useAppStore.setState({ modal: null });
    expect(toggleHighlight("agent")).toBe(true);
    expect(calls).toEqual(["agent"]);
  });
});
