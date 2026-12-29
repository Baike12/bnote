import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
  type UIEvent,
} from "react";
import { useAppStore } from "@/state/appStore";
import { normalizePageStep } from "@/study/reading";
import { type ChatEntry } from "./model";
import { type AgentCards } from "./agentCards";
import { type SubagentRun } from "./subagents";
import { EntryRow } from "./transcriptTurn";
import { useAgentHighlights } from "./AgentHighlights";
import { FileRootContext } from "./transcriptCards";
import { NO_EDIT } from "./transcriptTools";
import { atEndAfterScroll, lastProgrammaticTop, setScrollTop } from "./panelScroll";
import { buildTranscriptUnits, unitKey } from "./transcriptUnits";
import {
  UNIT_ESTIMATE,
  UNIT_GAP,
  measurementShift,
  scrollTopForAnchor,
  unitGeometry,
  visibleUnitRange,
  type UnitAnchor,
} from "./transcriptVirtual";
import { planScrollFrame } from "./transcriptFrame";
import { createDisclosureStore, DisclosureContext } from "./transcriptDisclosure";
import { agentTranscriptViews, type TranscriptViewMemory } from "./transcriptView";

export { AgentWelcome } from "./transcriptCards";

function scrollerOf(ref: Ref<HTMLDivElement>): HTMLDivElement | null {
  return typeof ref === "object" && ref !== null ? ref.current : null;
}

/**
 * The unit under the viewport top: the reader's place as (unit, delta), which
 * survives the conversation's rows unmounting.
 *
 * Read from the mounted units themselves, not from the estimated geometry:
 * the estimate error of the unmeasured units above would name the wrong unit,
 * and a place recorded against the wrong unit restores the reader somewhere
 * else. It runs once per frame from the scroll sync, never per scroll event.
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
  const block = Number(unit.dataset.unitBlock);
  const anchor: UnitAnchor = { start, delta: unit.getBoundingClientRect().top - top };
  if (Number.isFinite(block) && block > 0) anchor.block = block;
  return anchor;
}

/**
 * The scrolling conversation body: the welcome state when there is nothing
 * yet, otherwise the entries.
 *
 * Only the turns around the viewport are mounted (ZCode's timeline model),
 * and each unit is bounded by `UNIT_MAX_BLOCKS` rendered blocks — a long
 * assistant turn is drawn as consecutive slices, so no mounted unit grows
 * with the turn's length. A restored long history no longer walks every row
 * on mount, and a switch between sessions no longer pays for rows the reader
 * cannot see. Measured unit heights are kept per conversation, so returning
 * to a conversation is the same render with the same scroll position — no
 * re-landing, no cover.
 *
 * The scroller is the only scroll owner: the top/bottom spacers reproduce the
 * exact content height, the live tail stays in the window, and following the
 * newest row pins the bottom whenever a measured unit grows.
 *
 * Scroll is not React state. A scroll event lands 60–120 times a second, and
 * re-rendering the window on each one rebuilds every mounted row at that
 * rate; the window (`range`) changes only when a unit boundary is crossed.
 * The position itself lives in `scrollTopRef`, and a rAF coalesces the events
 * of one frame into at most one window update.
 */
