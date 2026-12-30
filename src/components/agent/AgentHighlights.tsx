import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { anchorOfRange, paintMarks, proseRoots } from "@/agent/highlightDom";
import {
  flushAgentHighlights,
  highlightFilePath,
  loadAgentHighlights,
  mergeHighlights,
  newHighlightId,
  saveAgentHighlights,
  type AgentHighlight,
  type HighlightAnchor,
} from "@/agent/highlights";

/**
 * The agent panel's highlight tool: one tool switch for the panel, one
 * annotation list per conversation.
 *
 * The panel is the single writer. Markdown prose is highlighted in the app's
 * own document (this file owns the selection and the mark layer); an `html`
 * preview runs in a sandboxed iframe and reports its list over the preview
 * channel, which lands here through `setHtml`. Both end up in the same
 * per-session file (see agent/highlights).
 */
export interface AgentHighlightApi {
  /** The highlight tool is on: dragging over prose highlights it, clicking a highlight removes it. */
  tool: boolean;
  annotations: readonly AgentHighlight[];
  addMd: (entry: number, step: number, anchor: HighlightAnchor) => void;
  remove: (id: string) => void;
  /** One preview document reported its whole list. */
  setHtml: (code: string, list: AgentHighlight[]) => void;
}

const IDLE: AgentHighlightApi = {
  tool: false,
  annotations: [],
  addMd: () => {},
  remove: () => {},
  setHtml: () => {},
};

export const AgentHighlightContext = createContext<AgentHighlightApi>(IDLE);

export function useAgentHighlights(): AgentHighlightApi {
  return useContext(AgentHighlightContext);
}

/** Whether two annotation lists hold the same items (identity per entry). */
function sameHighlights(a: readonly AgentHighlight[], b: readonly AgentHighlight[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** One `md` mark is hit at this point: the mark element under the pointer owns its id. */
function markAt(root: Element, clientX: number, clientY: number): string | null {
  const marks = root.querySelectorAll<HTMLElement>(".agent-hl-mark[data-hl-id]");
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i];
    const id = mark?.dataset.hlId;
    if (!mark || !id) continue;
    const box = mark.getBoundingClientRect();
    if (
      clientX >= box.left &&
      clientX <= box.right &&
      clientY >= box.top &&
      clientY <= box.bottom
    ) {
      return id;
    }
  }
  return null;
}

/** The prose message a selection point belongs to, with its stored target. */
function mdTargetAt(node: Node): { root: Element; entry: number; step: number } | null {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const root = element?.closest(".agent-md");
  if (!root) return null;
  const entry = Number(root.getAttribute("data-hl-entry"));
  const step = Number(root.getAttribute("data-hl-step"));
  if (!Number.isInteger(entry) || !Number.isInteger(step)) return null;
  return { root, entry, step };
}

/**
 * Owns the highlights of one conversation: reads and writes the session's
 * sidecar file, and turns selections in the transcript into `md` highlights
 * while the tool is on. Rendered around the transcript of every conversation
 * body (the main one and the auxiliary popup).
 */
