import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
  type UIEvent,
} from "react";
import { type ChatEntry } from "./model";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import { EntryRow } from "./transcriptTurn";
import { NO_EDIT } from "./transcriptTools";
import { markProgrammaticScroll } from "./panelScroll";
import { buildTranscriptUnits } from "./transcriptUnits";
import {
  UNIT_GAP,
  scrollTopForAnchor,
  unitGeometry,
  visibleUnitRange,
  type UnitAnchor,
} from "./transcriptVirtual";
import { createDisclosureStore, DisclosureContext } from "./transcriptDisclosure";
import { agentTranscriptViews, type TranscriptViewMemory } from "./transcriptView";

export { AgentWelcome } from "./transcriptCards";

function scrollerOf(ref: Ref<HTMLDivElement>): HTMLDivElement | null {
  return typeof ref === "object" && ref !== null ? ref.current : null;
}

/**
 * The unit under the viewport top: the reader's place as (unit, delta), which
 * survives the conversation's rows unmounting.
 */
function anchorFromDom(scroller: HTMLElement): UnitAnchor | null {
  const units = scroller.querySelectorAll<HTMLElement>(":scope > .agent-unit");
  if (units.length === 0) return null;
  const top = scroller.getBoundingClientRect().top;
  let best: HTMLElement | null = null;
  for (const el of units) {
    if (el.getBoundingClientRect().top <= top + 1) best = el;
    else break;
  }
  const unit = best ?? units[0];
  const start = Number(unit.dataset.unitStart);
  if (!Number.isFinite(start)) return null;
  return { start, delta: unit.getBoundingClientRect().top - top };
}

/**
 * The scrolling conversation body: the welcome state when there is nothing
 * yet, otherwise the entries.
 *
 * Only the turns around the viewport are mounted (ZCode's timeline model):
 * a restored long history no longer walks every row on mount, and a switch
 * between sessions no longer pays for rows the reader cannot see. Measured
 * unit heights are kept per conversation, so returning to a conversation is
 * the same render with the same scroll position — no re-landing, no cover.
 *
 * The scroller is the only scroll owner: the top/bottom spacers reproduce the
 * exact content height, the live tail stays in the window, and following the
 * newest row pins the bottom whenever a measured unit grows.
 */