export const AgentTranscript = memo(function AgentTranscript({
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
  fileRoot = null,
}: {
  /** Which conversation the view state belongs to (one entry per conversation). */
  conversationKey?: string;
  scrollRef: Ref<HTMLDivElement>;
  entries: ChatEntry[];
  busy: boolean;
  /**
   * The directory relative file paths in tool calls resolve against (the code
   * project, or the vault for the other modes): the file rows show the
   * absolute path the tools actually touched.
   */
  fileRoot?: string | null;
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
  // The highlight tool is the transcript's own state: the prose carries the
  // heavier I-beam while it is on (a CSS class on the scroller, so the cursor
  // rule lives with the marks instead of with the panel chrome).
  const { tool: highlightTool } = useAgentHighlights();
  const ownAtEndRef = useRef(true);
  const atEnd = atEndRef ?? ownAtEndRef;

  const disclosureStore = useMemo(() => createDisclosureStore(), []);
  const disclosureScope = useMemo(
    () => ({ store: disclosureStore, prefix: conversationKey }),
    [disclosureStore, conversationKey],
  );

  const units = useMemo(() => buildTranscriptUnits(entries), [entries]);
  // Index of every entry among the stored messages: display-only notices are
  // never written to the record, so they are not counted (the highlight
  // anchors of a message point at this index, see agent/highlights).
  const storedIndex = useMemo(() => {
    const map = new Map<number, number>();
    let stored = 0;
    entries.forEach((entry, i) => {
      if (entry.role === "notice") return;
      map.set(i, stored);
      stored += 1;
    });
    return map;
  }, [entries]);
  const unitIndexByKey = useMemo(
    () => new Map(units.map((unit, index) => [unitKey(unit), index])),
    [units],
  );
  // Measured unit heights per conversation (unit key → px).
  const heightsByConv = useRef(new Map<string, Map<string, number>>());
  const knownHeights = heightsByConv.current.get(conversationKey);
  const heights = knownHeights ?? new Map<string, number>();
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

  // Read by the scroll path without waiting for a render: the last committed
  // geometry, the unit list and its indices, and the scroll offset.
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const unitsRef = useRef(units);
  unitsRef.current = units;
  const unitIndexRef = useRef(unitIndexByKey);
  unitIndexRef.current = unitIndexByKey;
  const scrollTopRef = useRef(0);
  /**
   * A place waiting to be put back exactly (a conversation switch, a re-parented
   * mount): the anchor unit may not be mounted on the committing render, and the
   * geometry guess is off by the height error of every unit above it, so the
   * view is aligned to the unit's own DOM position as soon as it is.
   */
  const restoreAnchor = useRef<UnitAnchor | null>(null);

  // Only the mounted window is state; the position is a ref (see the header).
  const [range, setRange] = useState<{ first: number; last: number }>({ first: 0, last: -1 });
  const rangeRef = useRef(range);
  const [viewport, setViewport] = useState(0);
  const [padTop, setPadTop] = useState(0);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const padTopRef = useRef(padTop);
  padTopRef.current = padTop;

  const applyRange = useCallback((first: number, last: number) => {
    const current = rangeRef.current;
    if (current.first === first && current.last === last) return;
    rangeRef.current = { first, last };
    setRange({ first, last });
  }, []);

  /** Align the mounted window with the scroller's current offset (pure arithmetic). */
  const syncRange = useCallback(() => {
    const next = visibleUnitRange(
      geometryRef.current,
      scrollTopRef.current - padTopRef.current,
      viewportRef.current,
    );
    applyRange(next.first, next.last);
  }, [applyRange]);

  // One window update and one recorded place per frame at most: several
  // scroll events in a frame describe one position anyway.
  const rangeFrame = useRef<number | null>(null);
  const scheduleScrollSync = useCallback(() => {
    const run = () => {
      rangeFrame.current = null;
      const scroller = scrollerOf(scrollRef);
      if (scroller === null) return;
      scrollTopRef.current = scroller.scrollTop;
      // While a restore is pending the memory is the authority: the view is
      // on its way to that anchor, and what it passes through is not the
      // reader's place (a scroll event from the guess would overwrite it).
      if (visible && restoreAnchor.current === null) {
        const anchor = anchorFromDom(scroller);
        if (anchor !== null) {
          memory.set(conversationKey, { ...anchor, atEnd: atEnd.current });
        }
      }
      syncRange();
    };
    if (typeof requestAnimationFrame !== "function") {
      run();
      return;
    }
    if (rangeFrame.current !== null) return;
    rangeFrame.current = requestAnimationFrame(run);
  }, [syncRange, scrollRef, visible, memory, conversationKey, atEnd]);
  useEffect(
    () => () => {
      if (rangeFrame.current !== null) cancelAnimationFrame(rangeFrame.current);
    },
    [],
  );

  /** The app's own scroll write: the applied top and the ref stay in step. */
  const writeScrollTop = useCallback((scroller: HTMLElement, top: number) => {
    setScrollTop(scroller, top);
    scrollTopRef.current = scroller.scrollTop;
  }, []);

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
    if (scroller === null) return;
    const viewportTop = scroller.getBoundingClientRect().top;
    let changed = false;
    for (const record of records) {
      const el = record.target as HTMLElement;
      const key = el.dataset.unitKey;
      if (key === undefined) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const previous = heights.get(key);
      if (previous !== undefined && Math.abs(previous - rect.height) <= 0.5) continue;
      // The height the last render's spacers used for this unit: its previous
      // measurement, or the estimate a never-measured unit contributed.
      const index = unitIndexRef.current.get(key);
      const before =
        previous ??
        (index === undefined
          ? UNIT_ESTIMATE
          : (geometryRef.current.heights[index] ?? UNIT_ESTIMATE));
      const delta = rect.height - before;
      heights.set(key, rect.height);
      changed = true;
      // A unit built at its real height while the spacer above still held
      // `before` moved every row below it by `delta`; measurementShift pays
      // that back before the frame paints when the moved rows are the ones
      // the reader sees (see its contract). At the tail the follow pin owns
      // the view instead.
      if (!atEnd.current) {
        const shift = measurementShift(rect.top, before, viewportTop, delta);
        if (shift !== 0) writeScrollTop(scroller, scroller.scrollTop + shift);
      }
    }
    if (!changed) return;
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

  // The reader's place: restored on a conversation switch (or when a restored
  // record fills an empty conversation). A conversation that was following its
  // tail opens at the tail again.
  const landed = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    const previous = landed.current;
    landed.current = { key: conversationKey, count: entries.length };
    const switched = previous.key !== conversationKey;
    const filled = previous.count === 0;
    if (!switched && !filled) return;
    // The old conversation's pending restore is not this conversation's: its
    // unit indices name different rows here, and a missing entry list (the
    // record still loading) must not leave it armed.
    restoreAnchor.current = null;
    if (!scroller || entries.length === 0) return;
    const saved = memory.get(conversationKey);
    const target =
      saved && !saved.atEnd ? scrollTopForAnchor(units, geometry, saved, padTop) : null;
    if (saved && !saved.atEnd && target !== null) {
      atEnd.current = false;
      restoreAnchor.current = saved;
      writeScrollTop(scroller, target);
      return;
    }
    atEnd.current = true;
    restoreAnchor.current = null;
    writeScrollTop(scroller, scroller.scrollHeight);
  }, [
    conversationKey,
    entries.length,
    units,
    geometry,
    padTop,
    memory,
    atEnd,
    scrollRef,
    writeScrollTop,
  ]);

  // The workspace re-parents the panel's mount when the reader leaves this
  // scope and when they come back (`agentPanelHost`). The React tree survives
  // the move; the browser's scroll offsets do not — they come back at 0. The
  // memory is the authority for the reader's place (it is what a conversation
  // switch restores), so the moved view gets it back here, before the next
  // paint and before any scroll from the reset position can be recorded.
  useLayoutEffect(() => {
    if (hostMoves === 0) return;
    const scroller = scrollerOf(scrollRef);
    if (!scroller || entries.length === 0) return;
    const saved = memory.get(conversationKey);
    if (saved === undefined) return;
    if (saved.atEnd) {
      atEnd.current = true;
      restoreAnchor.current = null;
      writeScrollTop(scroller, scroller.scrollHeight);
      return;
    }
    const target = scrollTopForAnchor(units, geometry, saved, padTop);
    if (target === null) return;
    atEnd.current = false;
    restoreAnchor.current = saved;
    writeScrollTop(scroller, target);
    // Only a move re-runs this; a measurement must not restore the place again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostMoves]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const scroller = event.currentTarget;
    scrollTopRef.current = scroller.scrollTop;
    // A background panel is parked in the hidden host: its DOM scroll is the
    // browser's bookkeeping (the move reset the offset), not the reader's — the
    // memory keeps the place from when the reader left, and the move effect
    // above puts it back on return.
    if (!visible) return;
    const placed = lastProgrammaticTop(scroller);
    const tail = atEndAfterScroll(
      scroller.scrollTop,
      scroller.scrollHeight,
      scroller.clientHeight,
      placed,
    );
    if (tail !== null) atEnd.current = tail;
    // A position that is not the app's own write is the reader taking over:
    // the pending restore is theirs to end (until then the view is held on the
    // anchor, however much the geometry around it settles).
    if (
      restoreAnchor.current !== null &&
      (placed === null || Math.abs(scroller.scrollTop - placed) > 2)
    ) {
      restoreAnchor.current = null;
    }
    // The window and the recorded place follow in a rAF: the handler itself
    // stays free of layout reads and state writes.
    scheduleScrollSync();
  };

  // After every commit: mount the window the committed offset covers, then
  // pin the tail when the reader follows it or put a pending restore back.
  // No dependency list on purpose — a measurement or a window change moves the
  // bottom without changing any prop. The decision (including the order: the
  // window is chosen from the offset before this frame's write) is the pure
  // `planScrollFrame`, where convergence is simulated and tested.
  useLayoutEffect(() => {
    const scroller = scrollerOf(scrollRef);
    if (!scroller) return;
    const restore = restoreAnchor.current;
    const anchorEl =
      restore === null
        ? null
        : scroller.querySelector<HTMLElement>(
            `.agent-unit[data-unit-start="${restore.start}"][data-unit-block="${restore.block ?? 0}"]`,
          );
    const plan = planScrollFrame({
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      scrollerTop: scroller.getBoundingClientRect().top,
      anchorTop: anchorEl?.getBoundingClientRect().top ?? null,
      restore,
      atEnd: atEnd.current,
      units: unitsRef.current,
      geometry: geometryRef.current,
      padTop: padTopRef.current,
      viewport: viewportRef.current,
    });
    scrollTopRef.current = scroller.scrollTop;
    applyRange(plan.range.first, plan.range.last);
    if (plan.dropRestore) restoreAnchor.current = null;
    if (plan.write !== null) writeScrollTop(scroller, plan.write);
  });

  const first = entries.length === 0 ? 0 : Math.min(range.first, units.length - 1);
  const last = entries.length === 0 ? -1 : Math.min(range.last, units.length - 1);
  const topSpacer = first > 0 ? geometry.starts[first] : 0;
  const lastEnd =
    last >= 0 ? geometry.starts[last] + geometry.heights[last] + UNIT_GAP : geometry.total;
  const bottomSpacer = Math.max(0, geometry.total - lastEnd);

  return (
    <DisclosureContext.Provider value={disclosureScope}>
      <FileRootContext.Provider value={fileRoot}>
        <div className={`agent-transcript-wrap${highlightTool ? " is-highlighting" : ""}`}>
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
                {units.slice(first, last + 1).map((unit) => {
                  const key = unitKey(unit);
                  const sliced = unit.blockStart !== undefined || unit.blockEnd !== undefined;
                  return (
                    <div
                      className="agent-unit"
                      key={`${conversationKey}:${key}`}
                      data-unit-start={unit.start}
                      data-unit-block={unit.blockStart ?? 0}
                      data-unit-key={key}
                      ref={observeUnit}
                    >
                      {entries.slice(unit.start, unit.end).map((entry, i) => {
                        const index = unit.start + i;
                        // A sliced assistant turn is drawn block by block across
                        // consecutive units; only the unit's last entry is sliced.
                        const split = sliced && index === unit.end - 1;
                        return (
                          <EntryRow
                            key={index}
                            entry={entry}
                            index={index}
                            hlEntry={storedIndex.get(index)}
                            rowKey={`${conversationKey}:${index}`}
                            blockStart={split ? (unit.blockStart ?? 0) : undefined}
                            blockEnd={split ? unit.blockEnd : undefined}
                            streaming={busy && entry.role === "assistant" && entry.draft === true}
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
                  );
                })}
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
          <ReadGuide />
        </div>
      </FileRootContext.Provider>
    </DisclosureContext.Provider>
  );
});

/**
 * The top read veil of the column: the same veil as the PDF and web readers
 * (`.pdf-read-shade`) — the already-read content above the page-turn boundary
 * dims out, no divider line, rounded tips at both ends. Its height is the
 * complement of the shared page step (`--read-old`), so the 阅读 setting moves
 * the boundary here exactly as it does in the study content column.
 *
 * Only this overlay subscribes to the setting: a step change repaints the
 * veil without re-rendering the transcript rows.
 */
function ReadGuide() {
  const step = normalizePageStep(useAppStore((s) => s.settings.studyPageStep));
  return (
    <div
      className="agent-read-guide"
      aria-hidden="true"
      style={{ "--read-old": `${Math.round((1 - step) * 100)}%` } as CSSProperties}
    >
      <div className="agent-read-shade" />
    </div>
  );
}
