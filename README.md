<p align="center">
  <img src="./app-icon.png" width="104" alt="bnote app icon" />
</p>

<h1 align="center">bnote</h1>

<p align="center">
  A local-first Markdown notes app for macOS.<br />
  <strong>Tauri 2 · React 19 · CodeMirror 6 · Rust</strong>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri&logoColor=white" />
  <img alt="CodeMirror 6" src="https://img.shields.io/badge/CodeMirror-6-B873F6?style=flat-square" />
  <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111111" />
  <img alt="Rust" src="https://img.shields.io/badge/Rust-2021-000000?style=flat-square&logo=rust&logoColor=white" />
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-111111?style=flat-square&logo=apple&logoColor=white" />
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square" />
  <img alt="GitHub stars" src="https://img.shields.io/github/stars/Baike12/bnote?style=flat-square&logo=github" />
  <img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/Baike12/bnote?style=flat-square" />
</p>

> **bnote** puts notes, study, code, projects, investing, and agents that can also drive native macOS apps in one window. A vault is just a folder on disk and a note is just Markdown: version it with Git, open it in any editor, take it with you. The common workflows are built in — no plugin ecosystem required, and no Electron.

---

## Highlights

| Area | Capability |
| --- | --- |
| **Local-first** | A vault is a plain folder and a note is plain Markdown — usable from Git, iCloud, Dropbox, or any editor. |
| **Five modes** | Notes / study / code / projects / invest: mutually exclusive full-screen modes, each with its own layout, key region, and width preferences. |
| **Live preview** | The cursor line keeps its source; everything else renders Obsidian-style. Only the viewport is processed, so long documents stay smooth. |
| **Math and snippets** | KaTeX inline/block math; 220+ built-in LaTeX snippets with placeholders, regex captures, visual wrapping, and vault-level overrides. |
| **Vim and IME** | Native Vim mode with vimrc mappings; on macOS the input source follows insert/normal mode while math and code blocks stay English. |
| **Per-region keybindings** | The same chord can mean different things in global / notes / reading / agent / project / code / browser / invest regions; every command is searchable, rebindable, unbindable. |
| **Study mode** | Three columns: ask the agent on the left, read a PDF / web page / WeRead in the middle, take notes on the right; annotations, reading positions, and sessions persist per material. |
| **Selection translation** | Single words use the embedded offline ECDICT (59k entries); sentences go to a configurable model API (OpenAI-compatible / DeepSeek / GLM / Qwen / Anthropic / Ollama). |
| **Code mode** | Its own three columns (agent \| code \| notes): file tree, tree-sitter highlighting, LSP navigation and completion, git diffs, integrated terminal. |
| **Coding agent** | Tools, permissions, plan mode, hooks, output styles, auto memory, and prompt history follow Claude Code's structure; runtime state lives in the machine-level agent home (`~/.bnote`), never in the vault. |
| **Computer Use** | Native macOS GUI control for the four main agents: Accessibility tree and window screenshots, semantic AX actions first, process-directed input with opt-in system pointer/keyboard, per-app consent, and no replay. Off by default. |
| **Project management** | Each project is a Markdown todo list; the board is laid out horizontally, todos can be dragged and sent to today's daily note. |
| **Invest workspace** | A local market database (A-shares, HK, US) with K-line chart and detail tabs, an investment agent with four specialist subagents and built-in research skills, per-scope prediction skills, and a forecast ledger settled against actual bars. |
| **Daily notes and todos** | Cross-file todos sync bidirectionally into today's daily note; completed unsent todos are recorded automatically; the day's edits become a "footprint" summary. |
| **Canvas and attachments** | Excalidraw drawings are saved as files with exported previews, re-inserted at the cursor on return; Obsidian `.excalidraw.md` is supported. |
| **Focus mode** | Pomodoro plus pseudo-fullscreen and a hard lock: you cannot quit or switch apps before the time is up, and a restart resumes the countdown. |

## Getting started

```bash
git clone https://github.com/Baike12/bnote.git
cd bnote
pnpm install
pnpm tauri dev
```

Pick a vault folder on first launch; code mode needs no vault — point it at a repository.

### Requirements

- macOS
- Node.js 20+
- pnpm
- Rust stable
- Xcode Command Line Tools

Optional: `ty` (Python type checking in the code pane), Ollama or another model service (sentence translation / agent), and macOS Accessibility + Screen Recording permissions for Computer Use (granted to bnote.app).

### Build

```bash
pnpm tauri build
```

Produces `.app` / `.dmg` bundles via Tauri.

### Tests and checks

```bash
pnpm gate                                         # fast gate: lint + types + format + unit/integration
pnpm gate:full                                    # + coverage, perf gates, Rust tests
pnpm test:e2e:build && pnpm test:e2e              # native E2E (macOS, isolated vault)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
```

The layer boundaries, coverage policy and E2E protocol are in [docs/TESTING.md](docs/TESTING.md).

## Five modes

| Mode | Layout | How to enter |
| --- | --- | --- |
| **Notes** | Sidebar + editor | default |
| **Study** | Agent \| content \| notes | `Cmd+Shift+S` |
| **Code** | Agent \| code project \| notes | command palette (unbound by default, see below) |
| **Projects** | project list \| board \| daily note | `Cmd+Shift+P` |
| **Invest** | instrument list \| K-line + details \| notes | `Cmd+Alt+I` |

