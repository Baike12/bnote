# AGENTS.md — bnote agent conventions

The debugging and verification protocol lives in [DEBUG.md](./DEBUG.md); read both before changing code.

## Project Overview

bnote is a local-first Markdown notebook for macOS: a vault is a folder of plain `.md` files, and the app is the editor over it.

- **Frontend:** TypeScript (strict) + React 19 + Vite 8 + CodeMirror 6 + Zustand 5.
- **Backend:** Rust + Tauri 2. Commands live in `src-tauri/src/commands/` and return `CmdResult<T>` (`Result<T, String>`); feature logic lives in `src-tauri/src/{agent,invest,code,remote,lsp,term}/`.
- **What it does:** live-preview Markdown with vim mode, LaTeX snippets and KaTeX math, callouts, daily notes with cross-file todo sync, study mode (PDF/web reading with a study or creative agent), an invest workspace over a local A-share database with its own agent, a code-project pane with LSP, an integrated terminal and the coding agent, remote access driven by the iPhone client, kanban projects, a pomodoro focus mode that takes over the screen, and a drawing canvas.
- **Runtime:** `pnpm dev` serves the app on `localhost:1430`; the Tauri window loads the same URL. In browser mode, `src/dev/browserMode.ts` mocks `window.__TAURI_INTERNALS__` and routes IPC to `src-tauri/src/devbridge.rs` (`127.0.0.1:1439`), which calls the real `#[tauri::command]` implementations.
- **Entry points:** `src/main.tsx` → `src/App.tsx` (startup order: config → settings → focus/remote restore → vault); `src-tauri/src/main.rs` → `src-tauri/src/lib.rs`.
- **Platform:** macOS-first. Window levels, event taps, IME, and the pen cursor are native; they cannot be exercised in a browser.

## Project Structure

```
src/                          frontend
├── main.tsx, App.tsx         entry, app shell, startup order
├── editor/                   CodeMirror core: setup.ts assembles extensions; live preview,
│                             decorations, vim, snippets, math, typewriter, geometry
├── study/                    study mode logic: PDF/web reading, annotations, materials, assistant
│                             transcripts; the three columns are components/study/
├── code/                     code-project pane: file tree, editor, LSP client, git diff, problems, terminal
├── agent/                    agent composer helpers: /skill and @file suggestions, key routing
├── invest/                   invest workspace: layout model, K-line data, staleness, snapshot notes
├── daily/                    daily notes, cross-file todo sync, rollover
├── projects/                 kanban project view
├── footprint/                today's-footprint aggregation into the daily note
├── focus/                    pomodoro timer and screen-lock state (native side: commands/focus.rs)
├── remote/                   the UI's mirror of the remote channel status
├── app/                      app-level actions: open, save, quit, quick add, drawing windows
├── templates/                template expansion for new notes ({{date}}, {{title}})
├── perf/                     performance instrumentation, traces and the load gate
├── commands/                 command registry, key bindings, key regions
├── state/                    app store, settings, config persistence
├── components/               views: app chrome (title bar, status bar, settings, palettes)
│                             plus one folder per domain view (agent, study, code, daily,
│                             projects, focus, invest, pdf); views sit in the
│                             composition layer
├── vault/                    vault MRU and quick switch
├── lib/                      shared helpers and the typed IPC boundary (lib/tauri.ts)
├── dev/                      browser mode and harness hooks
├── styles/                   index.css imports one file per domain (tokens, editor, agent, code…)
├── test/                     integration setup and the fake IPC boundary
└── assets/                   static assets (custom cursors)

src-tauri/src/                Rust backend
├── lib.rs, main.rs           Tauri setup, window creation, command registration
├── state.rs                  AppState: vault, watchers, sessions, LSP managers
├── commands/                 #[tauri::command] surface; mod.rs lists the modules
├── agent/                    providers, sessions, tools, MCP, instruction and skill discovery
├── invest/                   A-share SQLite schema, K-line, quotes, ingest, forecast, backtest
├── code/                     project tree cache, LSP manager, git
├── remote/                   relay WebSocket, end-to-end crypto, the iPhone RPC surface
├── term/                     PTY sessions behind the code pane's terminal
├── daily_sync/               end-to-end-encrypted daily todo sync client
├── lsp/                      shared LSP transport
├── devbridge.rs              HTTP bridge for browser mode (same command implementations)
└── dict.rs, translate.rs     offline dictionary and translation

docs/                       keybinding table (`pnpm docs:keybindings`) and the
                            performance, testing and deployed-check contracts
scripts/                    dev signing, dictionary data, perf report, related tests
```

