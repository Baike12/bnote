/**
 * Box geometry: the vocabulary of UI assertions.
 *
 * Every element on screen is a box: its left/top/right/bottom edges and its
 * width/height. Layout correctness is therefore a set of geometric relations
 * between boxes (contained, ordered, disjoint, aligned, centered, visible),
 * not a set of class names. These helpers are pure and unit-tested; the
 * browser box harness turns live `getBoundingClientRect()` results into
 * `Box` values and asserts the same relations against the real renderer.
 */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export type Edge = "left" | "right" | "top" | "bottom" | "centerX" | "centerY";
export type Axis = "x" | "y";
export type Alignment = "left" | "right" | "top" | "bottom" | "centerX" | "centerY";

export interface Size {
  width: number;
  height: number;
}

export function boxFromRect(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
}): Box {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
  };
}

export function boxOf(left: number, top: number, width: number, height: number): Box {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

export function centerOf(box: Box): Point {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

export function insetBox(box: Box, amount: number): Box {
  return {
    left: box.left + amount,
    top: box.top + amount,
    right: box.right - amount,
    bottom: box.bottom - amount,
    width: Math.max(0, box.width - 2 * amount),
    height: Math.max(0, box.height - 2 * amount),
  };
}

export function isVisible(box: Box, minWidth = 1, minHeight = 1): boolean {
  return box.width >= minWidth && box.height >= minHeight;
}

/** How far `inner` pokes outside `outer` on its worst edge (positive = outside). */
export function protrusion(inner: Box, outer: Box): number {
  return Math.max(
    outer.left - inner.left,
    outer.top - inner.top,
    inner.right - outer.right,
    inner.bottom - outer.bottom,
  );
}

export function isInside(inner: Box, outer: Box, tolerance = 0.5): boolean {
  return protrusion(inner, outer) <= tolerance;
}

export function isPointInBox(point: Point, box: Box, tolerance = 0): boolean {
  return (
    point.x >= box.left - tolerance &&
    point.x <= box.right + tolerance &&
    point.y >= box.top - tolerance &&
    point.y <= box.bottom + tolerance
  );
}

export function intersection(a: Box, b: Box): Box | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

export function overlapArea(a: Box, b: Box): number {
  const hit = intersection(a, b);
  return hit ? hit.width * hit.height : 0;
}

/** True when the boxes share real area (edges touching at 0px is not overlap). */
export function overlaps(a: Box, b: Box, tolerance = 0): boolean {
  return overlapArea(a, b) > tolerance;
}

/** Signed gap between two separated boxes along an axis: positive = gap, negative = overlap. */
export function gapBetween(a: Box, b: Box, axis: Axis): number {
  return axis === "x"
    ? Math.max(a.left, b.left) - Math.min(a.right, b.right)
    : Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom);
}

export function isLeftOf(a: Box, b: Box, tolerance = 0.5): boolean {
  return a.right <= b.left + tolerance;
}

export function isAbove(a: Box, b: Box, tolerance = 0.5): boolean {
  return a.bottom <= b.top + tolerance;
}

/** Signed delta between the chosen edge/center of two boxes (0 = aligned). */
export function alignmentDelta(a: Box, b: Box, edge: Alignment): number {
  switch (edge) {
    case "left":
      return a.left - b.left;
    case "right":
      return a.right - b.right;
    case "top":
      return a.top - b.top;
    case "bottom":
      return a.bottom - b.bottom;
    case "centerX":
      return centerOf(a).x - centerOf(b).x;
    case "centerY":
      return centerOf(a).y - centerOf(b).y;
  }
}

/** Signed horizontal/vertical delta between centers. */
export function centerDelta(a: Box, b: Box): Point {
  const ca = centerOf(a);
  const cb = centerOf(b);
  return { x: ca.x - cb.x, y: ca.y - cb.y };
}

export function sameSize(a: Box, b: Box, tolerance = 1): boolean {
  return Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance;
}

/** The visible area of a box clipped to a container (used for clipped/scrollable content). */
export function clippedArea(box: Box, clip: Box): number {
  const hit = intersection(box, clip);
  return hit ? hit.width * hit.height : 0;
}

export function formatBox(box: Box): string {
  const n = (value: number) => Math.round(value * 100) / 100;
  return `[x ${n(box.left)}..${n(box.right)}, y ${n(box.top)}..${n(box.bottom)}, ${n(
    box.width,
  )}×${n(box.height)}]`;
}

export function formatSize(size: Size): string {
  const n = (value: number) => Math.round(value * 100) / 100;
  return `${n(size.width)}×${n(size.height)}`;
}
