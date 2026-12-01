import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  newPdfAnnotationId,
  savePdfAnnotations,
  type NormRect,
  type PdfAnnotation,
} from "@/study/pdfAnnotations";
import {
  createAnnotationHistory,
  recordAnnotationHistory,
  redoAnnotationHistory,
  undoAnnotationHistory,
  type AnnotationHistory,
} from "@/study/annotationHistory";

/** How an annotation change is committed: a structural change counts as one step, loading and undo do not. */
type AnnotationCommit = "none" | "structure";

export interface PdfAnnotationState {
  annotations: PdfAnnotation[];
  setAnnotations: Dispatch<SetStateAction<PdfAnnotation[]>>;
  annotationsLoaded: boolean;
  setAnnotationsLoaded: Dispatch<SetStateAction<boolean>>;
  /** The annotation snapshot stack for Ctrl+Z / Ctrl+Shift+Z (one per PDF, cleared when the document changes). */
  history: AnnotationHistory<PdfAnnotation[]>;
  annotationsRef: RefObject<PdfAnnotation[]>;
  /** Lets an async read prove that it is still the current document and that no local edit got in first. */
  annotationsEpoch: RefObject<number>;
  /** Whether the last pointerdown landed inside the PDF reader (decides who owns Ctrl+Z). */
  pdfActiveRef: RefObject<boolean>;
}

/**
 * The annotation list, its undo history and the ownership flag for the
 * Ctrl+Z shortcut. The annotation mode is not allowed before the initial
 * annotation file was read: otherwise the first commit would overwrite the
 * old annotations that were not read in yet.
 */
export function usePdfAnnotationState(): PdfAnnotationState {
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const [annotationsLoaded, setAnnotationsLoaded] = useState(false);
  const annotationsRef = useRef<PdfAnnotation[]>([]);
  const annotationsEpoch = useRef(0);
  const historyRef = useRef<AnnotationHistory<PdfAnnotation[]> | null>(null);
  if (historyRef.current === null) historyRef.current = createAnnotationHistory(100);
  const history = historyRef.current;
  const pdfActiveRef = useRef(false);

  return {
    annotations,
    setAnnotations,
    annotationsLoaded,
    setAnnotationsLoaded,
    annotationsRef,
    annotationsEpoch,
    history,
    pdfActiveRef,
  };
}

export interface PdfAnnotationActions {
  addHighlight: (page: number, rects: NormRect[]) => void;
  removeAnnotation: (id: string) => void;
  annotationsByPage: Map<number, PdfAnnotation[]>;
}

/**
 * Writing annotations: one commit per structural change, undo/redo through
 * the history stack, and the Ctrl/Cmd+Z handler that only takes over while
 * this PDF reader is the active surface.
 */