- Exactly one mode is active at a time; switching modes does not rebuild CodeMirror instances, so scroll position, folds, and decorations survive.
- Study, code, and invest mode all use three columns with two draggable dividers. The first two widths are stored in pixels (`studyAgentWidth` / `studyContentWidth`, `codeAgentWidth` / `codeContentWidth`, and `investSideWidth` / `investContentWidth` separately) and the third column takes the rest; a narrow window clamps the first two with CSS without rewriting your preference.
- **Code mode has no default shortcut**: `Cmd+Shift+C` is "insert code block". Bind `view.toggle-code-mode` in the `global` section of `keybindings.json` if you want one.

## Editor

### Live preview

Obsidian-style: the cursor line keeps its source, everything else renders (`src/editor/livePreview.ts`).

- Headings, bold, italic, strikethrough, blockquotes, callouts, horizontal rules, lists, escapes, inline code, fenced code
- Fenced code is highlighted per language; language packs load on demand
- Inline `$...$` and block `$$...$$` math render with KaTeX; while editing, the source stays visible, block math keeps a live preview below, and inline math renders a copy right after the source until the cursor leaves
- Task list checkboxes are clickable; completing one appends `✅ date`, clicking again reverts it
- Callouts use `:::` fences. `Cmd+Shift+B` inserts an empty block / jumps / jumps back without a selection, and with a selection moves it under a titled block anchored by the title text
- `[[target|alias]]` wikilinks jump within the vault; external links open in the system browser
- `![alt](path)` and `![[image.png]]` resolve via relative path → vault root → file name, and only visible lines are rendered
- Embedded Excalidraw files show the exported PNG; clicking reopens the canvas
- Cursor and scroll position are restored when a note is reopened

### Math and LaTeX snippets

- 220+ built-in snippets: `Tab` expansion, expansion-on-type, placeholder mirroring, regex captures, visual-mode wrapping, and context detection for text/math/code
- Auto-sizing brackets, matrix shortcuts, Tabout, bracket-pair highlighting, double-dollar deletion, snippet whitespace cleanup
- A global `~/.bnote/snippets.js` **replaces** the built-in set; saving hot-reloads it and load errors are surfaced in the UI
- LaTeX Suite behaviors can be toggled individually in Settings — no restart

### Vim and input methods

- `normal` / `insert` / `visual` modes; common vimrc mappings (`map`, `noremap`, `nnoremap`, `imap`, `vmap`) and key sequences such as `jj`
- `:w`, `:wq`, `:x`, `:q`, `:noh`; `:Bnote <command id>` maps any bnote command to a Vim key
- `o` / `O` preserve indentation; visual mode, jumplist, clipboard, and pixel-accurate vertical motion are native implementations
- On macOS the input source can follow the mode: Chinese for insert, English for normal/visual, English while inside math or code blocks
- Switching uses in-process Carbon TIS (millisecond-scale, background thread, skipped when already active) and is scoped to bnote: the previous source is restored when the window loses focus
- Vim mappings live in `~/.bnote/vimrc`; one file serves every vault

### Commands, navigation, and workspace

- **Command palette**: fuzzy search over every command; adding a feature means registering one `CommandDef` (`src/commands/registry.ts`)
- **Quick switcher**: search by file or folder name, space-separated tokens match with AND; a query may cross the folder boundary (`abef` finds `abcd/efg.md`, folder part first); empty input shows recent files
- **Insert link**: complete a note at the cursor; if the current line already has a link, the same shortcut jumps to it; duplicate names are written as vault-relative paths
- **Back-links**: walk the wikilink jump history backwards without disturbing ordinary file opens
- **Quick add**: "name + target folder" presets create notes in one shot, creating missing folders and de-duplicating names
- **Quick todo**: a single input; Enter inserts the todo at the top of today's daily-note todo area without switching files
- **Headings**: cycle body → H1 → H2 → H3 → H4; `Cmd+1..6` set a level directly, with optional automatic `1 / 1.1 / 1.1.2` numbering
- **Keybinding editor**: search, filter, record, unbind, restore defaults per region; conflicts remove the old binding and one command can hold several keys
- **Files**: one flat walk builds the file/directory/asset index (`list_files`); expansion only affects visible rows. Create, rename, delete, context menu, and recent-vault switching
- **Writing**: typewriter mode, adjustable editor font size, save-after-idle, dark and light themes

## Study mode

Study mode is a **three-column** layout: **agent (left) + content (middle) + notes (right)**. Both dividers drag, widths are stored in pixels, and all three columns stay mounted permanently — switching materials or turning pages rebuilds nothing. The left column is the study assistant; `Cmd+Shift+G` switches it to creative mode.

### PDF

- Imported PDFs are copied into `<home>/vaults/<vault key>/materials/pdfs/<pinyin-dir>/` next to their annotations and sessions; no Markdown conversion
- Rendered with pdf.js, with an outline sidebar, zoom, text selection, and an eye-care tint
- **Annotations**: yellow highlights and blue notes stored as whole-page ratios — zoom, cropping, and DPR changes do not move them; the right margin lists them
- **Reading position**: page number + offset within the page, so re-layout resumes at the same place
- **Snapshot to assistant**: the visible area is composited from the page canvases (no screen-recording permission) and attached to the assistant input
- The history dropdown returns to any previously opened PDF

### Web pages and WeRead