### Key Concepts

- **Commands, not ad-hoc handlers.** User-visible actions are commands (`src/commands/builtin.ts`, registered in `registry.ts`, bound in `keys.ts`, scoped by key regions). A UI control and its keybinding call the same command, so the palette and rebinding stay honest.
- **Extensions are assembled in one place.** `src/editor/setup.ts` composes the CodeMirror extension tree; settings change behavior through compartments (`vimCompartment`, `typewriterCompartment`, `livePreviewCompartment`), never by rebuilding editor state. The code editor keeps its own compartments (`wrapCompartment` in `code/editor/CodeEditor.tsx`).
- **Agent modes have their own roots.** `coding`, `creative`, `invest` and `study` each read `~/.bnote/agents/<mode>/` (`settings.json`, `AGENTS.md`, `rules/`, `skills/`, `output-styles/`), and `agent.json` may override a mode's root (`agent_roots`). Only coding also reads the code project (its `.agents/settings.json`, `.mcp.json`, instruction hierarchy and `.agents/skills`). Skills are per mode: coding adds each project ancestor's `.agents/skills` and `~/.agents/skills`; creative and study read only their root; invest loads the current instrument's scope bundle through `read_skill` (`~/.bnote/invest/skills/`). Coding, creative and study register `Skill` and `mcp`; invest registers neither. A skill switched off on the settings page is written to `disabledSkills` and is refused everywhere. The skill roots are watched: a skill added or edited on disk refreshes the shared catalog and the model is told the changed names on its next round; a deletion is silent. The agent's home is always `$HOME/.bnote` (or `BNOTE_HOME`; credentials in `agent.json`, transcripts, tasks, plans, project memory and prompt history live there), and each vault's content state lives under `$HOME/.bnote/vaults/<vault key>/`.
- **Instructions are `AGENTS.md`, never `CLAUDE.md`.** Every mode reads its root's `AGENTS.md` (`agent.md` only as the legacy fallback) plus `rules/*.md`; coding additionally walks the repository from the git root down to the project root (`AGENTS.md`, `.agents/AGENTS.md`, `.agents/rules/*.md`, `AGENTS.local.md`). `@import` is expanded depth-first to depth 5, and reading a file under a subdirectory attaches that subdirectory's `AGENTS.md` / `.agents/AGENTS.md`. The session's set travels in a `<system-reminder>` user message built once when the session starts (nested files are appended when read), so it precedes the cached transcript instead of sitting inside the system prompt; an edit to an instruction file is picked up by the next session.
- **Single writer.** Zustand stores (and the Rust `AppState`) own their data. Components subscribe with selectors and do not mirror store state locally; async results must prove they still belong to the current state before writing.
- **Thin Rust surface.** Commands parse and validate input, then call feature modules. Long work (LSP, indexing) runs off the command thread and reports through events.
- **Two debugging loops.** Real backend on `localhost:1430`; deterministic harness at `/harness.html`. See DEBUG.md.

### Important Files

| File | Purpose |
|------|---------|
| `src/main.tsx`, `src/App.tsx` | Frontend entry and startup order (config, vault, focus restore) |
| `src/editor/setup.ts` | The single place where CodeMirror extensions are assembled |
| `src/commands/builtin.ts`, `keys.ts` | Command registry and key bindings |
| `src/state/appStore.ts` | Settings, config snapshot, persistence |
| `src/components/agent/AgentPanel.tsx` | The agent panel: transcript, streaming, session restore |
| `src/lib/tauri.ts` | Typed IPC boundary (`api`, `agentApi`, `focusApi`, ...) |
| `src-tauri/src/agent/{home,instructions,skills}.rs` | Agent home, mode roots, and `AGENTS.md` / skill discovery |
| `src-tauri/src/lib.rs` | Tauri setup and command registration |
| `src-tauri/src/state.rs` | `AppState` shared by every command |
| `src-tauri/src/devbridge.rs` | HTTP bridge used by browser mode; calls the same command implementations |
| `DEBUG.md` | Required debugging and verification protocol |

