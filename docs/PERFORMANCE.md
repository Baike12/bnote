# PERFORMANCE.md — the editing loop is the product

This is a subordinate document of [AGENTS.md](../AGENTS.md). It defines the
performance contract of the notes editor, the instrumentation every developer
uses, and the checklist a performance review applies. When a feature and this
document disagree, performance wins: a note editor that lags has no reason to
exist.

**The contract.** A keystroke in the notes area must produce feedback in the
next frame. The work per keystroke is bounded by the edited range and the
viewport — never by the document length. This holds for a 2,000-line note as
well as for a 20-line one; the user's notes grow, the budget does not.

## 1. Budgets

| Path | Budget | How it is locked |
|---|---|---|
| State update + decoration rebuild per keystroke (900-line doc) | median < 4 ms | `src/editor/perf.gate.test.ts` |
| Full input pipeline (state + DOM sync + measure), viewport-sized doc | median < 4 ms | perf gate + browser measurement |
| Pure cursor move on plain text | no decoration rebuild | `selectionAffectsDecos` gate |
| Per-keystroke full-document scans | **zero** | incremental fields + perf gate (`math.scan` count) |
| Forced layout per keystroke | at most one | comments at `cursor.flush` / `typewriter.measure` |
| Main-thread block | < 50 ms (a long task is a defect, not jitter) | `longtask` records + `key` records |

A measurement that only says "feels fine" is not evidence (AGENTS.md). Use the
protocol in §4.

## 2. Rules for hot-path code

### R1 — Per-keystroke work is O(change) or O(viewport), never O(document)

The editor document is a new `Text` generation on every keystroke, so a
`WeakMap<Text, …>` cache is a cache **per keystroke**, not per file. A full
scan behind such a cache is O(document) per keystroke.

Correct pattern — a state field that maps its value through the transaction and
only recomputes when its own invalidation rule says so:

- `mathRegionsField` (`src/editor/context.ts`): re-scans only when the changed
  text or a delimiter's neighbour class can change pairing — `$`, `\`, a
  newline, a space/digit typed against a `$`, a blankness flip, or an edit
  inside a display block that already has a blank line (environment tokens).
  An unclosed block's `to` is its body end and grows with the text.
- `calloutRegionsField` (`src/editor/callout.ts`): re-scans only on `:`, a
  newline, a fence/math delimiter, an edit on a line whose text starts with
  `:::` or matches a fence line, or a change in the display-math **line
  spans** (the scan reads them to skip markers inside math); otherwise map the
  regions. An unclosed callout's `to` is the document end.