export function AgentHighlightProvider({
  convKey,
  transcriptPath,
  tool,
  scrollRef,
  children,
}: {
  convKey: string;
  transcriptPath: string | null;
  tool: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const [annotations, setAnnotations] = useState<AgentHighlight[]>([]);
  const listRef = useRef<AgentHighlight[]>([]);
  const path = highlightFilePath(transcriptPath);
  const pathRef = useRef(path);
  pathRef.current = path;
  /** The session the in-memory list belongs to; null = not loaded yet. */
  const ownerRef = useRef<{ conv: string; path: string | null } | null>(null);
  const loadSeq = useRef(0);
  /** -1 = no suppression pending (0 would collide with a clock that starts at 0). */
  const suppressClickUntil = useRef(-1);

  const commit = useCallback((next: AgentHighlight[], persist: boolean) => {
    const same = sameHighlights(listRef.current, next);
    listRef.current = next;
    // A switch between conversations without highlights clears an already
    // empty list: the context value would change identity for nothing and
    // re-render every subscribed row of the freshly mounted transcript.
    if (!same) {
      setAnnotations(next);
      const file = pathRef.current;
      if (persist && file) saveAgentHighlights(file, next);
    }
  }, []);

  // Load when the conversation changes (or its record first appears). A read
  // that returns after the session changed is dropped by its sequence number.
  useEffect(() => {
    const before = ownerRef.current;
    ownerRef.current = { conv: convKey, path };
    if (!path) {
      if (!before || before.conv !== convKey) commit([], false);
      return;
    }
    // The record just appeared for this session: the highlights made while it
    // was still fresh are kept and written into the new file.
    if (before && before.conv === convKey && before.path === null) {
      saveAgentHighlights(path, listRef.current);
      return;
    }
    if (before && before.conv === convKey && before.path === path) return;
    const mine = ++loadSeq.current;
    commit([], false);
    void loadAgentHighlights(path)
      .then((stored) => {
        if (loadSeq.current !== mine) return;
        // Highlights made while the read was in flight stay on top.
        commit(mergeHighlights(stored, listRef.current), true);
      })
      .catch(() => {});
  }, [convKey, path, commit]);

  useEffect(() => {
    const flush = () => flushAgentHighlights();
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flushAgentHighlights();
    };
  }, []);

  const addMd = useCallback(
    (entry: number, step: number, anchor: HighlightAnchor) => {
      const next: AgentHighlight[] = [
        ...listRef.current,
        {
          id: newHighlightId(),
          target: { kind: "md", entry, step },
          ...anchor,
          createdAt: Date.now(),
        },
      ];
      commit(next, true);
    },
    [commit],
  );

  const remove = useCallback(
    (id: string) => {
      commit(
        listRef.current.filter((a) => a.id !== id),
        true,
      );
    },
    [commit],
  );

  const setHtml = useCallback(
    (code: string, list: AgentHighlight[]) => {
      const others = listRef.current.filter(
        (a) => !(a.target.kind === "html" && a.target.code === code),
      );
      commit([...others, ...list], true);
    },
    [commit],
  );

  // Selection → highlight while the tool is on. The markdown prose lives in
  // this document, so the panel handles the gesture itself; clicks on a mark
  // remove it, exactly like the study column's highlight tool.
  useEffect(() => {
    if (!tool) return;
    const root = scrollRef.current;
    if (!root) return;
    const onMouseUp = (event: MouseEvent) => {
      const x = event.clientX;
      const y = event.clientY;
      // Wait for the browser to settle the selection of this mouseup.
      setTimeout(() => {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
          const range = selection.getRangeAt(0);
          const target = mdTargetAt(range.commonAncestorContainer);
          if (!target) return;
          const anchor = anchorOfRange(proseRoots(target.root), range);
          if (!anchor) return;
          addMd(target.entry, target.step, anchor);
          selection.removeAllRanges();
          suppressClickUntil.current = Date.now() + 500;
          return;
        }
        const hit = markAt(root, x, y);
        if (!hit) return;
        remove(hit);
        suppressClickUntil.current = Date.now() + 500;
      }, 0);
    };
    // Creating or removing a highlight at a link must not follow the link.
    const onClickCapture = (event: MouseEvent) => {
      if (Date.now() > suppressClickUntil.current) return;
      const target = event.target as Element | null;
      if (target?.closest("a[href]")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    root.addEventListener("mouseup", onMouseUp);
    root.addEventListener("click", onClickCapture, true);
    return () => {
      root.removeEventListener("mouseup", onMouseUp);
      root.removeEventListener("click", onClickCapture, true);
    };
  }, [tool, scrollRef, addMd, remove]);

  const value = useMemo<AgentHighlightApi>(
    () => ({ tool, annotations, addMd, remove, setHtml }),
    [tool, annotations, addMd, remove, setHtml],
  );

  return <AgentHighlightContext.Provider value={value}>{children}</AgentHighlightContext.Provider>;
}

/**
 * The mark layer of one markdown message. Its marks are positioned against
 * the message box, so they scroll with the text and vanish with the row when
 * the transcript virtualizes it away; every remount, text change and resize
 * resolves the anchors again against the live text.
 */
export function MdHighlightMarks({
  entry,
  step,
  containerRef,
  text,
}: {
  entry: number;
  step: number;
  containerRef: RefObject<HTMLDivElement | null>;
  /** The rendered markdown source: a change re-measures the marks. */
  text: string;
}) {
  const { annotations } = useAgentHighlights();
  const layerRef = useRef<HTMLDivElement>(null);
  const mine = useMemo(
    () =>
      annotations.filter(
        (a) => a.target.kind === "md" && a.target.entry === entry && a.target.step === step,
      ),
    [annotations, entry, step],
  );
  const hasMarks = mine.length > 0;

  const paint = useCallback(() => {
    paintMarks(containerRef.current, layerRef.current, mine);
  }, [containerRef, mine]);

  // Layout effect: the marks must exist before the frame paints, or a
  // restored row would flash without its highlights. Without highlights for
  // this message neither the layer nor its observer exists: every mounted
  // prose block of a switched-in conversation would otherwise register a
  // ResizeObserver and run a layout pass for an empty layer.
  useLayoutEffect(() => {
    if (!hasMarks) return;
    paint();
  }, [paint, text, hasMarks]);

  useEffect(() => {
    if (!hasMarks) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => paint());
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, paint, hasMarks]);

  if (!hasMarks) return null;
  return <div className="agent-hl-layer" ref={layerRef} />;
}
