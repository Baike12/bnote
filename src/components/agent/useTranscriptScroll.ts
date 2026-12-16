import { useEffect, useRef, type RefObject } from "react";
import { useAppStore } from "@/state/appStore";
import { setAgentPageTurn } from "@/study/pageTurn";
import type { Conv } from "./model";
import { setScrollTop } from "./panelScroll";
import { transcriptViewKey, type TranscriptViewMemory } from "./transcriptView";

/**
 * The transcript's scroll ownership: the user's take-over, the page-turn key,
 * and the follow flag the streaming path reads.
 *
 * Where the reader is — and whether they are at the tail — lives in the
 * transcript's own view memory: the virtualizer restores it per conversation
 * before paint, records it while scrolling and owns `atEnd` (a programmatic
 * write landing while the content grew below is not the reader leaving the
 * tail). This hook only wires gestures and the commands to those values — it
 * never positions the view on a conversation switch (that would race the
 * virtualizer's measurement) and never writes `atEnd`.
 */
export function useTranscriptScroll(args: {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Whether this view's scroller is rendered (an auxiliary popup mounts on open). */
  mounted: boolean;
  active: boolean;
  /** Which assistant surface registers the page-turn target (null: neither). */
  pageTurn: "main" | "popup" | null;
  activeConv: Conv | null;
  followRef: RefObject<boolean>;
  lastFollowPosRef: RefObject<number | null>;
  atEndRef: RefObject<boolean>;
  viewMemory: TranscriptViewMemory;
}) {
  const {
    scrollRef,
    mounted,
    active,
    pageTurn,
    activeConv,
    followRef,
    lastFollowPosRef,
    atEndRef,
    viewMemory,
  } = args;
  /** Read by the listeners below, whose identity must not follow the prop. */
  const activeRef = useRef(active);
  activeRef.current = active;

  // An upward scroll while a reply streams is the user taking over the view:
  // stop following for the rest of the turn. The follow only ever moves the
  // view DOWN (target > scrollTop), so any decrease from the last auto
  // position is the user's — wheel, trackpad, scrollbar drag or a script.
  // The wheel listener additionally catches an upward wheel at scrollTop 0,
  // where no scroll event fires.
  useEffect(() => {
    if (!mounted) return;
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      // An off-screen panel is parked in the workspace's hidden host, where a
      // re-parented mount resets the scroller to 0. That is not the reader
      // leaving the tail: the transcript puts the place back on the move.
      if (!activeRef.current) return;
      if (followRef.current && el.scrollTop < (lastFollowPosRef.current ?? 0) - 1) {
        followRef.current = false;
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) followRef.current = false;
    };
    // The scroller's box changes without a remount: the column swap (the
    // assistant trades the middle for the left column) and a window or divider
    // resize both reflow every row, so a reader parked at the end would be
    // left reading an older message with the end pushed out of view. The
    // reflow is already measured by the time this observer runs, so the fix is
    // one assignment — and only for the reader who was at the end.
    const resized =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (atEndRef.current) setScrollTop(el, el.scrollHeight);
          });
    resized?.observe(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      resized?.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);

  /**
   * The page-turn command scrolls the column that sits in the middle; the
   * resolver (study/pageTurn.ts) decides whether that is this panel. Register
   * for as long as the panel is mounted — "I can turn" and "I am the middle"
   * are different questions, and only the layout's `mainColumn` answers the
   * second one.
   */
  useEffect(() => {
    // The page-turn key scrolls the column in the middle; only the visible
    // panel can be that column. A background panel must not clear the turn
    // registration of the one on screen.
    if (!pageTurn || !mounted) return;
    const pageBy = (direction: 1 | -1) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      // Flip around the shade line — the content at the boundary becomes the
      // new top (the PDF flip's contract). The step is measured from the shade
      // element itself, so the composer below the scroller can never leak into
      // the distance: only the visible transcript part is scrolled.
      const shade = scroller.parentElement?.querySelector(".agent-read-shade");
      const lineY = shade
        ? shade.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top
        : scroller.clientHeight * useAppStore.getState().settings.studyPageStep;
      if (direction === -1) followRef.current = false;
      scroller.scrollBy({ top: direction * lineY, behavior: "smooth" });
    };
    setAgentPageTurn(
      { canFlip: () => true, prev: () => pageBy(-1), next: () => pageBy(1) },
      pageTurn,
    );
    return () => setAgentPageTurn(null, pageTurn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageTurn, mounted]);

  // A conversation switch adopts that conversation's own place: a reader who
  // was at its tail follows a streaming reply again, one who had scrolled up
  // stays where the transcript restores them.
  const lastConvRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeConv === null) return;
    const key = transcriptViewKey(activeConv);
    if (key === lastConvRef.current) return;
    lastConvRef.current = key;
    followRef.current = viewMemory.get(key)?.atEnd ?? true;
    lastFollowPosRef.current = null;
  }, [activeConv, followRef, lastFollowPosRef, viewMemory]);
}
