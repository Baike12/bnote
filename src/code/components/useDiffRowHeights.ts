import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { flushSync } from "react-dom";
import { pruneMeasuredHeights, type DiffRowEntry } from "../diffVirtual";

export type DiffRowRegistrar = (key: string, element: HTMLElement | null) => void;

export interface DiffRowHeights {
  /** Heights measured by the DOM, keyed by row key. Mutated in place; `version` signals changes. */
  measured: ReadonlyMap<string, number>;
  version: number;
  register: DiffRowRegistrar;
  /** Drops measurements of rows that left the layout. */
  prune: (entries: readonly DiffRowEntry[]) => void;
}

/** Subpixel layout noise below this is not a height change. */
const HEIGHT_EPSILON = 0.01;

function measuredHeight(element: Element): number {
  const height = element.getBoundingClientRect().height;
  if (!Number.isFinite(height) || height <= 0) return 0;
  // Two decimals are enough for a text row and keep float noise out of the offset math.
  return Math.round(height * 100) / 100;
}

/**
 * Measured heights of the mounted diff rows.
 *
 * Two paths feed the same map:
 * - a row that just mounted is read once in a layout effect, so its real
 *   wrapped height replaces the estimate before the first paint;
 * - a mounted row that resizes (the pane’s width is dragged, the font size
 *   changes) reports through one ResizeObserver. The update commits
 *   synchronously so the rows below move in the same frame as the wrap — a
 *   deferred React render would paint the overlap for one frame.
 */
export function useDiffRowHeights(): DiffRowHeights {
  const measuredRef = useRef(new Map<string, number>());
  const [version, setVersion] = useReducer((n: number) => n + 1, 0);
  const elementsRef = useRef(new Map<string, HTMLElement>());
  const elementKeysRef = useRef(new WeakMap<Element, string>());
  const freshlyMountedRef = useRef(new Set<string>());
  const observerRef = useRef<ResizeObserver | null>(null);

  const ensureObserver = useCallback((): ResizeObserver => {
    if (observerRef.current !== null) return observerRef.current;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      const updates: Array<[string, number]> = [];
      for (const entry of entries) {
        const key = elementKeysRef.current.get(entry.target);
        if (key === undefined) continue;
        const height = measuredHeight(entry.target);
        if (height <= 0) continue;
        const previous = measuredRef.current.get(key);
        if (previous === undefined || Math.abs(previous - height) > HEIGHT_EPSILON) {
          updates.push([key, height]);
          changed = true;
        }
      }
      if (!changed) return;
      for (const [key, height] of updates) measuredRef.current.set(key, height);
      flushSync(() => setVersion());
    });
    observerRef.current = observer;
    return observer;
  }, []);

  const register = useCallback(
    (key: string, element: HTMLElement | null) => {
      const previous = elementsRef.current.get(key);
      if (previous !== undefined && previous !== element) {
        elementsRef.current.delete(key);
        elementKeysRef.current.delete(previous);
        observerRef.current?.unobserve(previous);
      }
      if (element === null) return;
      elementsRef.current.set(key, element);
      elementKeysRef.current.set(element, key);
      freshlyMountedRef.current.add(key);
      ensureObserver().observe(element);
    },
    [ensureObserver],
  );

  // A newly mounted row is measured before paint; a row still carrying a
  // cached height from an older width is corrected here too, because the
  // observer only sees rows while they are mounted.
  useLayoutEffect(() => {
    if (freshlyMountedRef.current.size === 0) return;
    const readings: Array<[string, number]> = [];
    for (const key of freshlyMountedRef.current) {
      const element = elementsRef.current.get(key);
      if (element === undefined) continue;
      const height = measuredHeight(element);
      if (height > 0) readings.push([key, height]);
    }
    freshlyMountedRef.current.clear();
    let changed = false;
    for (const [key, height] of readings) {
      const previous = measuredRef.current.get(key);
      if (previous === undefined || Math.abs(previous - height) > HEIGHT_EPSILON) {
        measuredRef.current.set(key, height);
        changed = true;
      }
    }
    if (changed) setVersion();
  });

  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
    },
    [],
  );

  const prune = useCallback((entries: readonly DiffRowEntry[]) => {
    pruneMeasuredHeights(measuredRef.current, entries);
  }, []);

  return { measured: measuredRef.current, version, register, prune };
}