## Code Quality

Architecture and code must read like poetry — simple, clear, elegant — and be fast, lean, and secure by design.

**A hand-written source file stays under 800 lines.** A file that outgrows it splits along its concerns (a directory module, or hooks beside the component); exempt: test tables, command/registry tables, `lib/tauri.ts`, per-domain styles and `devbridge.rs`, plus code injected as a string (`study/webAnnotationRuntime.ts`). `src/repoFileLength.gate.test.ts` enforces this list.

### TypeScript — five rules

1. **Types at the boundary, no `any`.** `strict`, `noUnusedLocals`, and `noUnusedParameters` are on. Narrow `unknown` at IPC/DOM edges instead of casting; `as` is a last resort and needs a one-line reason. Type exported APIs explicitly; local inference is fine.
2. **Make illegal states unrepresentable.** Use discriminated unions (`{ phase: "idle" } | { phase: "focus"; endsAt: number }`), not parallel booleans that can disagree. Derive values (`remainingMs`) instead of storing a second copy.
3. **No floating promises.** `await` every async call, or `void` it with a stated reason. Every rejection either reaches the user (toast/error state) or is an intentional fallback. Typed linting is not enabled, so this is review-enforced.
4. **Pure logic outside UI glue.** Rules belong in plain modules (`focus/timer.ts`, `code/tree.ts`, `code/image.ts`) covered by vitest; React components and CodeMirror extensions only wire them to the DOM.
5. **One owner per state.** A store or a single module owns each value: no component-level mirrors, no module-level caches that survive HMR without an owner. Async callbacks re-check the reference or version before writing.

### Rust — five rules

1. **Correctness and clarity first.** New code must not `unwrap()`, `expect()`, or `panic!` on paths reachable from user input, disk contents, or IPC; propagate with `?`. Never discard a fallible result with `let _ =` — handle it or log it deliberately.
2. **Indexing and slicing can panic.** Use `get`, `strip_prefix`, and `split_once`; slice user text only on character boundaries. Markdown and PDF parsing code gets extra care.
3. **Errors must cross the IPC boundary.** Every command returns `CmdResult<T>` with a message the UI can act on. A command that fails silently is a bug.
4. **Follow the existing module layout.** One file per logical component; prefer extending an existing file over adding a small one. Feature directories keep their `mod.rs` module list (`commands/`, `agent/`, `invest/`, `code/`, `remote/`, `lsp/`).
5. **Never hold a lock across blocking work or `.await`.** `AppState` mutexes are shared by every command: clone what you need, drop the guard, then do the work.

### Design: SOLID and root-cause fixes

- **S** — one module, one model; one piece of state, one writer.
- **O** — extend through registries, commands, and compartments instead of editing every call site.
- **L** — adapters keep the contract: `devbridge.rs` calls the same command implementations, not a parallel copy.
- **I** — expose only the actions callers need; no god store, no 40-method interface.
- **D** — core logic depends on seams (pure modules, `src/lib/tauri.ts`); platform code sits behind thin adapters.

**Never patch a bug.** Fix the model, not the symptom:

1. **Reproduce and quantify** — a minimal input plus per-frame/per-transaction evidence that names the exact code path.
2. **Explain the root cause** from the data flow, ordering, or geometry model, not from the symptom.
3. **Fix the model** — converge to one source of truth, one writer, an explicit ordering contract. Refactor when that is the honest fix; no special cases, fallbacks, delays, retries, or call-site exceptions.
4. **Prove the class is closed** — answer why the same bug cannot reappear through another entry point. If you cannot, the root cause is still unfound.

## Working With the User

- **Plans are concise and lead with the essentials.** Present the conclusion, key decisions, invariants, boundaries and trade-offs directly; omit padding, restatement and exhaustive detail.
- **Implementation is complete.** Once a plan is agreed, implement its full scope — every phase, edge case, test and gate — rather than a partial or simplified subset unless the user explicitly narrows it.

## Performance Is the Lifeline

bnote's core is **feel**: editing, scrolling, caret movement, and rendering must not jank, and must not race.