export function usePdfAnnotationActions(args: {
  annotations: PdfAnnotation[];
  vaultPath: string | null;
  materialDir: string | null;
  history: AnnotationHistory<PdfAnnotation[]>;
  annotationsRef: RefObject<PdfAnnotation[]>;
  annotationsEpoch: RefObject<number>;
  setAnnotations: Dispatch<SetStateAction<PdfAnnotation[]>>;
  viewerRef: RefObject<HTMLDivElement | null>;
  pdfActiveRef: RefObject<boolean>;
}): PdfAnnotationActions {
  const {
    annotations,
    vaultPath,
    materialDir,
    history,
    annotationsRef,
    annotationsEpoch,
    setAnnotations,
    viewerRef,
    pdfActiveRef,
  } = args;

  const commitAnnotations = useCallback(
    (next: PdfAnnotation[], mode: AnnotationCommit = "structure") => {
      if (mode === "structure") recordAnnotationHistory(history, annotationsRef.current);
      annotationsEpoch.current += 1;
      annotationsRef.current = next;
      setAnnotations(next);
      if (vaultPath) savePdfAnnotations(vaultPath, next, materialDir);
    },
    [vaultPath, history, materialDir, annotationsRef, annotationsEpoch, setAnnotations],
  );

  const applyHistory = useCallback(
    (next: PdfAnnotation[]) => {
      commitAnnotations(next, "none");
    },
    [commitAnnotations],
  );

  const undoAnnotations = useCallback(() => {
    const previous = undoAnnotationHistory(history, annotationsRef.current);
    if (previous !== null) applyHistory(previous);
  }, [applyHistory, history, annotationsRef]);

  const redoAnnotations = useCallback(() => {
    const next = redoAnnotationHistory(history, annotationsRef.current);
    if (next !== null) applyHistory(next);
  }, [applyHistory, history, annotationsRef]);

  // Keyboard ownership only looks at "where the mouse was pressed last", the
  // reader gets neither a tabindex nor a focus(). Focusing a focusable
  // container in mousedown makes the WebKit text selection anchor jump, a
  // small drag becomes a huge area; the selection behaviour has to stay
  // native to the browser.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      pdfActiveRef.current = !!viewerRef.current?.contains(event.target as Node);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [pdfActiveRef, viewerRef]);

  // Annotation undo: Ctrl/Cmd+Z is only taken over when this PDF reader is the active surface.
  // Input fields (the bookmark search) keep the native undo.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const active = document.activeElement;
      const inViewer = !!(active && viewerRef.current?.contains(active));
      if (!pdfActiveRef.current && !inViewer) return;
      if (event.altKey || !(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      const isUndo = key === "z" && !event.shiftKey;
      const isRedo =
        (key === "z" && event.shiftKey) ||
        (key === "y" && event.ctrlKey && !event.metaKey && !event.shiftKey);
      if (!isUndo && !isRedo) return;
      const target = event.target as HTMLElement | null;
      const editable = target?.closest(
        "input, textarea, select, [contenteditable='true']",
      ) as HTMLElement | null;
      if (editable) return;
      if (active && active !== document.body && !inViewer) return;
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (isRedo) redoAnnotations();
      else undoAnnotations();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [redoAnnotations, undoAnnotations, pdfActiveRef, viewerRef]);

  const addAnnotation = useCallback(
    (page: number, rects: NormRect[], kind: PdfAnnotation["kind"]): string | null => {
      if (rects.length === 0) return null;
      const id = newPdfAnnotationId();
      commitAnnotations([
        ...annotationsRef.current,
        { id, page, rects, kind, text: "", createdAt: Date.now() },
      ]);
      return id;
    },
    [commitAnnotations, annotationsRef],
  );

  const addHighlight = useCallback(
    (page: number, rects: NormRect[]) => {
      addAnnotation(page, rects, "highlight");
    },
    [addAnnotation],
  );

  const removeAnnotation = useCallback(
    (id: string) => {
      commitAnnotations(annotationsRef.current.filter((a) => a.id !== id));
    },
    [commitAnnotations, annotationsRef],
  );

  /**
   * One array per page; a page whose object identities did not change reuses
   * the previous array, which avoids a re-render of the whole document.
   *
   * Only the highlights are shown: the text annotation entries of old files
   * no longer appear on screen (the data is still on disk and is written
   * back unchanged when saving, so nothing is lost).
   */
  const pageCacheRef = useRef(new Map<number, { items: PdfAnnotation[]; list: PdfAnnotation[] }>());
  const annotationsByPage = useMemo(() => {
    const grouped = new Map<number, PdfAnnotation[]>();
    for (const a of annotations) {
      if (a.kind === "note") continue;
      const list = grouped.get(a.page);
      if (list) list.push(a);
      else grouped.set(a.page, [a]);
    }
    const cache = pageCacheRef.current;
    const out = new Map<number, PdfAnnotation[]>();
    for (const [page, items] of grouped) {
      const prev = cache.get(page);
      if (
        prev &&
        prev.items.length === items.length &&
        prev.items.every((a, i) => a === items[i])
      ) {
        out.set(page, prev.list);
      } else {
        cache.set(page, { items, list: items });
        out.set(page, items);
      }
    }
    for (const page of [...cache.keys()]) if (!out.has(page)) cache.delete(page);
    return out;
  }, [annotations]);

  return { addHighlight, removeAnnotation, annotationsByPage };
}