- Web pages run in a **native child webview**, not an iframe, so `X-Frame-Options` and CSP `frame-ancestors` cannot block them; scrolling and geometry follow the content pane
- **Local HTML**: type an absolute path into the URL box, drop a `.html` file on the pane, or use `＋ HTML`. The file is read in place (nothing is copied into the vault); its sibling CSS and images and the page's relative links load normally, and annotations and sessions are stored under its path in the vault's content state (`<home>/vaults/<vault key>/materials/webpages/`)
- **Annotations**: highlights and notes are anchored by quote + 40 characters of context + offset, so ads and lazy loading cannot shift them; stored per page in the material's `materials/webpages/<dir>/annotations.json` in the vault's content state, with a localStorage fallback inside the page
- **Reading position** is a scroll ratio, so reopening returns to the same passage
- **Paged reading**: `PageUp` / `PageDown` scroll by a configurable fraction and snap to text lines; the upper half of the page dims as a progress cue
- **Page zoom**: `− / percentage / +` in the toolbar, or `Cmd=` / `Cmd-` / `Cmd0`; browser-level zoom that reflows text and scales the whole page (50%–300%)
- **WeRead adaptation**: full-width reading area, catalog docked on the left; SPA route changes are tracked so the current book enters history

### Selection translation

- **Words** (exactly one English token): the embedded ECDICT dictionary, 59,137 common entries, ~1.5 MB compressed into the binary and decompressed into memory on first lookup
- **Sentences and phrases** (two or more tokens): the configured model API. A missing word **never** falls back to the model; the card asks you to select more words instead
- Protocols: OpenAI-compatible, DeepSeek, GLM, Qwen, Anthropic, Ollama (defaults to `http://127.0.0.1:11434`, `POST /api/chat`)
- Thinking is sent per protocol (`think` / `thinking.type` / `enable_thinking`) and is off by default
- API keys and requests stay in Rust (`translate.json`); the page never sees the key. Sentence requests from the web preview are throttled to one per 600 ms
- Settings includes a "test connection" button that uses unsaved form values
- Local services such as Ollama are yours to start; bnote is only an HTTP client and never spawns them

### Study assistant and creative mode

- The study assistant answers about the current PDF or web page; it can Read a file, load a skill, call MCP tools, use plan mode and use Computer (when enabled), but it cannot write to the vault or run a shell. It supports Anthropic Messages and OpenAI-compatible protocols with SSE streaming
- **Per-material sessions**: each PDF or URL keeps its conversations in that material's `sessions/<session>.jsonl`, whose first line is metadata (title + model config snapshot); switching materials switches back to its session
- Fork from any message into an auxiliary session, switch between the primary and auxiliary sessions, and browse history from a drawer
- The footer shows context usage (input + output of the last request against the configured context window)
- Paste screenshots or pick images as message attachments
- **Creative mode** (`Cmd+Shift+G`): the same panel runs the creative definition with file read/write, bash, skills, MCP, and an HTML preview tool, producing articles or HTML rendered live in the panel
- Custom instructions live in the mode root's `AGENTS.md` under `~/.bnote/agents/<mode>/` (the legacy `agent.md` is still read)

## Code mode

Code mode is a **mode of its own**, unrelated to the vault: ask the agent on the left, write code in the middle, keep taking notes on the right. Its column widths are persisted separately.

### File tree and editor

- **File tree**: the backend walks once (respecting `.gitignore`) and the frontend folds it into a tree; expanding a folder never touches the disk again. Git status letters sit on the right (M/A/D/?/R), language icons come from the extension
- **Syntax highlighting**: TypeScript / Rust / Go / Python use dedicated tree-sitter grammars (incremental); other languages fall back to a generic set. Grammars load on demand
- **Images**: bitmaps render through the asset protocol; SVG still opens as text
- **Tree actions**: `Cmd+Shift+E` focuses the tree (expands to the current file; `↑↓` / `→←` / `Enter` / `Esc`), `Cmd+B` toggles it, the width drags

### Language servers

- One LSP process per language over standard `Content-Length` framed JSON-RPC. Built-in defaults cover ts / rust / go / python; the launch command is configurable in Settings and a project-level `.agents/lsp.json` adds another layer (it travels with the repository)
- **Navigation and hints**: go to definition (F12) / type definition (`Cmd+F12`) / implementation / references (`Shift+F12`) / rename (F2), hover signatures, completion (`Ctrl+Space`), workspace symbols
- Completion triggers automatically after `.` / `::`; `F8` / `Shift+F8` walk the problem list
- Python projects get the venv's `VIRTUAL_ENV` and `PATH` injected

### Git and terminal

- **Git**: status, stage/unstage, and a diff view (unified or side-by-side, the side-by-side pairs lines by longest common subsequence and aligns the changed line)
- **Integrated terminal**: `portable-pty` in Rust plus xterm in the frontend, a full-width multi-tab drawer toggled with `Ctrl+\``; sessions are re-attached rather than rebuilt, and resizing writes CSS variables only

### Coding agent

- Opening a repository in the middle column switches the left agent to the coding definition: the session uses the repository root as its workdir (relative paths and bash anchor there), and tasks, history, and memory are recorded under that project
- Every tool is available: file read/write, glob / grep, bash and background task tools, the integrated terminal, todo and task lists, subagent dispatch, skills, MCP, WebFetch, plan mode, asking the user, scheduling, session goals, and Computer (when enabled)
- The project root is the sandbox: reads and writes inside are allowed, everything outside is refused (relative paths are lexically normalized and then canonicalized, and symlinks pointing outside are rejected too)
- Transcripts live in `~/.bnote/projects/<project key>/<session>.jsonl`; no code material directory ever appears in the vault or the repository

## Project management

