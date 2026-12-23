import { EditorView } from "@codemirror/view";
import type { Extension, EditorState } from "@codemirror/state";
import { currentVimMode } from "./vim/vim";
import { focusedVimSurface, surfaceVimEnabled } from "./vim/surfaces";
import { caretInMathBody, insideFencedCode, mathRegions } from "./context";
import { getView } from "./api";
import { api } from "@/lib/tauri";
import { useAppStore, type ModalKind, type Settings } from "@/state/appStore";
import { perfEnd, perfFields, perfStart } from "@/perf/trace";

/**
 * IME follow: switch the macOS input source on vim mode changes —
 * insert → Chinese, normal/visual → English — without leaving insert-time
 * typing on the critical path. The switch itself runs in a helper process
 * (ime_daemon.rs: TIS asserts Apple's main queue, which in this process is
 * the UI thread, so the select is moved out of the process entirely — measured
 * 0.01 ms per round trip) and is skipped entirely when the requested source is
 * already active.
 *
 * The out-of-process architecture has a second half: the web view's input
 * method session keeps the source it was typing with — a select made in
 * another process reaches the menu bar but not that session. `set_input_source`
 * therefore carries both halves in one round trip, in the only useful order:
 * the app's main thread first hands the source to its own input context, then
 * the helper selects the system source. The context is the authority for
 * typing and is ready before the menu bar can advertise the change. The
 * backend keeps a missed context as a generation-stamped pending intent; the
 * first AppKit window update that exposes a real context asks the focused
 * editor to settle it, without a timer that can race the first typed character.
 *
 * Since activating a CJK source costs 20–35 ms on this machine, the source is
 * kept on the writing source across the two transitions the user types through:
 * normal/visual vim mode and the `/` skill picker. In those states native raw
 * key capture (src-tauri/src/ime_keys.rs) consumes plain keys before AppKit/IME
 * dispatch and forwards them to the page as synthetic DOM keyboard events; the
 * page handles them with the real vim engine / composer key routing. Entering
 * insert or picking a skill therefore changes capture, never the input source,
 * so the first typed character is not held behind an AppKit transition.
 *
 * "The system source did not change" does not mean "the context is right":
 * after one hand-off that ran with no context (the window was still
 * activating), WebKit keeps the old IME while the menu bar already shows the
 * target, and every normal-mode key then pays that IME's keystroke round trip
 * — the lag one feels on j/k, invisible to the JS key probe because it happens
 * before the DOM keydown. The backend owns that state: the pending intent is
 * generation-stamped, an older completion cannot clear a newer request, and a
 * context-ready event retries it while the editor still owns focus.
 *
 * Mirrors the behavior of the user's patched obsidian-vim-input-auto-switch:
 * entering insert inside a math region keeps the English source (formulas are
 * ASCII, the IME would only get in the way).
 *
 * TIS selection is system-global, so every forced switch is scoped to bnote:
 * the source active before bnote's first forced switch of a focus session is
 * remembered (`baseline`) and restored as soon as the window loses focus, and
 * re-applied (with a fresh baseline) when it regains focus. ASCII-search
 * modals (quick switcher / quick add pick stage) route their switches through
 * the same scope via imeApply()/imeSyncToEditor().
 */

/** What bnote currently wants active — editor vim mode or an open modal. */
let desired: string | null = null;
/** Source active before bnote's first forced switch of this focus session. */
let baseline: string | null = null;
/** True while bnote is unfocused and baseline has been handed back. */
let suspended = false;
/** Whether bnote really forced the input source during this focus session —
 *  blur uses it to decide whether to hand the source back (a deferred intent
 *  that has not been sent out does not count as "switched"). */
let forcedThisSession = false;
/** Focus-session counter — invalidates in-flight baseline captures. */
let focusSeq = 0;

/** Latest intent wins across overlapping commands. The backend gives every
 *  set_input_source a generation and fences the expensive steps (the
 *  main-thread context write and the helper system select) on it, so a newer
 *  intent must be sent immediately instead of waiting behind an older command
 *  whose helper select alone can take tens of milliseconds. */
let launchScheduled = false;
let launchHandback = false;
/** Focus session whose baseline capture is already in flight (one helper read per session). */
let baselineCapture = -1;
/** Last capture state handed to the native key monitor; null = unknown/retry. */
let nativeCapture: boolean | null = null;

