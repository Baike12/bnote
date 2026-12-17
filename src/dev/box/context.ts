import {
  alignmentDelta,
  boxFromRect,
  centerDelta,
  clippedArea,
  formatBox,
  gapBetween,
  insetBox,
  isInside,
  isLeftOf,
  isVisible,
  overlapArea,
  protrusion,
  type Alignment,
  type Axis,
  type Box,
} from "./geometry";

/**
 * The box assertion context handed to a UI scenario.
 *
 * Every assertion reads real `getBoundingClientRect()` boxes from the live
 * renderer and records a pass/fail with the measured geometry. Nothing here
 * inspects CSS text or class names: a style rule that changes size, order,
 * alignment or overlap fails the geometry it breaks.
 */

export interface BoxFailure {
  label: string;
  detail: string;
}

type Probe<T> = () => T | null | undefined | false;

export class ScenarioContext {
  readonly viewport: Box = boxFromRect({
    left: 0,
    top: 0,
    width: window.innerWidth,
    height: window.innerHeight,
  });
  readonly failures: BoxFailure[] = [];
  checks = 0;
  private readonly cleanups: Array<() => void | Promise<void>> = [];

  cleanup(fn: () => void | Promise<void>): void {
    this.cleanups.push(fn);
  }

  async dispose(): Promise<void> {
    for (const fn of this.cleanups.reverse()) {
      try {
        await fn();
      } catch (error) {
        this.failures.push({
          label: "cleanup failed",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.cleanups.length = 0;
  }

  element(selector: string, root: ParentNode = document): HTMLElement | null {
    return root.querySelector<HTMLElement>(selector);
  }

  elements(selector: string, root: ParentNode = document): HTMLElement[] {
    return [...root.querySelectorAll<HTMLElement>(selector)];
  }

  measure(selector: string, root: ParentNode = document): Box {
    const el = this.element(selector, root);
    if (!el) throw new Error(`element not found: ${selector}`);
    return boxFromRect(el.getBoundingClientRect());
  }

  measureAll(selector: string, root: ParentNode = document): Box[] {
    return this.elements(selector, root).map((el) => boxFromRect(el.getBoundingClientRect()));
  }

  computed(selector: string, property: string, root: ParentNode = document): string {
    const el = this.element(selector, root);
    if (!el) throw new Error(`element not found: ${selector}`);
    return window.getComputedStyle(el).getPropertyValue(property).trim();
  }

  async waitFor<T>(label: string, probe: Probe<T>, timeoutMs = 3000): Promise<T> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const value = probe();
      if (value) return value;
      if (performance.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
  }

  check(label: string, ok: boolean, detail = ""): void {
    this.checks += 1;
    if (!ok) this.failures.push({ label, detail });
  }

  visible(label: string, box: Box, minWidth = 1, minHeight = 1): void {
    this.check(
      label,
      isVisible(box, minWidth, minHeight),
      `expected at least ${minWidth}×${minHeight}, measured ${formatBox(box)}`,
    );
  }

  inViewport(label: string, box: Box, tolerance = 1): void {
    this.check(
      label,
      isInside(box, this.viewport, tolerance),
      `${formatBox(box)} sticks ${protrusion(box, this.viewport)}px outside viewport ${formatBox(this.viewport)}`,
    );
  }

  inside(label: string, inner: Box, outer: Box, tolerance = 0.5): void {
    this.check(
      label,
      isInside(inner, outer, tolerance),
      `${formatBox(inner)} sticks ${protrusion(inner, outer)}px outside ${formatBox(outer)}`,
    );
  }

  outside(label: string, inner: Box, outer: Box, tolerance = 0.5): void {
    this.check(
      label,
      protrusion(inner, outer) > tolerance,
      `${formatBox(inner)} is still inside ${formatBox(outer)}`,
    );
  }

  fills(label: string, inner: Box, outer: Box, tolerance = 0.5): void {
    this.check(
      label,
      isInside(inner, outer, tolerance) && isInside(outer, inner, tolerance),
      `${formatBox(inner)} does not match ${formatBox(outer)}`,
    );
  }

  disjoint(label: string, a: Box, b: Box, tolerance = 0): void {
    const area = overlapArea(a, b);
    this.check(
      label,
      area <= tolerance,
      `${formatBox(a)} overlaps ${formatBox(b)} by ${Math.round(area * 100) / 100}px²`,
    );
  }

  leftOf(label: string, a: Box, b: Box, tolerance = 0.5): void {
    this.check(
      label,
      isLeftOf(a, b, tolerance),
      `${formatBox(a)} is not left of ${formatBox(b)} (gap ${gapBetween(a, b, "x")})`,
    );
  }

  above(label: string, a: Box, b: Box, tolerance = 0.5): void {
    const ok = a.bottom <= b.top + tolerance;
    this.check(
      label,
      ok,
      `${formatBox(a)} is not above ${formatBox(b)} (gap ${gapBetween(a, b, "y")})`,
    );
  }

  aligned(label: string, a: Box, b: Box, edge: Alignment, tolerance = 1): void {
    const delta = alignmentDelta(a, b, edge);
    this.check(
      label,
      Math.abs(delta) <= tolerance,
      `${edge} differs by ${Math.round(delta * 100) / 100}px: ${formatBox(a)} vs ${formatBox(b)}`,
    );
  }

  centeredIn(label: string, inner: Box, outer: Box, axis: Axis, tolerance = 1): void {
    const delta = centerDelta(inner, outer);
    const value = axis === "x" ? delta.x : delta.y;
    this.check(
      label,
      Math.abs(value) <= tolerance,
      `${axis} center differs by ${Math.round(value * 100) / 100}px: ${formatBox(inner)} vs ${formatBox(outer)}`,
    );
  }

  widthBetween(label: string, box: Box, min: number, max = Number.POSITIVE_INFINITY): void {
    this.check(
      label,
      box.width >= min - 0.5 && box.width <= max + 0.5,
      `width ${Math.round(box.width * 100) / 100}px not in [${min}, ${max}] (${formatBox(box)})`,
    );
  }

  heightBetween(label: string, box: Box, min: number, max = Number.POSITIVE_INFINITY): void {
    this.check(
      label,
      box.height >= min - 0.5 && box.height <= max + 0.5,
      `height ${Math.round(box.height * 100) / 100}px not in [${min}, ${max}] (${formatBox(box)})`,
    );
  }

  gapAtLeast(label: string, a: Box, b: Box, axis: Axis, min: number): void {
    const gap = gapBetween(a, b, axis);
    this.check(
      label,
      gap >= min - 0.5,
      `gap ${Math.round(gap * 100) / 100}px < ${min} between ${formatBox(a)} and ${formatBox(b)}`,
    );
  }

  /** The element covers a point in the viewport and its center hits itself. */
  hitTest(label: string, selector: string, root: ParentNode = document): void {
    const el = this.element(selector, root);
    if (!el) {
      this.check(label, false, `element not found: ${selector}`);
      return;
    }
    const box = boxFromRect(el.getBoundingClientRect());
    const x = Math.min(this.viewport.width - 1, Math.max(0, box.left + box.width / 2));
    const y = Math.min(this.viewport.height - 1, Math.max(0, box.top + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    this.check(
      label,
      hit !== null && (hit === el || el.contains(hit)),
      `center (${Math.round(x)},${Math.round(y)}) hit ${hit?.className || hit?.tagName || "nothing"} instead`,
    );
  }

  clippedVisible(label: string, box: Box, clip: Box, minArea: number): void {
    const area = clippedArea(box, clip);
    this.check(
      label,
      area >= minArea,
      `visible area ${Math.round(area)}px² < ${minArea}px² (${formatBox(box)} in ${formatBox(clip)})`,
    );
  }

  /** Numeric style assertions for geometry carried by variables (e.g. --agent-src). */
  styleNumber(
    label: string,
    selector: string,
    property: string,
    expected: number,
    tolerance = 1,
  ): void {
    const raw = this.computed(selector, property);
    const value = Number.parseFloat(raw);
    this.check(
      label,
      Number.isFinite(value) && Math.abs(value - expected) <= tolerance,
      `${property} on ${selector} is "${raw}", expected ${expected}±${tolerance}`,
    );
  }

  inset(label: string, inner: Box, outer: Box, amount: number, tolerance = 1): void {
    const expected = insetBox(outer, amount);
    this.fills(label, inner, expected, tolerance);
  }

  /** Horizontal inset only (a fixed-width host whose height is content-driven). */
  insetX(label: string, inner: Box, outer: Box, amount: number, tolerance = 1): void {
    const left = inner.left - outer.left;
    const right = outer.right - inner.right;
    this.check(
      label,
      Math.abs(left - amount) <= tolerance && Math.abs(right - amount) <= tolerance,
      `left inset ${Math.round(left * 100) / 100}px, right inset ${Math.round(right * 100) / 100}px, expected ${amount}±${tolerance} (${formatBox(inner)} in ${formatBox(outer)})`,
    );
  }

  /** Vertical inset only (a content-driven host whose height wraps its child). */
  insetY(label: string, inner: Box, outer: Box, amount: number, tolerance = 1): void {
    const top = inner.top - outer.top;
    const bottom = outer.bottom - inner.bottom;
    this.check(
      label,
      Math.abs(top - amount) <= tolerance && Math.abs(bottom - amount) <= tolerance,
      `top inset ${Math.round(top * 100) / 100}px, bottom inset ${Math.round(bottom * 100) / 100}px, expected ${amount}±${tolerance} (${formatBox(inner)} in ${formatBox(outer)})`,
    );
  }
}