- **No jank.** Before touching a hot path (input transactions, decoration rebuilds, `updateListener`, measure cycles, scrolling), count the work per keystroke/frame and the layout reads; prove any O(document length) computation is necessary.
- **No races.** One writer per state (see above). Every async callback (`requestMeasure`, rAF, `setTimeout`, microtasks, IPC, file watcher) must re-validate against current state and drop stale results.
- **Measure, never guess.** Locate performance problems with deterministic measurements (per-frame DOM/layout/caret traces, transaction counts, measure counts). "Feels fine" is not evidence.
- **Keep the budget honest.** `src/editor/perf.gate.test.ts` and `src/code/perf.gate.test.ts` lock the order of magnitude of hot operations. Calibrate budgets from measured medians (~6–10×); update them from measurements, never by guesswork. Perf-sensitive changes get before/after measurement with the same protocol.
- **The full contract is [docs/PERFORMANCE.md](./docs/PERFORMANCE.md).** It defines the per-keystroke budget, the no-O(document) rule, the incremental-field pattern, the instrumentation (`src/perf/`, `~/.bnote/perf/*.jsonl`, `pnpm perf:report`) and the review checklist. The `bnote-performance` skill turns it into a repeatable review pass when the user asks for one.

## Comments

- Explain **why**, not what. If the code already says it, do not repeat it.
- Complex logic needs a comment at the decision point: ordering contracts, single-writer invariants, geometry models, platform workarounds. State the invariant and the failure it prevents.
- Prefer a short comment beside the tricky line over a long block at the top of the file.
- New and edited comments are English (see Language).

## Git

- **Work directly on the `main` branch.** Do not create feature branches for this project.
- **`git commit` and `git push` only when explicitly asked.** Leave changes uncommitted so the user can review them first; only push the branch the user names.
- Use Conventional Commits in English, imperative mood, subject at most 20 words: `feat:`, `fix:`, `refactor:`, `perf:`, `test:`, `docs:`, `build:`, `chore:`.
- One logical change per commit; do not mix refactors with behavior changes.
- Example: `fix: reflow math widgets after font load`.

## Debugging

Read **[DEBUG.md](./DEBUG.md)** before changing behavior; it defines the two loops, the real vault location, and the traps. The rules that must not be broken:

- **Do not build or deploy after a front-end change** unless the user asks. Building is the user's decision.
- **A regression is diagnosed from the code and the history first.** When a feature used to work, a wrong edit is the likely cause: find the root cause in the diff and `git log` before reproducing in a browser. Code and commit evidence is cheap and decisive; the browser only confirms the fix afterwards.
- Verify in the session browser against `localhost:1430`; do not steal focus and do not take full-screen screenshots. DOM assertions and bytes on disk are the source of truth.
- Browser verification uses **browseros**, with one tab group per task and the session handle passed on every call; never start playwright-cli or another browser tool. See DEBUG.md for the harness protocol.
- Native-only behavior (window levels, event taps, IME, native webviews) cannot be proven in a browser; say so and leave it for a deployed check.
- Close the tabs you opened; stop any dev server this session started.

## Test Gate

Run **`pnpm gate`** (= `pnpm lint` + `pnpm typecheck` + `pnpm format:check` + `pnpm test` + `pnpm test:ui`) and make it pass before calling any change done. **`pnpm gate:full`** adds the E2E typecheck, coverage thresholds, perf gates and Rust tests. The full contract, layer boundaries and commands are in **[docs/TESTING.md](./docs/TESTING.md)**.

- **Test root causes, not symptoms.** Put regression tests next to the module as `*.test.ts` (vitest, node environment). Cross-module flows go through the fake IPC boundary as `*.integration.test.ts` (jsdom); see docs/TESTING.md. Lock behavior and invariants: normal flow, boundaries, idempotence, bidirectional rules.
- **A feature is not done without tests and gates.** Hot paths also get an order-of-magnitude perf gate (`pnpm test:perf`).
- **Coverage is a ratchet.** `pnpm test:coverage` fails below the global and per-domain thresholds; a new module lands with tests or an explicit threshold update in the same change.
- **Geometry and feel need browser measurement** in addition to unit tests: pure tests lock control flow, not pixels. Every UI change also updates the box scenarios below and passes `pnpm test:ui`; the harness protocol in DEBUG.md covers interactive gestures and native behavior.
- **Lint errors block; warnings need a reason.** New warnings (engine `any` assertions, dev-bridge `console.log`) must be justified.
- **Rust changes** run `cargo check` in `src-tauri` (and `cargo test --lib` for behavior changes), plus `cargo fmt` (the repo is rustfmt-clean; `rustfmt.toml` at the repo root sets the width). `src-tauri` is a single package: one lockfile and one target directory. Rust is not part of `pnpm gate`.
- **E2E covers the real binary only.** `pnpm test:e2e:build` builds the app with the Cargo `e2e` feature (embedded WebDriver, isolated `--bnote-data-dir`); `pnpm test:e2e` runs it. Never point E2E at the user's real vault.
- **Perf gates refuse to run on a busy machine.** `pnpm test:perf` skips its suites when the 1-minute load average reaches 0.75× the CPU count (`src/perf/loadGate.ts`) and prints the measured load; rerun on an idle machine rather than trusting a red measured under load. If a non-perf test fails under heavy load, rerun that test alone and report the real result.