/** Updates the native raw-key capture flag. The command is a cheap atomic
 *  toggle; the monitor reads it before the next key event. */
function setNativeCapture(enabled: boolean): void {
  if (nativeCapture === enabled) return;
  nativeCapture = enabled;
  void api.setImeKeyCapture(enabled).catch((error) => {
    console.warn("[bnote] set IME key capture failed", error);
    if (nativeCapture === enabled) nativeCapture = null;
  });
}

/** One-shot timer that re-checks the input source after the focus settles (see scheduleFocusVerify). */
let focusVerifyTimer: ReturnType<typeof setTimeout> | null = null;
/** Check generation: a new intent / leaving the field / handing the source back all invalidate the in-flight check callback. */
let focusVerifySeq = 0;
/** A run loop separates the completed focus switch from the context input source restore, so 120ms is enough to settle. */
const FOCUS_VERIFY_DELAY_MS = 120;

function cancelFocusVerify(): void {
  focusVerifySeq++;
  if (focusVerifyTimer !== null) {
    clearTimeout(focusVerifyTimer);
    focusVerifyTimer = null;
  }
}

/** Collapses flips that happen in the same JavaScript task, then launches
 *  before the next input event. The helper keeps TIS off the app's main
 *  thread, so waiting for a macrotask only widened the window in which the
 *  editor was insert but its WebView input context had not been prepared. */
function scheduleLaunch(): void {
  if (launchScheduled) return;
  launchScheduled = true;
  queueMicrotask(() => {
    launchScheduled = false;
    const target = desired;
    const handback = launchHandback;
    launchHandback = false;
    if (target === null || (suspended && !handback)) return;
    launchSwitch(target, handback);
  });
}

/* The span's own `ms` is the whole round trip: IPC plus the context-first
 * AppKit hand-off and the backend's system TIS call. The backend returns both
 * legs (`tisMs`, `contextMs`); the remainder is the bridge. `ctx` is 1 when
 * the app context accepted the source, 0 when the transition failed, and -1
 * when no context existed yet. `switched` tells whether the system source
 * moved; a miss leaves it unchanged (deferred), so the menu bar never
 * advertises a switch the WebView did not take. */
const IME_FIELDS = perfFields("tisMs", "ctxMs", "ctx", "switched");
const IME_FAILED_FIELDS = perfFields("target");

function launchSwitch(target: string, handback = false): void {
  if (!handback) forcedThisSession = true;
  const seq = focusSeq;
  // End-to-end cost of the switch: IPC + the main-thread context hand-off +
  // the helper's system select. The context comes first, so the next key can
  // never arrive while the WebView still has the previous session.
  const t = perfStart();
  if (!handback && baseline === null && baselineCapture !== seq) {
    baselineCapture = seq;
    void api
      .getCurrentInputSource()
      .then((id) => {
        if (baselineCapture === seq) baselineCapture = -1;
        if (seq === focusSeq && id !== target) baseline = id;
      })
      .catch(() => {
        if (baselineCapture === seq) baselineCapture = -1;
      });
  }
  // Fire-and-forget: one command carries both halves in context-first order —
  // the main thread prepares WebKit's input context, then the helper updates
  // the system source. Overlapping sends are safe: the backend stamps each
  // intent with a generation and skips the stale intent's main-thread write
  // and helper select, so the latest intent's context hand-off never waits
  // behind an older system select.
  void api
    .setInputSource(target)
    .then((outcome) => {
      const ctx = outcome.contextApplied === null ? -1 : Number(outcome.contextApplied);
      perfEnd(t, "ime.switch", IME_FIELDS, outcome.tisMs, outcome.contextMs, ctx, outcome.switched);
      if (outcome.contextApplied === false) {
        // The context rejected the source. The backend keeps the intent pending
        // for the next context-ready update; the source it reports is the one
        // detail the Rust log lacks.
        console.warn("[bnote] input context hand-off missed", target, outcome.contextSource);
      }
      // `contextApplied === null` means "no input context at that instant"
      // (the window was still activating) or a superseded command. The
      // backend keeps the live intent pending until the native context-ready
      // watcher proves a context exists.
    })
    .catch((e) => {
      console.warn("[bnote] set input source failed", e);
      // Clear the intent when it is still the current one so the next editor
      // update or focus reconcile retries it; a newer intent stays untouched.
      if (desired === target) desired = null;
      perfEnd(t, "ime.switch", IME_FAILED_FIELDS, target);
    });
}

