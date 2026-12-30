import { api, type PointerCursorPayload } from "@/lib/tauri";
import {
  collectCursorFacts,
  cursorFromFacts,
  cursorKey,
  type CursorFacts,
  type PointerCursor,
} from "@/lib/pointerShape";

/**
 * The pointer shape owner for the app window.
 *
 * One page, one owner: CSS says which cursor an element wants, this module
 * resolves it at the pointer and tells the native layer (see
 * `commands/cursor/`). The platform paints exactly that shape and re-asserts it
 * when the system replaces the cursor behind the app's back, so the pointer
 * never depends on the engine's per-move cursor IPC (which is dropped when the
 * window is not the active key window, when a cursor rect is active, or while
 * an input method holds the mouse event queue).
 *
 * Resolution runs once per animation frame at most. Every event that can change
 * the element under a pointer that does not move (scroll, resize, a key that
 * toggles a tool, the gesture lock) asks for another pass.
 *
 * The pointer position itself comes from pointer events. A window move or
 * resize changes the client coordinates of a stationary pointer, so the native
 * layer feeds the window a synthetic mouse move after any geometry change
 * (focus lock/unlock included); the resulting pointer event refreshes the
 * position before the next resolve.
 */

/** One owner for one window's document. */
export interface PointerOwner {
  /** Starts listening. Idempotent per owner. */
  install(): void;
  /** Resolves the cursor at the resting pointer again (a state change replaced the CSS). */
  refresh(): void;
  /** Stops listening: the document is gone (a closed window, an unmounted frame). */
  dispose(): void;
}

const imageBytes = new Map<string, Promise<Uint8Array | null>>();

/**
 * Creates an owner over `win`'s document.
 *
 * `send` is the native report; the app passes `api.setPointerCursor`. A failed
 * report only leaves the previous shape until the next change — the pointer has
 * no error surface — so rejections are dropped here.
 */
export function createPointerOwner(
  win: Window & typeof globalThis,
  send: (payload: PointerCursorPayload) => Promise<void>,
): PointerOwner {
  const doc = win.document;
  let started = false;
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  /** The last cursor handed to the native layer. */
  let sentKey: string | null = null;
  /** A framed preview document has reported for the point under the pointer. */
  let frameReported = false;

  const report = (payload: PointerCursorPayload): void => {
    void send(payload).catch(() => {});
  };

  function publish(cursor: PointerCursor): void {
    const key = cursorKey(cursor);
    if (key === sentKey) return;
    sentKey = key;
    if (cursor.kind === "shape") {
      report({ shape: cursor.shape });
      return;
    }
    void (async () => {
      const bytes = await loadImageBytes(cursor.url);
      if (sentKey !== key) return;
      if (!bytes) {
        report({ shape: cursor.fallback });
        return;
      }
      report({
        shape: cursor.fallback,
        image: { data: toBase64(bytes), hotX: cursor.hotX, hotY: cursor.hotY },
      });
    })();
  }

  function resolve(): void {
    if (!started || !pointer) return;
    const element = doc.elementFromPoint(pointer.x, pointer.y);
    if (!element) {
      frameReported = false;
      publish({ kind: "shape", shape: "arrow" });
      return;
    }
    if (element.tagName === "IFRAME") {
      // A framed document owns its own pointer (see `study/htmlPreview.ts`):
      // its script reports facts over the same message channel. Until it does,
      // the frame reads as an arrow rather than keeping the shape from outside.
      if (!frameReported) publish({ kind: "shape", shape: "arrow" });
      return;
    }
    frameReported = false;
    const facts = collectCursorFacts(win, pointer.x, pointer.y);
    if (!facts) return;
    publish(cursorFromFacts(facts));
  }

  function schedule(): void {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      resolve();
    });
  }

  /** Facts reported by a framed preview document (see `study/htmlPreview.ts`). */
  function onFrameMessage(event: MessageEvent): void {
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null) return;
    const facts = readFacts((data as { cursorFacts?: unknown }).cursorFacts);
    if (!facts) return;
    frameReported = true;
    publish(cursorFromFacts(facts));
  }

  const track = (event: Event): void => {
    const move = event as PointerEvent;
    if (typeof move.clientX === "number" && typeof move.clientY === "number") {
      pointer = { x: move.clientX, y: move.clientY };
    }
    schedule();
  };
  let observer: MutationObserver | null = null;

  function install(): void {
    if (started) return;
    started = true;
    // `move` changes the element under the pointer; `down`/`up` change
    // `:active` (the Mermaid viewer's grabbing hand is an `:active` rule).
    for (const type of ["pointermove", "pointerdown", "pointerup", "pointercancel"]) {
      win.addEventListener(type, track, { capture: true, passive: true });
    }
    win.addEventListener("scroll", schedule, { capture: true, passive: true });
    win.addEventListener("resize", schedule, { passive: true });
    win.addEventListener("keydown", schedule, { capture: true, passive: true });
    win.addEventListener("message", onFrameMessage);

    // The gesture lock and the theme live on the root element; either can
    // replace the CSS under a pointer that has not moved.
    observer = new win.MutationObserver(schedule);
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ["data-gesture-cursor", "style"],
    });
  }

  function dispose(): void {
    if (!started) return;
    started = false;
    for (const type of ["pointermove", "pointerdown", "pointerup", "pointercancel"]) {
      win.removeEventListener(type, track, { capture: true });
    }
    win.removeEventListener("scroll", schedule, { capture: true });
    win.removeEventListener("resize", schedule);
    win.removeEventListener("keydown", schedule, { capture: true });
    win.removeEventListener("message", onFrameMessage);
    observer?.disconnect();
    observer = null;
    if (frame) {
      win.cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  return { install, refresh: schedule, dispose };
}

function readFacts(value: unknown): CursorFacts | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.cursor !== "string") return null;
  return {
    cursor: raw.cursor,
    base: typeof raw.base === "string" ? raw.base : "",
    link: raw.link === true,
    editable: raw.editable === true,
    text: raw.text === true,
    scrollbar: raw.scrollbar === true,
  };
}