### UI box tests (`pnpm test:ui`)

Every rendered element is a box: its left/top/right/bottom edges and width/height define what the user sees. Layout and style correctness is therefore a set of **geometric relations between boxes**, not class names or CSS text. jsdom has no layout engine, so the unit/integration layers cannot detect moved, resized, clipped, overlapping, misaligned or hidden elements; the box suite fills that layer.

- **How it runs.** `pnpm test:ui` (`scripts/ui-box-check.mjs`) starts Vite, opens `boxes.html` in headless Chrome at 1440×900, executes every scenario and prints every failed relation with the measured boxes. `pnpm test:ui <filter>` runs one scenario. Chrome must be installed (set `CHROME_PATH` if it is not in a standard location). The suite is part of `pnpm gate`.
- **Where things live.** Pure box math and relation helpers live in `src/dev/box/geometry.ts` (unit-tested in `geometry.test.ts`). `context.ts` is the assertion vocabulary (`visible`, `inside`, `inset`, `disjoint`, `leftOf`, `above`, `aligned`, `centeredIn`, `widthBetween`, `heightBetween`, `gapAtLeast`, `hitTest`, `inViewport`, `clippedVisible`, `styleNumber`, ...). Scenarios live in `src/dev/box/scenarios.ts` and are registered in `BOX_SCENARIOS`; `runner.ts` isolates failures and cleans up after each scenario. `src/dev/harnessBoxes.ts` exposes `__runBoxChecks` in `boxes.html`, whose module entry imports the real app styles.
- **Any UI change adds or extends a scenario.** Changing a component, a stylesheet, a layout variable, a modal, a popover, a card or a sidebar is not done until a box scenario mounts the real component (through an existing or new harness mount hook using the real styles and fake IPC only at the process boundary) and asserts the boxes the change can affect. Cover the element's own size/visibility and its relations to neighbors/container: ordered and disjoint columns, containment inside the pane/card/modal, alignment of headers and footers, horizontal/vertical centering, gaps across dividers, footer/header heights, viewport fit, no clipping, and hit-testing for interactive targets. State changes that alter layout (expanded/collapsed, popover open, wide/narrow content, long title) get their own box assertions in both states.
- **Assert invariants, not approximations.** Use the shared geometry helpers and context methods; do not duplicate box math or assert class names, raw CSS strings or pixel guesses. Tolerances exist for subpixel edges (0.5–1.5px), not to hide wrong layout. A scenario must fail when the protected style is changed — verify that when adding one. If a new relation class is needed, add the pure helper and its unit test in `geometry.ts` first.
- **Keep scenarios deterministic and clean.** Wait on mounted elements/state via `ctx.waitFor`; never rely on a sleep; restore any store settings changed by the scenario; register every unmount with `ctx.cleanup`; leave no fixture host behind (the runner also clears leftover body hosts). Keep a scenario file under the 800-line cap by splitting by domain if needed.
- **Native-only behavior** (window levels, event taps, IME, native webviews, pointer gestures on Tauri chrome) still cannot be proven here or in jsdom; verify it with the deployed check or the E2E path, and record the measurement. The box suite is the automated counterpart of the browser-measured protocol in DEBUG.md.

## Language

- All code is English: identifiers, types, comments, doc comments, test names, commit messages, and documentation (including this file).
- Chinese is reserved for user-facing UI copy and product strings.
- Legacy Chinese comments are migrated in a separate task; new or edited comments must be English.