function requestTarget(target: string, force: boolean): void {
  const { settings } = useAppStore.getState();
  if (!settings.ime.enabled) return;
  if (!force && desired === target && !suspended) return;
  cancelFocusVerify();
  desired = target;
  launchHandback = false;
  suspended = false;
  scheduleLaunch();
}

/**
 * Force a target input source, remembering what to restore on window blur.
 * No-op when `target` is already what bnote wants (unless suspended by blur).
 */
export function imeApply(target: string): void {
  requestTarget(target, false);
}

/**
 * A Chinese writing field (annotation card / agent dialog) gained focus: switch
 * straight to the insert source. These fields only take Chinese, so focus is
 * the intent; the editor's vim mode does not take part.
 *
 * `force` = the user explicitly entered the field (mouse click / keyboard
 * focus): after switching back to English with Ctrl+Space inside the field,
 * clicking back in leaves `desired` still on Chinese and the ordinary dedup
 * considers it "already Chinese" and does nothing. The forced path bypasses
 * that dedup and re-sends the intent once; on the Rust side `tis::select` is a
 * cheap no-op for "already on the target source" and does not retrigger the
 * CJK verification chain.
 */
export function imeOnChineseFocus(force = false): void {
  const { settings } = useAppStore.getState();
  if (!settings.ime.enabled || !settings.ime.chineseFields) return;
  setNativeCapture(false);
  if (!force) {
    imeApply(settings.ime.insertSource);
    return;
  }
  // The latest explicit focus intent supersedes any older in-flight command.
  requestTarget(settings.ime.insertSource, true);
  scheduleFocusVerify(settings.ime.insertSource);
}

/**
 * The `/` picker types ASCII skill names while the composer is a Chinese
 * writing field. Instead of switching the system source to English and back
 * (two slow AppKit transitions around a single pick), native raw capture routes
 * the picker's keys to the page as ASCII DOM events while the writing source
 * stays active. Closing the picker only turns capture off.
 */
let skillSearch = false;

export function imeBeginSkillSearch(): void {
  if (skillSearch) return;
  skillSearch = true;
  const { settings, modal } = useAppStore.getState();
  if (!settings.ime.enabled) return;
  // Keep the writing source active: the picker's ASCII keys go through native
  // raw capture, so opening it needs no switch and picking a skill leaves the
  // box already on the source the next Chinese character needs.
  const policy = imePolicy(settings, modal);
  setNativeCapture(policy.capture);
  if (policy.target) requestTarget(policy.target, false);
}

export function imeEndSkillSearch(): void {
  if (!skillSearch) return;
  skillSearch = false;
  // The writing source never left; syncing (without forcing) turns capture
  // off and only re-requests a source if the context genuinely needs another.
  imeSyncToEditor(false);
}

/** The picker owns the input source right now (the composer's focus handler
 *  and the window-focus reconcile must not take it back to Chinese). */
export function skillSearchActive(): boolean {
  return skillSearch;
}

/**
 * The agent composer gained focus (click, shortcut, programmatic focus).
 *
 * With vim on the composer is a vim surface like the note editor: the mode,
 * read from the focused surface, decides (insert → Chinese, normal/visual →
 * English). With vim off it is the plain Chinese writing field it always was,
 * and the forced path re-sends the intent (the dedup would otherwise treat a
 * second click as "already Chinese" after the user switched to English inside
 * the box). While the `/` picker is open the box wants English instead
 * (`imeBeginSkillSearch`).
 */
export function imeOnComposerFocus(force = false): void {
  if (skillSearch) {
    // The picker owns the box and capture; a focus event arriving after the
    // shortcut opened it must neither echo a source command nor override the
    // picker's capture state.
    imeSyncToEditor(false);
    return;
  }
  if (useAppStore.getState().settings.vim) {
    imeSyncToEditor(force);
    return;
  }
  imeOnChineseFocus(force);
}

/**
 * A press inside the already-focused composer: re-assert the mode only when
 * the user changed the input source by hand since the last intent. The forced
 * path exists for that hand switch (Ctrl+Space), not for every caret
 * placement: sending a switch command on every click made the native key gate
 * hold the next keystrokes behind the main thread's streaming event queue.
 * Reading the system source first turns an ordinary click into no IPC at all.
 */