export function AgentTranscript({
  conversationKey = "default",
  scrollRef,
  entries,
  busy,
  reading = false,
  welcome,
  onFork,
  editTarget = null,
  editingIndex = null,
  onEdit,
  allowFork = true,
  actions = true,
  agents,
  onOpenAgent,
  onStopAgent,
  viewMemory,
  visible = true,
  hostMoves = 0,
  atEndRef,
}: {
  /** Which conversation the view state belongs to (one entry per conversation). */
  conversationKey?: string;
  scrollRef: Ref<HTMLDivElement>;
  entries: ChatEntry[];
  busy: boolean;
  /** The record is being read from disk: an empty list means "loading", not "new session". */
  reading?: boolean;
  welcome: ReactNode;
  onFork: (index: number) => void;
  /**
   * The index of the last user message when it may be edited and resent
   * (null: the conversation has none, or the session cannot take one — a
   * subagent's timeline, a session that is not up yet).
   */
  editTarget?: number | null;
  /** The message loaded in the composer right now (its row says so instead of offering the handle again). */
  editingIndex?: number | null;
  onEdit?: (index: number) => void;
  /** A subagent's transcript is read-only: no fork handles (its session is not the app's to fork). */
  allowFork?: boolean;
  /** Draw the end-of-reply footer (clock / copy / fork); off for compact previews. */
  actions?: boolean;
  /** The live subagent cards, keyed by the `Agent` tool call that launched them. */
  agents: AgentCards;
  onOpenAgent: (convKey: string) => void;
  onStopAgent: (run: SubagentRun) => void;
  /** Per-conversation reading positions; the panel owns the one instance. */
  viewMemory?: TranscriptViewMemory;
  /**
   * The panel is on screen. An off-screen panel sits in the workspace's hidden
   * host, where the browser's scroll bookkeeping is not the reader's (a
   * re-parented mount resets to 0): its scrolls must not reach the memory.
   */
  visible?: boolean;
  /** How often the workspace re-parented the panel's mount (see `agentPanelHost`). */
  hostMoves?: number;
  /** The shared follow flag (the streaming follow and the resize observer read it). */
  atEndRef?: RefObject<boolean>;
}) {
  // The panel owns the one app-wide instance; a bare transcript (a preview,
  // the harness) reads the same positions, so two mounts of one conversation
  // never disagree about where the reader was.
  const memory = viewMemory ?? agentTranscriptViews;
  const ownAtEndRef = useRef(true);
  const atEnd = atEndRef ?? ownAtEndRef;

  const disclosureStore = useMemo(() => createDisclosureStore(), []);
  const disclosureScope = useMemo(
    () => ({ store: disclosureStore, prefix: conversationKey }),
    [disclosureStore, conversationKey],
  );

  const units = useMemo(() => buildTranscriptUnits(entries), [entries]);
  // Measured unit heights per conversation (start index → px).
  const heightsByConv = useRef(new Map<string, Map<number, number>>());
  const knownHeights = heightsByConv.current.get(conversationKey);
  const heights = knownHeights ?? new Map<number, number>();
  if (knownHeights === undefined) heightsByConv.current.set(conversationKey, heights);
  // A measurement changes the map in place; this version makes the geometry
  // useMemo see it and re-render the spacers.
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const geometry = useMemo(
    () => unitGeometry(units, heights),
    // `heights` is mutated by the observer; `version` is what signals it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [units, heights, version],
  );

  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const [padTop, setPadTop] = useState(0);

  const pendingAnchor = useRef<UnitAnchor | null>(null);

  // Viewport geometry: the scroller's height and its top padding (the content
  // offsets start after it). Both feed the window calculation.
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    if (!scroller) return;
    const read = () => {
      setViewport(scroller.clientHeight);
      const style = getComputedStyle(scroller);
      setPadTop(Number.parseFloat(style.paddingTop) || 0);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scrollRef]);

  // Unit measurement. The observer is recreated per conversation so its
  // callback always reads that conversation's height map.
  const observerRef = useRef<ResizeObserver | null>(null);
  const onResizeRef = useRef<(records: ResizeObserverEntry[]) => void>(() => {});
  onResizeRef.current = (records) => {
    const scroller = scrollerOf(scrollRef);
    const viewportTop = scroller?.getBoundingClientRect().top ?? 0;
    let changed = false;
    /** A unit mounted above the reader and still holds its estimate in the spacers. */
    let remountAbove = false;
    for (const record of records) {
      const el = record.target as HTMLElement;
      const start = Number(el.dataset.unitStart);
      if (!Number.isFinite(start)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const previous = heights.get(start);
      if (previous !== undefined && Math.abs(previous - rect.height) <= 0.5) continue;
      changed = true;
      if (previous === undefined) {
        // First measurement: the unit is in the DOM at its real height while
        // the spacer above still holds the estimate. The re-render that
        // replaces it shifts every row; hold the reader's place across that
        // commit (the anchor below).
        if (!atEnd.current && rect.top < viewportTop - 1) remountAbove = true;
      } else if (!atEnd.current && scroller !== null) {
        // A mounted unit changed height after it was measured — a diagram, an
        // image, KaTeX, a tool diff finishing its render. The layout already
        // shoved the rows below it by the difference and WebKit has no CSS
        // scroll anchoring, so the view pays the difference back here, before
        // the frame paints (the callback runs after layout, before paint).
        // Only when the unit sat ENTIRELY above the viewport before it grew:
        // then the rows under the reader all moved. The unit's top is fixed
        // by the content above it, so its old bottom is the new one minus the
        // growth. Growth inside a unit that straddles the top edge may sit on
        // either side and is left to the block-level observer (MermaidBlock).
        const oldBottom = rect.bottom - (rect.height - previous);
        if (oldBottom <= viewportTop) {
          markProgrammaticScroll(scroller);
          scroller.scrollTop += rect.height - previous;
        }
      }
      heights.set(start, rect.height);
    }
    if (!changed) return;
    // Captured after the direct corrections above: the anchor describes the
    // view as it stands, so the pending re-render only pays the spacer change.
    if (remountAbove && scroller !== null) pendingAnchor.current = anchorFromDom(scroller);
    bump();
  };

  const observeUnit = useCallback((el: HTMLDivElement | null) => {
    if (el !== null) observerRef.current?.observe(el);
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((records) => onResizeRef.current(records));
    observerRef.current = observer;
    const scroller = scrollerOf(scrollRef);
    if (scroller) {
      for (const el of scroller.querySelectorAll<HTMLElement>(":scope > .agent-unit")) {
        observer.observe(el);
      }
    }
    return () => {
      observerRef.current = null;
      observer.disconnect();
    };
    // A conversation switch remounts every unit; the new observer sees them.
  }, [conversationKey, scrollRef]);

  const applyAnchor = useCallback(
    (scroller: HTMLElement, anchor: UnitAnchor) => {
      const el = scroller.querySelector<HTMLElement>(
        `.agent-unit[data-unit-start="${anchor.start}"]`,
      );
      if (el !== null) {
        const delta = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        const next = scroller.scrollTop + (delta - anchor.delta);
        markProgrammaticScroll(scroller);
        scroller.scrollTop = next;
        setScrollTop(next);
        return;
      }
      const target = scrollTopForAnchor(units, geometry, anchor, padTop);
      if (target !== null) {
        markProgrammaticScroll(scroller);
        scroller.scrollTop = target;
        setScrollTop(target);
      }
    },
    [units, geometry, padTop],
  );

  // Following the tail: whenever a measured unit grows (or the window shifts),
  // pin the bottom. A reader who scrolled up has `atEnd` false and is left
  // alone; a first measurement above them is corrected instead.
  //
  // Runs after every commit on purpose: a measurement or a window change can
  // move the bottom/anchor without changing any prop. The writes are guarded
  // (bottom reached / anchor consumed), so they settle on the next commit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    if (!scroller) return;
    if (atEnd.current) {
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      if (Math.abs(scroller.scrollTop - bottom) > 0.5) {
        markProgrammaticScroll(scroller);
        scroller.scrollTop = bottom;
        setScrollTop(scroller.scrollTop);
      }
      return;
    }
    const anchor = pendingAnchor.current;
    if (anchor === null) return;
    pendingAnchor.current = null;
    applyAnchor(scroller, anchor);
  });

  // The reader's place: restored on a conversation switch (or when a restored
  // record fills an empty conversation). A conversation that was following its
  // tail opens at the tail again.
  const landed = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    const previous = landed.current;
    landed.current = { key: conversationKey, count: entries.length };
    if (!scroller || entries.length === 0) return;
    const switched = previous.key !== conversationKey;
    const filled = previous.count === 0;
    if (!switched && !filled) return;
    const saved = memory.get(conversationKey);
    const target =
      saved && !saved.atEnd ? scrollTopForAnchor(units, geometry, saved, padTop) : null;
    if (saved && !saved.atEnd && target !== null) {
      atEnd.current = false;
      markProgrammaticScroll(scroller);
      scroller.scrollTop = target;
      setScrollTop(scroller.scrollTop);
      pendingAnchor.current = saved;
      return;
    }
    atEnd.current = true;
    pendingAnchor.current = null;
    markProgrammaticScroll(scroller);
    scroller.scrollTop = scroller.scrollHeight;
    setScrollTop(scroller.scrollTop);
  }, [conversationKey, entries.length, units, geometry, padTop, memory, atEnd, scrollRef]);

  // The workspace re-parents the panel's mount when the reader leaves this
  // scope and when they come back (`agentPanelHost`). The React tree survives
  // the move; the browser's scroll offsets do not — they come back at 0. The
  // memory is the authority for the reader's place (it is what a conversation
  // switch restores), so the moved view gets it back here, before the next
  // paint and before any scroll from the reset position can be recorded.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (hostMoves === 0) return;
    const scroller = scrollerOf(scrollRef);
    if (!scroller || entries.length === 0) return;
    const saved = memory.get(conversationKey);
    if (saved === undefined) return;
    if (saved.atEnd) {
      atEnd.current = true;
      pendingAnchor.current = null;
      markProgrammaticScroll(scroller);
      scroller.scrollTop = scroller.scrollHeight;
      setScrollTop(scroller.scrollTop);
      return;
    }
    const target = scrollTopForAnchor(units, geometry, saved, padTop);
    if (target === null) return;
    atEnd.current = false;
    markProgrammaticScroll(scroller);
    scroller.scrollTop = target;
    setScrollTop(scroller.scrollTop);
    pendingAnchor.current = saved;
  }, [hostMoves]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const scroller = event.currentTarget;
    const next = scroller.scrollTop;
    setScrollTop(next);
    // A background panel is parked in the hidden host: its DOM scroll is the
    // browser's bookkeeping (the move reset the offset), not the reader's — the
    // memory keeps the place from when the reader left, and the move effect
    // below puts it back on return.
    if (!visible) return;
    atEnd.current = scroller.scrollHeight - next - scroller.clientHeight <= 2;
    const anchor = anchorFromDom(scroller);
    if (anchor !== null) {
      memory.set(conversationKey, { ...anchor, atEnd: atEnd.current });
    }
  };

  const contentTop = Math.max(0, scrollTop - padTop);
  const range = visibleUnitRange(geometry, contentTop, viewport);
  const first = entries.length === 0 ? 0 : Math.min(range.first, units.length - 1);
  const last = entries.length === 0 ? -1 : Math.min(range.last, units.length - 1);
  const topSpacer = first > 0 ? geometry.starts[first] : 0;
  const lastEnd =
    last >= 0 ? geometry.starts[last] + geometry.heights[last] + UNIT_GAP : geometry.total;
  const bottomSpacer = Math.max(0, geometry.total - lastEnd);

  return (
    <DisclosureContext.Provider value={disclosureScope}>
      <div className="agent-transcript-wrap">
        <div className="agent-scroll" ref={scrollRef} onScroll={handleScroll}>
          {entries.length === 0 ? (
            reading ? (
              <p className="agent-reading">正在读取会话…</p>
            ) : (
              welcome
            )
          ) : (
            <>
              {topSpacer > 0 && (
                <div
                  className="agent-unit-spacer"
                  style={{ height: topSpacer }}
                  aria-hidden="true"
                />
              )}
              {units.slice(first, last + 1).map((unit) => (
                <div
                  className="agent-unit"
                  key={`${conversationKey}:${unit.start}`}
                  data-unit-start={unit.start}
                  ref={observeUnit}
                >
                  {entries.slice(unit.start, unit.end).map((entry, i) => {
                    const index = unit.start + i;
                    return (
                      <EntryRow
                        key={index}
                        entry={entry}
                        index={index}
                        rowKey={`${conversationKey}:${index}`}
                        streaming={
                          index === entries.length - 1 && busy && entry.role === "assistant"
                        }
                        forkable={allowFork && !busy}
                        actions={actions}
                        onFork={onFork}
                        editable={editTarget === index}
                        editing={editingIndex === index}
                        onEdit={onEdit ?? NO_EDIT}
                        agents={agents}
                        onOpenAgent={onOpenAgent}
                        onStopAgent={onStopAgent}
                      />
                    );
                  })}
                </div>
              ))}
              {bottomSpacer > 0 && (
                <div
                  className="agent-unit-spacer"
                  style={{ height: bottomSpacer }}
                  aria-hidden="true"
                />
              )}
            </>
          )}
        </div>
        <div className="agent-read-guide" aria-hidden="true">
          <div className="agent-read-shade" />
        </div>
      </div>
    </DisclosureContext.Provider>
  );
}
