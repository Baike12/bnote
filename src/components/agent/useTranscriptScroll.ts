import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useAppStore } from "@/state/appStore";
import { setAgentPageTurn } from "@/study/pageTurn";
import { landAtEnd, measureTurnCap } from "./panelScroll";
import { contentPending } from "./pendingContent";
import type { Conv } from "./model";

/**
 * The transcript's scroll ownership: the user's take-over, the page-turn key,
 * and landing at the newest row when a conversation comes into view.
 */
export function useTranscriptScroll(args: {
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  activeBusy: boolean;
  activeConv: Conv | null;
  followRef: RefObject<boolean>;
  turnCapRef: RefObject<number | null>;
  lastFollowPosRef: RefObject<number | null>;
  atEndRef: RefObject<boolean>;
}) {
  const { scrollRef, active, activeBusy, activeConv, followRef, turnCapRef, lastFollowPosRef } =
    args;
  const atEndRef = args.atEndRef;

  // An upward scroll while a reply streams is the user taking over the view:
  // stop following for the rest of the turn. The follow only ever moves the
  // view DOWN (target > scrollTop), so any decrease from the last auto
  // position is the user's — wheel, trackpad, scrollbar drag or a script.
  // The wheel listener additionally catches an upward wheel at scrollTop 0,
  // where no scroll event fires.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atEnd = () => el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
    const onScroll = () => {
      atEndRef.current = atEnd();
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
            if (atEndRef.current) el.scrollTop = el.scrollHeight;
          });
    atEndRef.current = atEnd();
    resized?.observe(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      resized?.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    if (!active) return;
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
    setAgentPageTurn({ canFlip: () => true, prev: () => pageBy(-1), next: () => pageBy(1) });
    return () => setAgentPageTurn(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Landing on the newest row: one owner for every way the end of the
  // transcript comes into view — a mode entry mounts this panel fresh and a
  // session switch swaps the rows, and both must open at the newest message.
  //
  // The jump is a layout effect, so the first painted frame of the restored
  // transcript is already at the end (an effect or a rAF paints the top first
  // and then scrolls, which reads as the content sliding). `landAtEnd` keeps
  // it there while the rows settle and lets go when they are quiet or the
  // reader takes the view.
  //
  // Growing rows are not drawn while this runs. A restored transcript mounts
  // blocks whose height is not final (Mermaid diagrams, pasted images); pinning
  // the view to a bottom that moves thirty-odd times is the visible slide, and
  // no scroll position can hide it — the rows are unveiled at their end
  // instead, as one frame.
  const landedRef = useRef<{ key: string; filled: boolean } | null>(null);
  const landingStopRef = useRef<(() => void) | null>(null);
  const [settling, setSettling] = useState(false);
  useEffect(() => () => landingStopRef.current?.(), []);
  // A turn that starts streaming is content the reader must see grow: the
  // cover lifts at the first byte and the follow takes over the scroll (it
  // stops at the turn cap, which the landing's pin to the very bottom would
  // override).
  useEffect(() => {
    if (!activeBusy) return;
    setSettling(false);
    landingStopRef.current?.();
  }, [activeBusy]);
  useLayoutEffect(() => {
    const conv = activeConv;
    if (!conv) return;
    const filled = conv.entries.length > 0;
    const landed = landedRef.current;
    // Once per conversation, and once more when its rows finally land: a
    // restore fills an empty conversation asynchronously, so the first run
    // has nothing to scroll.
    if (landed?.key === conv.key && (landed.filled || !filled)) return;
    landedRef.current = { key: conv.key, filled };
    // Nothing to land on: an empty conversation shows its welcome, never the
    // loading line (a switch away from a settling transcript must lift it).
    if (!filled) {
      setSettling(false);
      return;
    }
    const scroller = scrollRef.current;
    if (!scroller) return;
    landingStopRef.current?.();
    followRef.current = true;
    lastFollowPosRef.current = null;
    // Adopt the cap of a turn that may already be streaming: measured from
    // the newest user row, so a switched-to session freezes at the same shade
    // line a fresh send would have.
    turnCapRef.current = measureTurnCap(scroller);
    setSettling(true);
    landingStopRef.current = landAtEnd(scroller, {
      ready: () => !contentPending(),
      onStop: () => {
        landingStopRef.current = null;
        setSettling(false);
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConv]);

  return { settling };
}