export function imeOnComposerPointerDown(): void {
  if (skillSearch) {
    imeSyncToEditor(false);
    return;
  }
  const { settings, modal } = useAppStore.getState();
  if (!settings.ime.enabled) return;
  let target: string | null;
  if (settings.vim) {
    target = imePolicy(settings, modal).target;
  } else {
    if (!settings.ime.chineseFields) return;
    target = settings.ime.insertSource;
  }
  if (!target) return;
  const wanted = target;
  const seq = focusVerifySeq;
  const desiredBefore = desired;
  void api
    .getCurrentInputSource()
    .then((current) => {
      if (seq !== focusVerifySeq || desired !== desiredBefore) return;
      if (skillSearch || current === wanted) return;
      imeOnComposerFocus(true);
    })
    .catch(() => {});
}

/**
 * Re-checks the system input source once the focus has settled.
 *
 * With "remember input source per context" enabled
 * (`TextInputGlobalPropertyPerContextInput = 1`), AppKit restores the input
 * source remembered for the context once a new text context becomes active.
 * A switch that happens during the focus change is overwritten by that
 * restore — the visible symptom is the Sogou icon flashing and English coming
 * back. Reading the system source once after the focus settles and re-sending
 * it when it disagrees with the intent fixes that (one re-send only, no
 * loop); leaving the field or changing the intent in the meantime voids the
 * check automatically.
 */
function scheduleFocusVerify(target: string): void {
  cancelFocusVerify();
  const seq = focusVerifySeq;
  focusVerifyTimer = setTimeout(() => {
    focusVerifyTimer = null;
    if (seq !== focusVerifySeq) return;
    // The picker took the intent over while the timer ran: its own begin call
    // decides the source, a stale Chinese re-send must not override it.
    if (skillSearch) return;
    const { settings } = useAppStore.getState();
    if (!settings.ime.enabled || !settings.ime.chineseFields) return;
    if (desired !== target || suspended || !focusInChineseField()) return;
    void api
      .getCurrentInputSource()
      .then((current) => {
        if (seq !== focusVerifySeq) return;
        if (desired !== target || suspended || !focusInChineseField()) return;
        if (current === target) return;
        desired = target;
        scheduleLaunch();
      })
      .catch(() => {});
  }, FOCUS_VERIFY_DELAY_MS);
}

/**
 * A temporary Chinese input scope: the lifetime of one popup (quick todo).
 *
 * On open, **read the user's current input source first, then switch to
 * Chinese** — switching first and reading later would mistake the Chinese
 * source for "the original one". On close the original source is handed back
 * through the single intent channel (the newer intent supersedes the in-flight
 * Chinese switch, so there is never a "hand-back followed by a late switch
 * back to Chinese"). If the popup closes before the capture
 * returns, that capture finishes the teardown itself and leaves no half state
 * behind.
 */
interface TransientScope {
  /** The source the user had at the moment of opening (null while the capture has not returned). */
  source: string | null;
  /** Closed before the capture returned. */
  closed: boolean;
  /** A Chinese switch intent was really sent — without one there is nothing to "hand back". */
  applied: boolean;
}

let transient: TransientScope | null = null;

export function imeBeginTransientChinese(): void {
  const { settings } = useAppStore.getState();
  if (!settings.ime.enabled || !settings.ime.chineseFields) return;
  if (transient) return; // re-entering the same scope (a re-render) must not overwrite the original source
  const scope: TransientScope = { source: null, closed: false, applied: false };
  transient = scope;
  setNativeCapture(false);
  const start = () => {
    scope.applied = true;
    imeApply(settings.ime.insertSource);
  };
  void api
    .getCurrentInputSource()
    .then((id) => {
      if (transient !== scope) return;
      scope.source = id;
      if (scope.closed) {
        transient = null;
        if (scope.applied) restoreSource(id);
        return;
      }
      start();
    })
    .catch(() => {
      if (transient !== scope || scope.closed) return;
      start();
    });
}

export function imeEndTransientChinese(): void {
  const scope = transient;
  if (!scope) return;
  if (scope.source === null) {
    scope.closed = true; // the capture has not returned: begin's callback finishes the teardown
    return;
  }
  transient = null;
  if (scope.applied) restoreSource(scope.source);
}