/**
 * Decodes an inline `data:` URL into its bytes. The packaged build inlines the
 * small cursor pictures into the stylesheet as `data:` URLs, and the app's CSP
 * `connect-src` does not allow `data:`: fetching one is rejected in WKWebView
 * and every image cursor would silently degrade to its text fallback. The
 * picture is already in the page (img-src allows `data:`), so decode it locally
 * instead of widening the network policy.
 */
function decodeDataUrl(url: string): Uint8Array | null {
  if (!/^data:/i.test(url)) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (meta.split(";").some((part) => part.trim().toLowerCase() === "base64")) {
    try {
      const binary = atob(payload.replace(/\s+/g, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      return null;
    }
  }
  try {
    const text = decodeURIComponent(payload);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
    return bytes;
  } catch {
    return null;
  }
}

/** Reads an image cursor once; a url that cannot be read falls back to the shape. */
function loadImageBytes(url: string): Promise<Uint8Array | null> {
  const cached = imageBytes.get(url);
  if (cached) return cached;
  const load = /^data:/i.test(url)
    ? Promise.resolve(decodeDataUrl(url))
    : fetch(url)
        .then(async (response) => {
          if (!response.ok) return null;
          return new Uint8Array(await response.arrayBuffer());
        })
        .catch(() => null);
  imageBytes.set(url, load);
  return load;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** The app window's owner: installed once at startup (see `main.tsx`). */
let appOwner: PointerOwner | null = null;

/** Installs the owner for the app window. Idempotent. */
export function installPointerOwner(): void {
  if (appOwner) return;
  appOwner = createPointerOwner(window, (payload) => api.setPointerCursor(payload));
  appOwner.install();
}

/**
 * Resolves the cursor at the resting pointer again, for a state change that
 * replaces the CSS under a pointer that may not move (leaving a tool with Esc,
 * releasing a gesture lock).
 */
export function requestPointerResolve(): void {
  appOwner?.refresh();
}
