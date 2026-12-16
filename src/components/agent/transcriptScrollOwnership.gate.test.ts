import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { transcriptSource } from "@/test/transcriptSource";
import { panelSource } from "@/test/panelSource";

/**
 * Gate for the transcript's scroll ownership.
 *
 * One piece of state, one writer: the reader's place is recorded by the
 * transcript's `onScroll` handler into the per-conversation memory, restored by
 * the transcript before paint on a switch / re-parent, and the follow flag is
 * owned by `useTranscriptScroll` (gestures and the page-turn command). The
 * panel wires the same refs and the same memory through all three; a second
 * writer (a placement in the hook, an independent local memory) makes a
 * streaming reply scroll against the restore and is invisible to the
 * compiler.
 */

const scrollHook = readFileSync("src/components/agent/useTranscriptScroll.ts", "utf8");
const conversation = readFileSync("src/components/agent/useAgentConversation.ts", "utf8");
const view = readFileSync("src/components/agent/AgentPanelView.tsx", "utf8");

describe("the transcript is the only writer of the reading position", () => {
  it("its scroll handler records the anchor into the conversation memory", () => {
    expect(transcriptSource).toContain(
      '<div className="agent-scroll" ref={scrollRef} onScroll={handleScroll}>',
    );
    expect(transcriptSource).toContain(
      "memory.set(conversationKey, { ...anchor, atEnd: atEnd.current })",
    );
    expect(transcriptSource).toContain("scrollTopForAnchor(");
  });

  it("marks its own follow scroll so a deferred diagram render is not starved", () => {
    // The streaming tail scrolls on every chunk. mermaidQueue ignores those
    // writes only when they are marked; an unmarked one would keep resetting
    // the idle window and the reply's diagram would never render. Every write
    // goes through `setScrollTop`, which marks it and records the applied top
    // (the follow flag tells our own landing from the reader taking over).
    expect(transcriptSource).toContain("setScrollTop(");
    expect(transcriptSource).not.toMatch(/scroller\.scrollTop\s*(\+=|=)/);
  });

  it("never re-renders per scroll event: the window follows in a rAF", () => {
    // A scroll event fires 60–120 times a second; a state write there would
    // rebuild every mounted row at that rate. The handler only keeps refs and
    // schedules one window sync for the frame.
    const handler = transcriptSource.slice(
      transcriptSource.indexOf("const handleScroll"),
      transcriptSource.indexOf("// After every commit"),
    );
    expect(handler).toContain("scheduleScrollSync()");
    expect(handler).not.toContain("setRange(");
    expect(handler).not.toContain("setScrollTop(");
    expect(handler).not.toContain("getBoundingClientRect(");
    // The place is recorded from the mounted rows, once per frame — the
    // estimated geometry would name the wrong unit while heights are unknown.
    expect(transcriptSource).toContain("anchorFromDom(");
  });

  it("decides the window and the write together, from the committed offset", () => {
    // Reproduced 2026-12-04 in the browser (a parked panel returning into the
    // study column): deriving the window from the offset the restore had just
    // written made the two feed each other — a unit the new window mounted
    // still held its estimate in the spacer, so the anchor sat elsewhere in
    // the two windows — and React aborted the nested updates with #185. The
    // decision is the pure `planScrollFrame`: the window comes from the
    // committed offset and the write is applied after it.
    // `transcriptFrame.test.ts` simulates the loop and keeps the pre-fix order
    // as a control that must fail.
    const effect = transcriptSource.slice(transcriptSource.indexOf("// After every commit"));
    expect(effect).toContain("planScrollFrame({");
    const windowFirst = effect.indexOf("applyRange(plan.range.first");
    const write = effect.indexOf("writeScrollTop(scroller, plan.write)");
    expect(windowFirst).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(windowFirst);
    // The window is never re-derived in the effect after the write.
    expect(effect).not.toContain("syncRange();");
  });

  it("pays a unit's first measurement so scrolling up does not lurch", () => {
    // A unit mounted at its real height while the spacer above still held the
    // estimate moved every visible row; the correction is the model's.
    expect(transcriptSource).toContain("measurementShift(");
  });

  it("the scroll hook owns gestures and the follow flag, never the placement", () => {
    // The page-turn command resolves the middle column and scrolls it.
    expect(scrollHook).toMatch(/setAgentPageTurn\(\s*\{/);
    expect(scrollHook).toContain("pageTurn,");
    expect(scrollHook).toContain('el.addEventListener("scroll"');
    expect(scrollHook).toContain('el.addEventListener("wheel"');
    expect(scrollHook).toContain("followRef.current = false");
    // Placement on a conversation switch races the virtualizer's measurement;
    // it belongs to the transcript, which restores before paint. `atEnd` has
    // one writer too: our own write landing while the content grew under it
    // is not the reader leaving the tail.
    expect(scrollHook).not.toContain("scrollTopForAnchor");
    expect(scrollHook).not.toContain(".set(");
    expect(scrollHook).not.toContain("atEndRef.current =");
  });

  it("the panel hands the same memory and refs to the hook and the transcript", () => {
    const hookCall = conversation.slice(conversation.indexOf("useTranscriptScroll({"));
    expect(hookCall).toContain("viewMemory,");
    expect(hookCall).toContain("scrollRef,");
    expect(hookCall).toContain("atEndRef,");
    // The view forwards them unchanged to the transcript root.
    expect(view).toContain("<AgentTranscript");
    for (const prop of [
      "scrollRef={scrollRef}",
      "viewMemory={viewMemory}",
      "atEndRef={atEndRef}",
      "hostMoves={hostMoves}",
    ]) {
      expect(view).toContain(prop);
    }
    expect(view).toContain("conversationKey={transcriptViewKey(activeConv)}");
  });

  it("the panel's own panelSource includes the memory instance, not a copy", () => {
    expect(panelSource).toContain("agentTranscriptViews");
    expect(panelSource).not.toContain("createTranscriptViewMemory(");
  });
});

describe("the live turn's collapsible section is anchored", () => {
  const turnSource = readFileSync("src/components/agent/transcriptTurn.tsx", "utf8");
  const thinkingSource = readFileSync("src/components/agent/ThinkingBlock.tsx", "utf8");

  it("pays the work section, which owns every row inside it", () => {
    // The section opens and collapses inside the unit that straddles the
    // viewport top, which the transcript's unit observer deliberately leaves to
    // block observers (a change inside a straddling unit may sit on either side
    // of the reader's eyes). With none registered, every collapse dragged the
    // reply below it up by the section's height — the "wheel down and the page
    // springs back" report (reproduced 2026-12-09 in the browser). The
    // thinking block lives inside the section, so it must not pay on its own:
    // one height change, one observer (see holdViewOverBlock's nesting rule).
    expect(turnSource).toContain("holdViewOverBlock(scroller");
    expect(turnSource).toContain("ref={sectionRef}");
    expect(thinkingSource).not.toContain("holdViewOverBlock");
  });
});