- Block statics (`src/editor/livePreview.ts`): re-walk the syntax tree only on
  block-construct characters (`` ` ~ * _ - ``), a newline, or an edit at a
  line start; otherwise map the intervals. Callout edges are **not** static —
  `buildBlockDecos` derives them from `calloutRegions(state)`, so a title edit
  cannot leave a stale widget.
- Heading numbering (`src/editor/numbering.ts`): `numberingMayChange` skips the
  scan unless `#`, `:`, a newline, or a line-start edit can change a number.

When you add a new document-wide model, add it as a field with the same shape:
`create` scans once, `update` maps, an explicit `mayAffect…` predicate decides
when to re-scan. Do not add a `WeakMap<Text, …>` full scan to an update path.

A key typed **immediately next to a `$`** may re-scan once: whether that `$`
is an opener or a closer is not decidable from one neighbour, and a wrong
answer would leave stale regions. This is the only ordinary-looking key that
scans; the gate measures it (1.61 ms for 1200 formulas) and every other
character maps.

### R2 — No forced layout in an update listener

`coordsAtPos`, `getBoundingClientRect`, `scrollTop`, `offsetHeight` and
`getComputedStyle` synchronously flush style/layout. Reading one of them inside
`update()` or an update listener turns every keystroke into a full layout round.

The editor has exactly two forced-layout sites, each with a documented reason
and a perf span:

- `cursor.flush` (`setup.ts`): vim's block cursor and insert-mode anchor need
  one measure inside the key task; gated by `vimCursorNeedsFlush`.
- `typewriter.measure` (`typewriter.ts`): the centering scroll goes through
  `requestMeasure`, one read per update.

Do not add a third. Reuse these two: a new feature that needs cursor geometry
reads it from the measure phase, not from its own listener.

### R3 — Do not render expensive DOM on the keystroke path

KaTeX is ~1–5 ms for typical formulas and grows with the source. It runs only
on a cache miss (`renderMathHtml`), and the cache key is the exact source. A new
widget must have a cheap `eq()` so scrolling and cursor moves reuse it, and a
heavy renderer must be cached by its inputs.

### R4 — One update cycle per interaction

A plugin that dispatches a follow-up transaction costs two full update cycles
(every plugin, every decoration, every measure). Prefer a state field that
computes from the transaction it already receives (this is why block math is a
field, not a plugin→effect→dispatch round trip). Synchronous follow-up
dispatches in an update listener are forbidden (CM throws); queue them in a
microtask **and** make them rare.

### R5 — Side work is debounced and off the key path

File writes (`save.note`), LSP sync, daily-note sync, footprint aggregation and
IME switching are background legs. They may start from a transaction, but the
keystroke must not await them. Every async result re-validates its target
(view connected, current file still the same) before writing.

### R6 — Instrument what you add

A new hot phase gets `perfStart()` / `perfEnd(start, "area.phase", fields,
v1, v2, v3)` from `src/perf/trace.ts`, where `fields` is a module-level
`perfFields("name", …)` constant. The values are passed positionally: the data
object is built only when the span crosses the record threshold. Span names
follow `area.phase`: `math.scan`, `callout.scan`, `livePreview.inline`,
`livePreview.statics`, `livePreview.blockDecos`, `emphasis.marks`,
`latex.bracketColors`, `latex.cursorBrackets`, `numbering.scan`,
`katex.render`, `cursor.flush`, `typewriter.measure`, `daily.intents`,
`ime.switch`, `save.note`.

The cost of a span when tracing is off is one boolean check; when `slow` (the
default) it is two `performance.now()` calls and one Map lookup, with no
allocation on a fast span. Never put a `JSON.stringify`, a closure or an
object literal on this path (the object literal would be allocated before
`perfEnd` can decide not to record it).

### R7 — Gates

A hot-path change is not done without a test and a measurement:

- behavior: `*.test.ts` next to the module;
- order of magnitude: extend `src/editor/perf.gate.test.ts` when the change
  touches a per-keystroke path;
- geometry/feel: browser measurement against `localhost:1430` (DEBUG.md), with
  before/after numbers in the same run and the same document;
- a full-document scan must be proven absent: assert the `math.scan` /
  `callout.scan` span count stays 0 across ordinary keystrokes.

## 3. The instrumentation

`src/perf/trace.ts` is the core. Levels:

- `slow` (default, always on): records spans ≥ 25 ms, keys with
  keydown→paint ≥ 50 ms, and browser long tasks. This is the post-hoc evidence
  when a freeze is reported.
- `full`: records every span and every key for a bounded window; started by
  the command palette command **性能:开始详细追踪 2 分钟** or
  `window.__bnotePerf.start(seconds)`.
- `off`: no clocks on the hot path.

`src/perf/editorProbe.ts` measures the number the user feels: a capture-phase
`keydown` → the first frame presented after the update. Its `data` carries
`updateMs` (the state/plugin part), the document size, IME composition state,
and `recent` spans filtered to **this key's** clock window.

`src/perf/sink.ts` appends the records to
`~/.bnote/perf/editor-YYYY-MM-DD.jsonl` in 1.5 s batches, off the key
path. A missing or read-only vault disables persistence with one warning; the
in-memory ring still serves `window.__bnotePerf.report()`.

### The record format

```jsonc
{ "kind": "key", "name": "a", "ms": 212.4,
  "data": { "updateMs": 3.1, "docLines": 900, "docBytes": 54000,
            "composing": false, "transactions": 1 },
  "recent": [ { "name": "math.scan", "start": 123.4, "ms": 180.2 } ] }
```

`ms` ≈ `updateMs` + layout + paint + any main-thread block. If `updateMs` is
small but `ms` is large, the block is outside the update: IME/TIS, layout, or
paint. `recent` names the last instrumented phases; a slow unaccounted gap is a
missing span (add it in the same change).

## 4. Profiling protocol (deterministic)

1. Reproduce with the **same document** and the **same keys** before and after.
2. Start full tracing: command palette → 性能:开始详细追踪 2 分钟, reproduce the
   lag, then 性能:停止追踪并打印汇总.
3. Read the newest JSONL: `pnpm perf:report` (default `~/.bnote`) or
   `node scripts/perf-report.mjs --home /path/to/home --last 200`.
4. Attribute: sort keys by `ms`; compare with `updateMs`; read `recent`. A slow
   `math.scan` / `callout.scan` means a full-document scan is back. A slow
   `katex.render` means an un-cached formula. A small `updateMs` with a large
   `ms` and an `ime.switch` span means the input-source switch.
5. Fix the model (AGENTS.md: never patch the symptom), then re-run the same
   protocol and put both numbers in the commit message / summary.

For the browser loop, the harness (`harness.html`) uses the same editor
extensions, so its `window.__perfHooks` + `__bnotePerf` (when installed) expose
the same spans without the native IME leg.

## 5. Performance review checklist

Run this against every diff that touches `src/editor`, `src/daily`,
`src/footprint`, or an update listener:

- [ ] Does any new code call `doc.toString()`, `doc.iterLines()`, or iterate the
      whole syntax tree from an update/input path?
- [ ] Is a new full-document cache keyed by `Text`/`EditorState`? Replace it
      with a state field + mapping + explicit invalidation (R1).
- [ ] Does a new update listener run on every doc change? What does it compute,
      and what is its gate?
- [ ] Any layout read (`coordsAtPos`, rect, scroll) in an update path (R2)?
- [ ] Any new `dispatch` from a plugin/update listener (R4)?
- [ ] Any `await`/IPC/file write on the key path (R5)?
- [ ] Does the new widget have a cheap `eq()` and a cached expensive render
      (R3)?
- [ ] New hot phase instrumented with a span (R6)?
- [ ] Behavior test + perf-gate extension + browser before/after (R7)?
- [ ] `pnpm gate` green; Rust paths also `cargo check` / `cargo test --lib`.

## 6. Known native leg: IME switching

`imeSwitch` keeps the writing source (Sogou) active across vim normal/visual
mode and the `/` skill picker; those states route their plain keys through
native raw capture as synthetic DOM events (see the end of this section). The
input source only switches for genuinely different scopes (modal ASCII fields,
insert inside formulas/code, Chinese writing fields). The select is a Carbon TIS call that
HIToolbox only allows on a main queue — and the app's own main thread is the
UI thread, so running it there froze the whole app per switch. Real `~/.bnote/perf`
traces (2026-11-12, one writing session) show the cost that used to land on the
UI thread directly:

| target state | `tisMs` | what it is |
|---|---|---|
| same source used within 5 s | p50 4.6 ms | TIS bookkeeping only |
| idle 5–120 s | p50 8.7 ms, max 53 ms | the input method waking up |
| idle > 2 min | p50 52.6 ms, max 166 ms | a third-party IME being activated (`Sogou`) |
| 2026-11-12 real session (14 switches) | 3.5–103.9 ms, median ~30 ms | mix of the rows above |

**Since the helper daemon (`src-tauri/src/ime_daemon.rs`), the TIS select
itself runs off the app's main thread.** TIS runs in a helper process — this
binary re-executed with `--ime-helper` (no Tauri, no windows, steals no focus),
long lived, one JSON line per request over stdin/stdout:

- `set_input_source` / `get_current_input_source` / `list_input_sources` write
  one pipe line and read the answer. A real switch is **one command**: the
  app's input context gets the target source first, then the helper selects the
  same source for the system. Two commands left a window in which the context
  and the menu bar could disagree. The AppKit context hand-off still runs on
  the main thread and its property transition can cost 5–25 ms in real traces
  (`contextMs`; when the context already reads the target the write is skipped
  and costs microseconds).
- The helper keeps the TIS reference cache and the one-time initialization warm
  across switches (`imeWarmUp` still triggers them at startup, now inside the
  helper).
- A request that fails or exceeds the 5 s timeout discards the helper; the
  next request spawns a fresh one. Errors reach the caller — the IME follow
  retries on the next transition, nothing fails silently.
- `tests/ime_daemon.rs` drives the real helper process end-to-end (no-op
  operations only, so the user's input method is never changed) and gates the
  steady-state round trip.
- The web input context follows the switch: the context keeps the input method
  session it was typing with, and a select made in another process does not
  propagate into that session (the menu bar follows the system-wide
  notification, WebKit does not). `set_input_source` therefore updates the
  app's own `NSTextInputContext.selectedKeyboardInputSource` **before** the
  helper changes the system source. At that point the property still names the
  old source, so AppKit observes a real transition. Updating it after the
  helper was too late: AppKit had already mirrored the system value, making
  the context write a no-op and leaving the WebView typing with the old IME.
- **The system source follows only a confirmed context.** When the hand-off
  returns `None` (no first responder yet) or `Some(false)` (the transition did
  not stick), the command does not call the helper: the menu bar stays on the
  previous source, the intent stays pending, and a one-shot AppKit window-update
  observer retries context-then-system together as soon as a context exists.
  This is the model fix for the old half-switched state ("menu bar changed,
  notes did not"): producing that state is now impossible on the
  missing-context path, instead of being repaired afterwards.
- The normal path does **not** call `deactivate`/`activate`. That sequence
  tears down the active text session and blocks the next key while the input
  method reconnects. It is recovery-only: a retry after a present context
  refused the property transition and already reads the target (the
  stale-session case). A context miss never moved the system source, so no
  WebView session can be stale: its context-ready retry is an ordinary
  property write. A successful property transition never pays that cost.
- **The system source and the context are two authorities.** "Already active"
  from the helper says nothing about the context: when the switch runs before
  the web view is the window's first responder (the window is still
  activating), the hand-off has no context and returns `None`. The system
  source then stays on the previous source as well — the menu bar must not
  advertise a switch the WebView did not take. A watcher registered only while
  the intent is pending checks the next AppKit window update; when a context
  exists it emits one context-ready event, the focused editor validates that it
  still owns focus, and both halves move together. The old failure mode (the
  system source moved while the WebView kept typing with the old IME) is
  therefore not produced at all.
  - Measured in the 2026-11-16 trace: five `ctx = 0` switches with
    `contextMs ≤ 0.01 ms` — the context was absent, not disagreeing (the
    three AppKit calls cannot finish that fast).
  - The backend retains a missed hand-off as `{ generation, target }`. An
    older request that settles late cannot clear a newer intent.
  - The intent is retried by the next AppKit window update that exposes a
    context, not by a 50/120/240/480 ms timer. A timer can start a destructive
    transition exactly when the user types the first character.
  - The front end sends the intent only. The backend performs the context
    hand-off first, then the helper updates the system source; on a helper
    failure the previous context source is restored when possible.

`SetImeOutcome` returns both legs, and the span carries them:

| field | meaning | a large value means |
|---|---|---|
| `tisMs` | inside `TISSelectInputSource` (helper process); 0 when the select was deferred | the input method was cold — visible only as hand-over time now, not as a UI freeze |
| `contextMs` | main-thread `selectedKeyboardInputSource` hand-off (rare recovery rebuild included) | the context transition is touching the keystroke budget |
| `ctx` | 1 = context accepted the target, 0 = the context transition failed, -1 = no context existed | a `0` is a real mismatch; `-1` means the system select was deferred to the context-ready watcher |
| `contextSource` | the source the app context reported afterwards (diagnostic) | mirrors the system change even for a stale session — absence proves "no context", not the session identity |
| `ms - tisMs - contextMs` | IPC + pipe + the front end's own task boundary | the bridge, not the IME |

Two things this leg deliberately does **not** do:

- **No verification chain.** The macOS 26 race it used to retry for ("menu bar
  switched, the app still types latin") is invisible to
  `TISCopyCurrentKeyboardInputSource` — the system already reports the new
  source — so the check could never detect it, while it added two more
  main-thread TIS calls at +120 ms and +240 ms (on the user's next characters)
  and ended in a `macism` CLI fallback that steals focus.
- **No extra macrotask.** A `queueMicrotask` collapses synchronous flips and
  starts the context-first request before the next input event. Waiting for a
  `setTimeout(0)` only widened the window in which Vim was already in insert
  mode while WebKit had not prepared its input context.
- **Latest intent wins; commands overlap without a front-end queue.** The
  helper select can take tens of milliseconds. Holding a newer intent behind
  that older round trip left the next key with the old IME (the normal-mode
  and skill-picker stutter). Every `set_input_source` stamps a generation in
  the backend coordinator; before the main-thread context write and again
  under the system-select lock, a stale command checks `intent_is_current`
  and skips its expensive step, so a newer intent's context hand-off starts
  immediately and a late old command cannot overwrite it. The picker's
  return-to-Chinese scope runs from a layout effect so the key/click that
  closes the picker issues the new intent in the same task.
- **Plain keys wait for the transition instead of entering the old IME
  (`src-tauri/src/ime_keys.rs`).** The switch crosses IPC and the main-thread
  context hand-off, so a key pressed immediately after a source-changing event
  could reach AppKit before the WebView's input context had changed and be
  consumed by the old input method. A local `NSEvent` monitor holds plain key
  events (Command chords pass through so menu equivalents and clipboard stay
  live) while an intent generation is armed. The main-thread hand-off flushes
  the held keys in order as soon as the context reports the target — before the
  helper leg updates the menu bar, because typing readiness is the context.
  A missed or failed intent releases its held keys, and a newer generation
  keeps the queue armed for its own hand-off. A redundant forced focus/click
  (the target system source is already active) is probed through the helper
  before arming, and the main-thread hand-off arms only for a real context
  write; otherwise the gate would hold the first typed keys behind the main
  thread's streaming event queue (measured 144–284 ms during long turns on
  2026-12-23). The composer's pointerdown check reads the current source and
  sends no command when it already matches, and the composer is wired to
  `editorPerfProbe` so key latency there reaches the perf log.
- **Normal/visual vim mode and the skill picker never switch the source at all
  (`src-tauri/src/ime_keys.rs`, `src/editor/imeSwitch.ts`).** Real traces after
  the key gate (2026-12-17, 11:39–11:45) still showed 26–34 ms on every
  normal → insert and skill-pick → typing transition: `contextMs` 1.6–21 ms plus
  the AppKit/Sogou activation gap, while the helper `tisMs` itself was only
  0.35–0.74 ms. Activating a CJK source is inherently slow on the main thread,
  so hiding it behind a key gate still turns into held first-key latency.
  The front-end resolver now keeps `insertSource` (Chinese) active in normal,
  visual and picker states and turns on native **raw key capture** instead:
  the same local monitor consumes plain key-downs for the main window before
  AppKit/IME dispatch and forwards `{key, modifiers, repeat}` to
  `window.__bnoteNativeKey` on the main webview. The page dispatches a
  synthetic DOM `KeyboardEvent` on the focused element, so the real vim engine
  and composer routing run unchanged; printable characters no handler took go
  through `execCommand("insertText")` (or `setRangeText` for line inputs).
  Focus changes (vim prompt input, modal, another surface) turn capture off via
  `set_ime_key_capture`. Capture routes ahead of the armed gate (`KeyRoute::
  Forward`), so even a background focus switch cannot add latency to a captured
  normal-mode key. Entering insert or picking a skill only toggles capture off;
  the writing source is already active and the first typed character reaches
  Sogou with no AppKit transition. Ctrl+Space (manual source switch) and Command
  chords stay native.

## 7. Where the hot path lives (map)

| Concern | Module |
|---|---|
| Extension assembly / update listeners | `src/editor/setup.ts` |
| Inline + block decorations | `src/editor/livePreview.ts` |
| Math pairing (incremental field) | `src/editor/context.ts`, `src/editor/mathScan.ts` |
| Callout pairing (incremental field) | `src/editor/callout.ts` |
| Bracket colors / cursor brackets | `src/editor/snippets/brackets.ts` |
| KaTeX widgets | `src/editor/widgets.ts` |
| IME follow | `src/editor/imeSwitch.ts`, `src-tauri/src/commands/ime.rs`, `src-tauri/src/ime_keys.rs` |
| Typewriter measure | `src/editor/typewriter.ts` |
| Vim cursor flush | `src/editor/vim/cursorFlush.ts` (`vimCursorFlushExtension`, shared by the notes editor and the agent composer) |
| Heading renumbering | `src/editor/numbering.ts` |
| Perf core / probe / sink | `src/perf/` |