/** Hands the user's original source back: through the single intent channel, so an older in-flight switch is superseded by this one. */
function restoreSource(source: string): void {
  cancelFocusVerify();
  desired = source;
  suspended = false;
  launchHandback = true;
  scheduleLaunch();
}

/** Warms up the IME pipeline: enumerates the input sources once in the
 *  background after startup. The first helper request pays process spawn plus
 *  TIS initialization (measured ~170 ms cold on this machine) — paying it at
 *  startup keeps the user's first mode change off that cold path. This call
 *  also fills the helper's input source reference cache, so every later
 *  switch is reduced to "read the current source + select". */
export function imeWarmUp(): void {
  const { settings } = useAppStore.getState();
  if (!settings.ime.enabled) return;
  void api.listInputSources().catch(() => {});
}

/** Drop bnote's forced source and restore what the user had before it. The
 *  hand-back goes through the single intent channel (`restoreSource`), like
 *  every other switch: a rapid field enter/leave burst then collapses into the
 *  one trailing call instead of firing one concurrent restore per event. */
export function imeYield(): void {
  const restore = baseline;
  cancelFocusVerify();
  setNativeCapture(false);
  desired = null;
  suspended = false;
  launchHandback = false;
  forcedThisSession = false;
  transient = null; // control is handed back: no popup's "original source" is remembered any more
  baseline = null; // consumed: handing it back twice would re-send the same source
  baselineCapture = -1;
  if (restore) restoreSource(restore);
}

/**
 * The DOM marker carried by Chinese writing fields (annotation card / agent
 * dialog). When focus lands on a marked element, the input source intent
 * belongs to it: imeSyncToEditor must not overwrite it with the editor
 * context — otherwise, after focusing the agent field and switching to
 * Chinese, a Cmd-Tab away and back makes the window focus switch back to
 * English on the editor's normal mode, and the user types raw ASCII.
 */
const CHINESE_FIELD_ATTR = "data-ime-chinese";

/** The DOM shape of the inputs that own their own text editing. */
interface LineInput extends Element {
  readOnly: boolean;
  disabled: boolean;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  setRangeText(
    replacement: string,
    start?: number,
    end?: number,
    selectionMode?: SelectionMode,
  ): void;
}

function activeElement(): Element | null {
  if (typeof document === "undefined") return null;
  return document.activeElement as Element | null;
}

function isLineInput(active: Element | null): active is LineInput {
  const tag = active?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA";
}

function focusInChineseField(active: Element | null = activeElement()): boolean {
  return typeof active?.hasAttribute === "function" && active.hasAttribute(CHINESE_FIELD_ATTR);
}

/** The editor owns text focus when the active element is inside its editable
 *  content — not the vim dialog input that lives under the same view root. */
function ownsEditorTextFocus(view: EditorView | null, active: Element | null): boolean {
  if (!view || !active || isLineInput(active)) return false;
  return typeof view.contentDOM?.contains === "function" && view.contentDOM.contains(active);
}

/** One resolver for both halves of the input policy: the source the context
 *  wants and whether raw keys must be captured natively. Every caller (update
 *  listener, focus events, modal changes, picker begin/end) reads this same
 *  value, so the source and capture flag cannot disagree. */
export interface ImePolicy {
  target: string | null;
  capture: boolean;
  chineseField: boolean;
}

