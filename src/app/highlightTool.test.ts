import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAIN_COLUMNS, type MainColumn } from "@/study/layoutModel";
import { useAppStore } from "@/state/appStore";
import {
  canToggleHighlight,
  registerHighlightSurface,
  toggleHighlight,
  type HighlightSurfaceSlot,
} from "./highlightTool";

function recorder(
  name: string,
  calls: string[],
  opts: { enabled?: () => boolean; active?: () => boolean } = {},
): HighlightSurfaceSlot {
  return {
    enabled: opts.enabled ?? (() => true),
    active: opts.active ?? (() => false),
    toggle: () => calls.push(name),
  };
}

const cleanups: Array<() => void> = [];

function baseState() {
  return {
    modal: null,
    studyContent: null,
    mode: "notes" as const,
    mainColumns: { ...DEFAULT_MAIN_COLUMNS },
  };
}

beforeEach(() => {
  useAppStore.setState(baseState());
});

afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  useAppStore.setState(baseState());
});

function studyUrl(middle: MainColumn = "content"): void {
  useAppStore.setState({
    mode: "study",
    mainColumns: { ...DEFAULT_MAIN_COLUMNS, study: middle },
    studyContent: { kind: "url", url: "https://example.com", title: "e" },
  });
}

describe("routing the shortcut to a surface", () => {
  it("does nothing while no surface is registered", () => {
    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
  });

  it("toggles the registered Agent surface and forgets it on cleanup", () => {
    const calls: string[] = [];
    const off = registerHighlightSurface("agent", recorder("agent", calls));
    cleanups.push(off);

    expect(canToggleHighlight()).toBe(true);
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);

    off();
    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
    expect(calls).toEqual(["agent"]);
  });

  it("an old cleanup never clears the surface that replaced it", () => {
    const calls: string[] = [];
    const first = registerHighlightSurface("agent", recorder("first", calls));
    const second = registerHighlightSurface("agent", recorder("second", calls));
    cleanups.push(second);

    first();
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["second"]);
  });

  it("a surface that is not ready refuses the switch (the PDF while annotations load)", () => {
    const calls: string[] = [];
    let ready = false;
    useAppStore.setState({
      mode: "study",
      studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" },
    });
    cleanups.push(
      registerHighlightSurface("pdf", recorder("pdf", calls, { enabled: () => ready })),
    );

    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
    expect(calls).toEqual([]);

    ready = true;
    expect(canToggleHighlight()).toBe(true);
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["pdf"]);
  });

  it("study mode targets the PDF or web surface while the content column is in the middle", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("pdf", recorder("pdf", calls)));
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    useAppStore.setState({
      mode: "study",
      studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" },
    });
    expect(toggleHighlight()).toBe(true);

    studyUrl("content");
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["pdf", "web"]);
  });

  it("study mode targets the Agent panel while the agent column is in the middle", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls, { active: () => true })));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    studyUrl("agent");

    expect(canToggleHighlight()).toBe(true);
    expect(toggleHighlight()).toBe(true);
    // The middle column wins over a tool that is still on in the side reader.
    expect(calls).toEqual(["agent"]);
  });

  it("study mode refuses when the agent is in the middle but its slot is gone", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    studyUrl("agent");

    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("exits an active highlight when the notes column holds the middle", () => {
    const calls: string[] = [];
    const agentOn = { value: true };
    const webOn = { value: false };
    cleanups.push(
      registerHighlightSurface("agent", recorder("agent", calls, { active: () => agentOn.value })),
    );
    cleanups.push(
      registerHighlightSurface("web", recorder("web", calls, { active: () => webOn.value })),
    );
    studyUrl("notes");

    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);

    agentOn.value = false;
    webOn.value = true;
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent", "web"]);

    agentOn.value = false;
    webOn.value = false;
    expect(canToggleHighlight()).toBe(false);
  });

  it("exits an active highlight when the middle content has no highlightable material", () => {
    const calls: string[] = [];
    let agentOn = true;
    cleanups.push(
      registerHighlightSurface("agent", recorder("agent", calls, { active: () => agentOn })),
    );
    useAppStore.setState({ mode: "study", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });

    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);

    agentOn = false;
    expect(toggleHighlight()).toBe(false);
  });

  it("falls back to exiting an active highlight when the middle reader's slot is missing", () => {
    const calls: string[] = [];
    cleanups.push(
      registerHighlightSurface("agent", recorder("agent", calls, { active: () => true })),
    );
    studyUrl("content");
    // No web slot registered: the active Agent tool can still be exited.

    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);
  });

  it("outside study mode the Agent panel takes the shortcut whatever the parked content is", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    useAppStore.setState({
      mode: "notes",
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });

    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);
  });

  it("passes through with no visible surface (notes mode, only a parked web slot)", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    useAppStore.setState({
      mode: "notes",
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });

    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
    expect(calls).toEqual([]);
  });

  it("an open overlay blocks the switch: the columns are behind it", () => {
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    useAppStore.setState({ modal: "settings" });

    expect(canToggleHighlight()).toBe(false);
    expect(toggleHighlight()).toBe(false);
    expect(calls).toEqual([]);

    useAppStore.setState({ modal: null });
    expect(toggleHighlight()).toBe(true);
    expect(calls).toEqual(["agent"]);
  });
});