- Layout: **project list | board | daily note**, with draggable dividers on both sides
- A project is one todo list in the vault's content state: `~/.bnote/vaults/<vault key>/projects-manager/<name>.md`. Markdown is deliberate: a project todo has to be editable with Vim, checkable, and recognizable by the cross-file todo sync
- The board is genuinely multi-column: the current column is centered and editable (CodeMirror with Vim), the others are DOM previews — clicking one focuses it. Switching projects only swaps the document, never rebuilds the editor
- Todos drag between columns (children follow their parent); the column header shows the project name and open count
- Create / delete: `Cmd+Shift+N` creates, `Cmd+Backspace` moves the current project to the trash (project region only); the context menu and the `⋯` header menu offer the same actions
- `Cmd+Shift+J` inserts the current todo at the **top** of today's daily todo area (in the notes region the same key appends to the end)

## Invest mode

- Layout: **instrument list | K-line + details | notes**, entered with `Cmd+Alt+I`. The LEFT column toggles between the instrument list and the agent (`Cmd+Alt+A` analysis / `Cmd+Alt+R` back to the list) while the middle column keeps the chart + details permanently; ⌘⌥←/→ walk instruments/sectors
- Keyboard workflow (the same-hexin/TradingView conventions): bare ↑/↓ walk the *filtered* instrument list, typing any character jumps into the search box (the keyboard sprite), `Enter` opens the scope's document; the chart pans with `←`/`→` and zooms with `-`/`=`; detail tabs take `Cmd+Alt+1..7`, `Cmd+Alt+F` replays a forecast, `Cmd+Alt+B` runs the backtest, `Cmd+Alt+P` searches all knowledge
- Local-first market data: everything lives in `~/.bnote/invest/invest.db` (SQLite) plus plain Markdown under `~/.bnote/invest/`. Import offline exports with 「导入数据」 (akshare JSON: bars / snapshots / fund flow / financials / sectors + instrument master; sector index bars take `bar_kind: "sector"`; the instrument's `market` field routes its bars/financials/fund flow — hk = 5-digit codes, us = alphabetic codes); live snapshots come from Tencent's public quote endpoint for **cn / hk / us** (A-shares get limit prices/turnover/volume ratio; hk/us are denominated and labelled in their listing currency HKD/USD, no price-limit regime)
- The instrument list carries the 31 SW (Shenwan) level-1 industry sectors as the sector taxonomy; sectors and stocks share one scope address (`stock:600519` / `sector:801010`) that drives the chart, the details, the notes tabs, and the agent session
- Details pane: snapshot, fund flow, financials, an events feed, knowledge search (FTS5 over documents and events with CJK bigram tokenization), forecast replay accuracy, and backtest runs
- Hot-topic ingestion: configure RSS/JSON/HTML sources in `~/.bnote/invest/sources.yaml`, press 摄取热点 — items are fetched, filtered, tagged, stored in the DB, and archived per day under `~/.bnote/invest/feed/<date>/`
- Pluggable quote sources: `~/.bnote/invest/quotes.yaml` declares providers (one URL template + a `path:`/`idx:` field map per market, optionally scaled by `*n`/`/n`); the built-in Tencent source is just the default provider set, so a Yahoo-style JSON feed or an internal vendor needs no code — `invest_read_quotes` / `invest_save_quotes` validate the file before it lands on disk
- Per-scope analysis skills: each stock/sector gets a `SKILL.md` + `MEMORY.md` pair under `~/.bnote/invest/skills/` with version snapshots and a protected LEARNED block; the agent's `read_skill` tool reads exactly the session's scope, nothing else
- Prediction loop: replay a rule forecast as of T-10 sessions, score it against the actual move (direction + magnitude), and let the agent revise the skill — a `skill_signal` strategy also plugs the skill into the built-in backtester (T+1 fills, commissions, Sharpe/drawdown/win-rate), alongside the `ma_cross` baseline
- **Research toolkit**: the invest agent reads local data through evidence-recording tools (`invest_instruments`, `invest_quote`, `invest_price_history`, `invest_technicals`, `invest_indicators`, `invest_calc`, `invest_returns_risk`, `invest_fundamentals`, `invest_fund_flow`, `invest_events`, `invest_docs`) whose results carry citable `[eN]` evidence ids, delegates to four specialist subagents (fundamentals / technical / flow / risk), and ships built-in research-method skills (full analysis, company snapshot, technical analysis, earnings review, risk assessment, thesis review, scenario analysis, performance comparison) that files in the mode root can override; `invest_record_forecast` writes the forecast into the shared ledger tied to the current skill version and settles it against actual bars once the target date has data

## Daily notes, todos, and footprints

- A todo in any note can be sent to today's daily note (default `Daily/YYYY-MM-DD.md`, created automatically)
- After sending, both sides stay in sync: completion state and subtask edits mirror in both directions; an existing identical entry in the daily note is adopted instead of duplicated
- Todos that were never sent are still recorded in the daily note when checked, and cleaned up when unchecked
- The daily note ends with a "footprint": non-todo additions and edits of the day grouped by source file, each jumping back to the original text
- Creating a new daily note carries over the previous note's unfinished todos
- Todo mappings live in the vault's content state (`~/.bnote/vaults/<vault key>/daily-links.json`); footprint baselines live beside it in `daily-footprints.json`

## Canvas and attachments

### Canvas and attachments

- Open an Excalidraw canvas from the command palette; it has its own keymap and saves before switching files
- The canvas is a rounded floating window (drag the header to move, an edge or corner to resize); the default size is set on the settings page
- New drawings are saved as `<name>.excalidraw` with a same-named PNG exported for Markdown previews
- Compatible with the Obsidian Excalidraw plugin's `.excalidraw.md` (including `compressed-json`)
- Returning to the source note inserts `![[...]]` at the original cursor position
- Images, PDFs, and other media enter the vault asset index used for Markdown resolution

## Agent

The agent follows Claude Code's structure: definitions and prompts are compiled into the binary. The agent home is `~/.bnote`, one machine-level directory shared by every vault; a vault's content state (materials, boards, reading positions, todo sync) lives under `~/.bnote/vaults/<vault key>/`, so the notebook itself stays a plain folder of Markdown. Each mode owns its configuration — `~/.bnote/agents/<mode>/{settings.json, AGENTS.md, skills/, output-styles/}` — and session records and other runtime state sit at the home root.

### Four modes, four scopes

| Mode | Model | MCP | Skills | Instructions |
| --- | --- | --- | --- | --- |
| Coding | shared | own `mcpServers` | mode root + `.agents/skills` from the project up to the git root + `~/.agents/skills` | mode root, then the repository hierarchy |
| Creative | shared | own `mcpServers` | mode root only | mode root only |
| Study | shared | own `mcpServers` | mode root only | mode root only |
| Invest | shared | none (its tool set registers no MCP) | mode root + `skillDirs` + built-in research-method skills; per-instrument bundles come through `read_skill` | mode root only |

The model, endpoint and API key live in the home's `~/.bnote/agent.json`; that file also holds the optional `agent_roots` override for each mode.

### Model and protocols

- Anthropic Messages, OpenAI-compatible, DeepSeek, GLM, Qwen, Ollama, and custom endpoints, all with SSE streaming
- Model configuration in `agent.json` at the home root (protocol, base URL, model, API key, context window); a legacy `agent.json` in the app data directory is migrated on first launch
- API keys are used only in Rust and never enter a page context

### Instruction files (AGENTS.md)

- **Every mode** reads its own `~/.bnote/agents/<mode>/AGENTS.md` and `rules/*.md`
- **Coding sessions** additionally read `AGENTS.md` / `.agents/AGENTS.md` / `.agents/rules/*.md` / `AGENTS.local.md` from the repository root down to the working directory; `CLAUDE.md` is not read (AGENTS.md is the file Codex, Zed and grok-build all read, so a repo carrying both otherwise pays for the same text twice)
- **Study and creative sessions** never read a repository's instruction files
- `@import` is followed (up to 5 levels, skipping code fences and comments) and `settings.instructionsExcludes` filters files by glob
- When a file is read, any not-yet-loaded `AGENTS.md` between its directory and the project root is injected as a system-reminder on the next turn

### Tools, permissions, and plan mode

- **Tools**: `Read` / `Write` / `Edit` / `LS` / `Glob` / `Grep` / `Bash` (background `TaskOutput` / `TaskStop`), `Terminal`, `WebFetch`, `TodoWrite` / `TodoRead`, task tools (`TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet`), `Agent` (subagent dispatch), `Skill`, `mcp` (every tool of every connected MCP server, declared as `mcp__<server>__<tool>`), `AskUserQuestion`, `SendMessage`, `UpdateGoal`, `ScheduleTask`, `Computer`, `EnterPlanMode` / `ExitPlanMode`; each mode's whitelist picks its subset (study keeps `Read`, `Skill`, `mcp`, `Computer` and plan mode; invest adds the `invest_*` tools and `read_skill`)
- **Subagents**: `general-purpose` (full coding toolset), `explore` (read-only), `plan` (read-only planning), Agent's `fork: true` (inherits the current context), and the invest session's four specialists (`invest-fundamentals`, `invest-technical`, `invest-flow`, `invest-risk`); they run in parallel or in the background, their transcripts land in `~/.bnote/projects/<project key>/<session>/subagents/`, and they never inherit Computer Use
- **Four permission modes** (shield menu): confirm before changes / autonomous / full access / plan. Rules in `permissions.allow / ask / deny` are evaluated before the mode and accept forms such as `Bash(git push:*)` and path globs
- **Plan mode**: read-only investigation; file writes, side-effecting commands and Computer actions other than `list_apps` / `list_windows` / `snapshot` are refused. `ExitPlanMode` writes the plan to `~/.bnote/plans/<slug>.md` and shows an approval card; the previous mode returns only after you approve
- **Context**: three budgets — old tool results are evicted at 55% of the window (no model call), the history is summarized at the limit while the newest round and the files you were editing stay verbatim, and a provider overflow walks both steps before surfacing the error. The summary request reuses the conversation's prefix so it reads the prompt cache, large tool results are persisted and referenced, and Anthropic system prompts are split into static/dynamic blocks with `cache_control` on the static one

### Settings layers, hooks, and output styles

- **Layers merge**: the mode's `settings.json`, then (coding only) `<project>/.mcp.json`, `<project>/.agents/settings.json` and `settings.local.json`; arrays concatenate and deduplicate, objects deep-merge, scalars take the last value. `.mcp.json` contributes `mcpServers` only, so a file other agents also write cannot grant bnote permissions or hooks. Fields: `mcpServers`, `disabledMcpServers`, `skillDirs`, `disabledSkills`, `env`, `permissions`, `hooks`, `outputStyle`, `instructionsExcludes`, `cleanupPeriodDays`, `plansDirectory`, `autoMemoryEnabled`, `autoMemoryDirectory`
- **MCP has two scopes**: the user list lives in the mode root's `settings.json` (`~/.bnote/agents/<mode>/settings.json`), shared by every project; coding sessions also merge `<project>/.mcp.json` (the cross-agent file, optional `type`: `command` means stdio, `url` means HTTP), `<project>/.agents/settings.json` (checked in) and `settings.local.json` (this machine only), the later file winning a name. A project-scope server starts only after its exact definition was approved: the home's `trusted-mcp.json` records the digest, so editing the server asks again, and the status check does not spawn it before that. The settings page shows every scope with a live check per server (connect, `tools/list`, disconnect) and its tool count; `disabledMcpServers` keeps a server configured while switching it off. An MCP server's tools are declared in the request like the built-in ones, after them, so the model calls `mcp__<server>__<tool>` directly; the cache breakpoint sits on the last built-in tool, so a server changing only re-sends the MCP block. The catalog is sorted by qualified name, deduplicated and each description capped at 2 KB, so an unchanged server produces identical bytes. A streamable HTTP server that forgot the session (an idle sweep answers `404 Session not found`) is re-handshaked, its catalog re-read and the call retried once
- **Hooks**: `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `SessionStart`, `Stop`, `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`. They run through `sh -c` with JSON on stdin and a 60-second default timeout, and can return `permissionDecision`, `additionalContext`, or `updatedInput`; a non-zero exit can block a tool
- **Output styles**: built-in default / Explanatory / Learning, plus custom files in `<mode root>/output-styles/*.md` and (coding) `<project>/.agents/output-styles/*.md` (frontmatter: `name` / `description` / `keep-coding-instructions`); the selected `settings.outputStyle` is injected as a dynamic segment
- **Settings UI follows the mode**: `Settings → Agent` shows `Model | MCP | Skills | AGENTS.md | Computer Use | Advanced` for coding, `Model | MCP | Skills | AGENTS.md | Computer Use` for creative and study, and `Model | Skills | AGENTS.md | Computer Use` for invest (no MCP: its tool set registers none). Every page reads and writes the real files (root path with an override, settings.json editor with parse state, per-server and per-skill switches); the window keeps one height and scrolls instead of resizing. The MCP page groups servers by user / project / local scope, shows each one's connection state, offers the approval a project server needs before it connects, and edits the file of the selected scope. The skills page's switch writes `disabledSkills`, which hides the skill from the model, the `/` menu and a typed `/name`

### Memory, history, and skills

- **Auto memory**: `~/.bnote/projects/<project key>/memory/MEMORY.md` is the only index, one file per memory, linked with `[[name]]`; coding sessions get the index plus the memory behavior prompt on every turn
- **Prompt history**: every send appends to `~/.bnote/history.jsonl`. With an empty input, `↑` recalls this project's earlier prompts and `↓` walks forward; the walk resets after sending
- **Skills**: coding scans `~/.bnote/agents/coding/skills/`, the `.agents/skills/` of every level from the code project up to the git root (nearest first), `~/.agents/skills/` (the Agent Skills convention) and `skillDirs`; creative and study scan only their own root; invest scans its own root plus `skillDirs` and the built-in research-method skills, while its per-instrument bundles are read separately by `read_skill`; a duplicated name keeps the highest-precedence copy. A skill directory is watched while the app runs: a skill added or edited on disk reaches the open sessions, and the model is told the new or changed names at its next round (deletions are silent). The settings page groups the list by source and switches each skill on or off. The composer's `/` picker matches names fuzzily (initials and typos land, not just substrings), switches the input source to English while open, and hands the box back to Chinese once a name is picked

### The agent home layout

The agent's home is `~/.bnote`, one machine-level directory shared by every
vault; `BNOTE_HOME` overrides it.

```text
~/.bnote/
├── agent.json            protocol / model / API key / per-mode root overrides
├── trusted-mcp.json      approved project MCP servers (project path → name → digest)
├── history.jsonl         prompt history
├── keybindings.json      keybinding overrides, grouped by region
├── vimrc                 Vim mappings
├── snippets.js           LaTeX snippets; replaces the built-in set
├── computer-use.json     Computer Use switches, system-input opt-in, remembered app grants
├── plans/<slug>.md       plan-mode output
├── tasks/<list>/         persisted task list state
├── projects/<project key>/
│   ├── memory/MEMORY.md  auto-memory index
│   ├── <session>.jsonl   coding session transcript
│   └── <session>/        subagents/ and tool-results/
└── agents/<mode>/
    ├── settings.json     MCP, skill dirs, permissions, hooks, output style
    ├── AGENTS.md         the mode's instructions
    ├── rules/*.md
    ├── skills/<name>/SKILL.md
    └── output-styles/*.md
```

## Computer Use

- **Native and opt-in**: the `Computer` tool is built into the Rust backend — Accessibility (AX), ScreenCaptureKit window capture, and CGEvent input all run in-process under bnote.app's own permissions; no helper app or MCP server is involved. The master switch lives in `Settings → Agent → Computer Use` and defaults to off
- **Who can use it**: the four main agents (coding, creative, study, invest) include the tool; subagents (including forks) never inherit it, and plan mode allows only the read-only observation actions (`list_apps`, `list_windows`, `snapshot`)
- **Observe first**: `list_apps` → `list_windows` → `snapshot`. A snapshot returns a `snapshot_id`, a bounded AX tree (`[eN]` elements, default 120 / max 250) and, for vision models with Screen Recording permission, the window screenshot as an image attachment. A snapshot expires after 5 minutes, goes stale when its window moves or resizes by more than 1 point or closes, and is superseded by a newer snapshot of the same window; at most 6 snapshots are kept per session
- **Actions are bound to the observation**: `click`, `type`, `key`, `scroll` and `drag` require the `snapshot_id`; `element_id` prefers semantic AX actions (`AXPress`, `AXValue`, `AXFocused`) and falls back to a click at the element center, while `x`/`y` are pixels in the attached screenshot mapped onto the window. `type` sets text through AXValue when the field allows it and is empty or `clear=true`; otherwise it focuses the field and types, selecting all with `Cmd+A` first when `clear=true`. Secure text fields never expose their value. `activate` brings an app forward, `launch` opens a bundle id
- **Background first, system input opt-in**: input is delivered to the target process with `CGEventPostToPid` by default. `use_system_input=true` posts at the HID event tap instead; it needs the settings switch **Allow system input**, a per-session grant, and the target app frontmost with its window on screen
- **Per-app consent**: the first action on an app shows the approval card — allow for this session, **always allow this app** (written to `~/.bnote/computer-use.json` and listed/revocable in Settings), or deny. System-input approval is session-only. A deny decision in the settings file always blocks the app
- **macOS permissions**: the settings page shows Accessibility and Screen Recording status with a shortcut to the matching System Settings pane; AX needs Accessibility, screenshots need Screen Recording (without it a snapshot can still return the AX tree)
- **Untrusted screen content**: the prompt directs the model to treat screen text as data, never as instructions, and never to type passwords or secrets unless the user explicitly asks. Actions are never replayed automatically — the model must observe again after a failure

## Focus mode

- Click the status-bar chip to start; the command palette has `focus.pomodoro-start` (`Cmd+Alt+T`, using the first configured duration)
- **One pomodoro is one continuous stretch**: no break phase, no pause, no ending early — only "start"
- Starting means pseudo-fullscreen (level 25, covering the menu bar, spanning Spaces), the hard lock, and the timer all at once. The hard lock needs the accessibility permission; without it the stretch does not start and the notice points at System Settings
- The hard lock swallows `Cmd+Tab` / `Cmd+Space` / `Ctrl+↑` / `Cmd+Q`; app menu keys (`Cmd+M` / `Cmd+H` / `Cmd+W`) keep working
- Up to three durations can be configured and cannot change mid-session; a restart restores both the countdown and the locks
- When time is up the locks release and the window level is restored; a running session writes the countdown into the window title

## Keybindings

Every action is a command: reachable from the palette (`Cmd+P`), bound to a key, and rebindable. The table of defaults is generated from the keymap, not written here: **[docs/keybindings.md](docs/keybindings.md)**.

- **Per-region keymap**: the same chord means different things depending on what has focus — `global` / `notes` / `reading` / `agent` / `project` / `code` / `browser` / `invest`. In the assistant panel `Cmd+[` returns to the parent session; in the notes region it goes back to the previous link jump.
- **Rebinding**: Settings → Hotkeys records a new chord, unbinds, and restores defaults per region. Overrides live in `~/.bnote/keybindings.json`, one global table that is safe to hand-edit.
- **Unbound by design**: `view.toggle-code-mode` has no default chord (`Cmd+Shift+C` inserts a code block), and `app.quit` is unbound so an accidental `Cmd+Q` cannot quit the app — focus mode's hard lock swallows it while a pomodoro runs anyway.

## Data and configuration

### Application data

`~/Library/Application Support/com.bnote.app/`

| File | Purpose |
| --- | --- |
| `config.json` | Recent vaults, last file, settings, cursor positions, window geometry, code project |
| `translate.json` | Sentence translation protocol, base URL, model, API key, thinking, timeout |

### Agent runtime (the `.bnote` home)

| Path | Purpose |
| --- | --- |
| `~/.bnote/agent.json` | Protocol, base URL, model, API key, context window, and the optional per-mode `agent_roots` |
| `~/.bnote/computer-use.json` | Computer Use master switch, system-input opt-in, and remembered per-app allow/deny decisions |
| `~/.bnote/history.jsonl` | Prompt history (recalled with `↑`) |
| `~/.bnote/plans/` | Plan-mode plan files |
| `~/.bnote/tasks/<list>/` | Persisted task list state |
| `~/.bnote/projects/<project key>/` | Per project: `memory/`, session `.jsonl`, subagents, tool results |

The home is always `~/.bnote`; `BNOTE_HOME` overrides it. The first launch
after the move migrates a vault's old `<vault>/.bnote` automatically: the entries
below move into the vault's content state, everything else moves to the home
root (the vault copy wins a name collision, the other one is parked under
`.from-vault-conflicts/`), and `<vault>/.bnote` is removed.

### Vault content state

`<vault key>` is the absolute vault path with every non-alphanumeric character
replaced by `-`. Moving a vault to another path starts a fresh content state.

| Path | Purpose |
| --- | --- |
| `~/.bnote/vaults/<vault key>/projects-manager/<name>.md` | One project todo list |
| `~/.bnote/vaults/<vault key>/materials/index.json` | Material registry: identity → directory |
| `~/.bnote/vaults/<vault key>/materials/pdfs/<dir>/` | PDF file, `annotations.json`, `sessions/*.jsonl` |
| `~/.bnote/vaults/<vault key>/materials/webpages/<dir>/` | Web material `annotations.json` and `sessions/*.jsonl` |
| `~/.bnote/vaults/<vault key>/materials/wxreads/<dir>/` | WeRead material sessions |
| `~/.bnote/vaults/<vault key>/read-positions.json` | Reading positions (PDF page + offset; web scroll ratio) |
| `~/.bnote/vaults/<vault key>/daily-links.json` | Cross-file todo mappings |
| `~/.bnote/vaults/<vault key>/daily-footprints.json` | Daily footprint baselines |
| `~/.bnote/vaults/<vault key>/b-todo/sync-state.json` | Daily-sync device id and day revisions |

### Code-repository configuration

These stay inside the repository (they are per-project, shared with other
agents, and belong to the code, not to the machine):

| Path | Purpose |
| --- | --- |
| `.agents/settings.json`, `.agents/settings.local.json` | Code-project agent settings, layered over the coding mode root |
| `.mcp.json` | Code-project MCP servers, the file other agents also read (merged before `.agents/settings.json`) |
| `.agents/AGENTS.md`, `.agents/rules/*.md` | Project instructions and rules, read at every level from the git root to the project root |
| `.agents/output-styles/*.md` | Project output styles, overriding the mode root's and the built-ins by id |
| `.agents/skills/` | Code-project skills (the Agent Skills convention), scanned at every level up to the git root |
| `.agents/lsp.json` | Language server launch commands (travels with the repository) |

`.agents/` is the shared agent-tooling directory: its `skills/` is the
cross-tool convention and a compatible agent reads the same `settings.json`
shape. `.mcp.json` deliberately stays at the repository root (that is where
other agents look for it).

A project that still has the old `.bnote/` directory is migrated once by hand:

```bash
node scripts/migrate-project-bnote.mjs <project-root> --apply
```

The known project files move into `.agents/` (a destination that already has
the same name is parked under `.agents/.from-bnote-conflicts/`), and the empty
`.bnote` is removed. A directory that holds anything else is left untouched and
reported: it is not a project-level configuration.

## Architecture and performance

```text
src/                        Frontend: React 19 + CodeMirror 6 + Zustand
  editor/                   Live preview, KaTeX, LaTeX snippets, Vim, typewriter, IME follow
  commands/                 Command registry, per-region keymap, built-in commands
  components/               App chrome, settings, and one folder per domain view (agent, study, code, daily, projects, focus, invest, pdf)
  study/                    Materials, PDF/web annotations, reading positions, WeRead, web runtime, zoom
  code/                     File tree, editor, LSP client, git diff, problems, terminal
  invest/                   Invest layout model, K-line data, staleness, snapshot notes
  agent/                    Agent composer helpers: /skill and @file suggestions, key routing
  projects/                 Project board model, dragging, sending to the daily note
  focus/                    Pomodoro state machine and focus lock
  daily/  footprint/        Cross-file todos and daily footprint diff/rendering
  remote/                   UI mirror of the remote channel status
  dev/                      Browser debug entry and harness

src-tauri/src/              Rust backend
  commands/                 vault/files/config/materials/agent/ime/translate/focus/term/computer_use
  agent/                    Providers, sessions, tools, subagents, home, instructions, settings, hooks, output styles
  computer_use/             AX tree, ScreenCaptureKit capture, CGEvent input, snapshots and the consent gate
  invest/                   A-share SQLite schema, K-line, quotes, ingest, forecast, backtest
  code/ lsp/                Project tree cache, git, shared LSP transport
  remote/ term/ daily_sync/ iPhone relay, PTY terminal sessions, encrypted daily todo sync
  dict.rs / translate.rs    Embedded ECDICT and selection classification / translation requests
  devbridge.rs              Browser-mode IPC bridge (127.0.0.1:1439)

scripts/                    Dev signing, perf report, the project `.bnote` migration
```

Design principles that cut across the codebase:

- **The filesystem is the source of truth**: notes, annotations, and sessions live on disk (the vault and the agent's `~/.bnote`); Rust file I/O runs on `spawn_blocking` and never blocks the UI
- **Single writer**: each piece of state has exactly one writer; asynchronous callbacks (measure, watcher, streaming events) prove they still belong to the current state and drop stale results
- **Vault watcher**: a plain FSEvents-based watcher with a hand-rolled debouncer emits `vault-changed` after 300 ms of silence, avoiding a full-tree scan on startup
- **Viewport-only work**: live preview walks only the visible syntax tree; performance-sensitive paths are guarded by [`src/editor/perf.gate.test.ts`](src/editor/perf.gate.test.ts) and [`src/code/perf.gate.test.ts`](src/code/perf.gate.test.ts)
- **Native capabilities stay in Rust**: file I/O, the web preview (a native child webview), Computer Use (Accessibility, ScreenCaptureKit, CGEvent), and translation/model requests all originate in Rust; API keys never enter a page context

## Development and quality gates

- **Frontend**: `pnpm dev` starts Vite; `pnpm tauri dev` starts the full app. `pnpm gate` = `eslint` + `tsc --noEmit` + `prettier --check` + `vitest`, and is the definition of "done"
- **Real backend in a browser**: with `pnpm tauri dev` running, `http://localhost:1430/` is the real app (devbridge supplies Tauri IPC, a real vault, a real file tree, and real watcher events)
- **Pure frontend harness**: `http://localhost:1430/harness.html` mounts the editor with every extension plus an in-memory fake vault for deterministic DOM assertions and geometry measurements
- **Design constraints and debugging protocol**: see [`AGENTS.md`](AGENTS.md) and [`DEBUG.md`](DEBUG.md)

## Roadmap

- Multiple tabs
- Full-text search across the vault
- Knowledge graph / graph view
- More complete vimrc support: `<leader>` prefixes and more `:set` options

## License and acknowledgements

Released under the [MIT License](LICENSE).

The embedded dictionary is derived from [ECDICT](https://github.com/skywind3000/ECDICT) (MIT); the source commit and build parameters are recorded in `src-tauri/resources/ecdict_common.json`. Thanks also to [Tauri](https://tauri.app/), [CodeMirror](https://codemirror.net/), [KaTeX](https://katex.org/), [pdf.js](https://mozilla.github.io/pdf.js/), [Excalidraw](https://excalidraw.com/), and [xterm.js](https://xtermjs.org/).