function imePolicy(settings: Settings, modal: ModalKind): ImePolicy {
  if (!settings.ime.enabled) {
    return { target: null, capture: false, chineseField: false };
  }
  if (modal === "switcher") {
    return { target: settings.ime.normalSource, capture: false, chineseField: false };
  }
  if (modal) {
    // e.g. quick-add naming wants the user's own source
    return { target: null, capture: false, chineseField: false };
  }
  const active = activeElement();
  const focused = focusedVimSurface();
  if (skillSearch) {
    // The picker owns the box: ASCII keys are captured natively and never
    // reach the IME, while the writing source stays active for the next pick.
    return {
      target: settings.ime.insertSource,
      capture: ownsEditorTextFocus(focused, active),
      chineseField: false,
    };
  }
  if (focusInChineseField(active)) {
    // A Chinese writing field owns the source and types through the IME.
    return { target: settings.ime.insertSource, capture: false, chineseField: true };
  }
  // Vim is per surface: the code editor has its own switch (`settings.codeVim`)
  // and may run vim while the notes switch is off (or vice versa).
  if (!vimEnabledFor(settings, focused)) {
    return { target: null, capture: false, chineseField: false };
  }
  if (isLineInput(active)) {
    // Vim dialogs / prompt inputs and ordinary text inputs are ASCII surfaces;
    // they never take raw capture, so the IME and the input element work as
    // usual.
    return { target: settings.ime.normalSource, capture: false, chineseField: false };
  }
  // The vim mode that counts is the one of the editor holding the text focus
  // (notes editor or agent composer). `getView()` is the command target, which
  // stays the notes editor even while the composer is being typed in.
  const view = focused ?? getView();
  if (!view) return { target: null, capture: false, chineseField: false };
  const mode = currentVimMode(view);
  if (!mode) return { target: null, capture: false, chineseField: false };
  if (mode === "insert") {
    const target = insertRegionWantsEnglish(settings, view)
      ? settings.ime.normalSource
      : settings.ime.insertSource;
    return { target, capture: false, chineseField: false };
  }
  // Normal/visual: keep the writing source warm for the next insert entry and
  // route vim commands around the IME. Capture only when this editor really
  // owns text focus; a focused button or another surface must not steal keys.
  return {
    target: settings.ime.insertSource,
    capture: focused !== null && ownsEditorTextFocus(focused, active),
    chineseField: false,
  };
}

/** Whether vim runs on the focused surface: code editor answers through its
 *  own switch, every other surface follows the notes switch. */
function vimEnabledFor(settings: Settings, focused: EditorView | null): boolean {
  return focused ? (surfaceVimEnabled(focused) ?? settings.vim) : settings.vim;
}

/** Switch to whatever the current UI context wants (modal or editor vim mode). */
export function imeSyncToEditor(force = false): void {
  const { settings, modal } = useAppStore.getState();
  if (!settings.ime.enabled) {
    setNativeCapture(false);
    if (desired) imeYield();
    return;
  }
  const policy = imePolicy(settings, modal);
  setNativeCapture(policy.capture);
  if (skillSearch) {
    if (policy.target) requestTarget(policy.target, force);
    return;
  }
  if (policy.chineseField) {
    // The intent belongs to a Chinese writing field: imeOnChineseFocus already
    // switched; in the suspended state (after a blur hand-back) imeApply's
    // dedup lets it through, so the Chinese source is sent once more. Window
    // re-activation goes through here too and needs the same check (the
    // context restore may overwrite the source after activation).
    const target = policy.target ?? settings.ime.insertSource;
    requestTarget(target, force);
    scheduleFocusVerify(target);
    return;
  }
  if (policy.target) requestTarget(policy.target, force);
  else if (desired) imeYield();
}

/**
 * In insert mode, should the caret position "keep English": the next
 * character will be written into a formula (ASCII) or a fenced code block
 * (ASCII). The decision looks at the **body** only: when the caret rests
 * after a formula's closing delimiter or before its opening one, the next
 * character lands outside the formula and the Chinese source applies
 * (see caretInMathBody in context.ts).
 *
 * A pure function (holds no view), shared by the imeDesiredSource and the
 * updateListener paths, and asserted directly by the gates.
 */
export function insertRegionWantsEnglishAt(
  settings: Settings,
  state: EditorState,
  head: number,
): boolean {
  if (settings.ime.mathKeepsEnglish && mathRegions(state).some((r) => caretInMathBody(r, head))) {
    return true;
  }
  if (settings.ime.codeKeepsEnglish && insideFencedCode(state, head)) {
    return true;
  }
  return false;
}

function insertRegionWantsEnglish(settings: Settings, view: EditorView): boolean {
  return insertRegionWantsEnglishAt(settings, view.state, view.state.selection.main.head);
}

/** Window deactivated: hand the user's original source back to the system. */
export function imeOnWindowBlur(): void {
  const restore = forcedThisSession && desired !== null && baseline !== null ? baseline : null;
  focusSeq++;
  cancelFocusVerify();
  setNativeCapture(false);
  forcedThisSession = false;
  baseline = null;
  suspended = true;
  // The hand-back is a new intent like any other: it is sent immediately and
  // supersedes the previous command's stale steps in the backend.
  if (restore !== null) {
    desired = restore;
    launchHandback = true;
    scheduleLaunch();
  }
}

/** The editor became the active text surface. Reconcile even when the target
 *  did not change: the previous native hand-off may have run before this
 *  context existed, and the backend retries that pending intent here. */
export function imeOnEditorFocus(): void {
  imeSyncToEditor(true);
}

/** AppKit exposed the input context after a deferred switch. Retry only when a
 *  text surface still owns focus (the notes editor or the agent composer); a
 *  context created for an overlay must not consume the pending intent. */
export function imeOnContextReady(): void {
  const view = focusedVimSurface() ?? getView();
  const active = typeof document === "undefined" ? null : document.activeElement;
  const { modal } = useAppStore.getState();
  if (
    modal !== null ||
    !view ||
    view.composing ||
    !document.hasFocus() ||
    !active ||
    !view.contentDOM.contains(active)
  ) {
    return;
  }
  imeSyncToEditor(true);
}

/** Window activated: re-apply what bnote wants, with a fresh baseline.
 *  Forcing the request also lets the backend settle an intent that missed the
 *  context while the window was still activating. */
export function imeOnWindowFocus(): void {
  focusSeq++;
  if (suspended) baseline = null; // fresh session after a real blur; duplicate focus events keep it
  imeSyncToEditor(true);
}

/**
 * Every vim surface carries this listener: the notes editors in their base
 * extensions, the agent composer in its own. The target is resolved by the
 * same rule focus and window events use (`imeDesiredSource`, which reads the
 * surface that holds the focus), not from the view that happened to update —
 * otherwise an update of one editor applies its mode to the whole app.
 */
export function imeSwitchExtension(): Extension {
  return EditorView.updateListener.of(() => {
    const { settings, modal } = useAppStore.getState();
    if (!settings.ime.enabled) {
      setNativeCapture(false);
      return;
    }
    if (!vimEnabledFor(settings, focusedVimSurface()) && !skillSearch) {
      setNativeCapture(false);
      return;
    }
    const policy = imePolicy(settings, modal);
    setNativeCapture(policy.capture);
    if (policy.target) imeApply(policy.target);
  });
}

/** A native key forwarded by the capture monitor: dispatch it on the focused
 *  element as a real DOM KeyboardEvent, and let the browser's editing pipeline
 *  have printable characters no handler took (synthetic events have no default
 *  action of their own). */
export interface NativeKeyPayload {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
}

export function dispatchNativeKey(payload: NativeKeyPayload): void {
  const target = activeElement();
  if (!target || typeof target.dispatchEvent !== "function") return;
  const event = new KeyboardEvent("keydown", {
    key: payload.key,
    bubbles: true,
    cancelable: true,
    composed: true,
    shiftKey: payload.shiftKey === true,
    ctrlKey: payload.ctrlKey === true,
    altKey: payload.altKey === true,
    metaKey: payload.metaKey === true,
    repeat: payload.repeat === true,
  });
  target.dispatchEvent(event);
  if (!event.defaultPrevented && !payload.ctrlKey && !payload.altKey && !payload.metaKey) {
    if (payload.key.length === 1) insertPrintable(target, payload.key);
  }
  // A vim command can move focus into its prompt input during the dispatch;
  // reconcile capture/source immediately instead of waiting for a DOM focus
  // event round trip through the next task.
  if (activeElement() !== target) imeSyncToEditor();
}

function insertPrintable(target: Element, text: string): void {
  if (isLineInput(target)) {
    if (target.readOnly || target.disabled) return;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    target.setRangeText(text, start, end, "end");
    target.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  if (typeof document.execCommand === "function") {
    document.execCommand("insertText", false, text);
  }
}

/** The native monitor calls this global by name (see ime_keys.rs). It is a
 *  plain window function because the native side evaluates JS directly on the
 *  page without going through an event emitter. */
function installNativeKeyBridge(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  (window as Window & { __bnoteNativeKey?: typeof dispatchNativeKey }).__bnoteNativeKey =
    dispatchNativeKey;
  // A freshly loaded page starts with capture off: the native flag belongs to
  // the previous page and would otherwise keep consuming keys after a reload.
  setNativeCapture(false);
  if (typeof document.addEventListener !== "function") return;
  // Focus leaving the editor content (a vim dialog input, a modal input, a
  // button or the window body) must turn capture off before the next key.
  document.addEventListener("focusin", () => imeSyncToEditor());
  document.addEventListener("focusout", () => imeSyncToEditor());
}

installNativeKeyBridge();
