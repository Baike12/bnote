# Invest workbench: four-column layout and model-readable market data

Status: implementing (2026-12-19)

## Problem

An NVDA analysis in invest mode exposed two root causes:

1. **The invest agent has no way to read instrument data.** Its tool whitelist
   is `Read/Write/Edit/LS/Glob/Grep/WebFetch/read_skill/Todo/Goal/Schedule/Ask/Plan`;
   there is no Bash and no structured query tool for `~/.bnote/invest/invest.db`.
   In the NVDA session the model had to call `LS` on `~/.bnote/invest`, fail to
   query SQLite, and then hand-read the transcript. It never saw K-line,
   snapshot, financial, fund-flow, event or forecast rows.
2. **The session scope is not told to the model.** `invest_scope` only travels
   into `ToolContext`; neither the system prompt nor the opening
   `<system-reminder>` names the current scope. `read_skill` also passed the
   notebook vault as the invest root, so it returned `NOT_FOUND` even when the
   skill existed under `~/.bnote/invest/skills/`.
3. **Layout mismatch.** Invest mode had three columns with a left-column
   "list | agent" toggle, while code mode shows the project rail, agent,
   content and notes side by side. During analysis the chart/details or the
   instrument list disappeared as the user switched panes.

## Industry reference (research 2026-12-19)

Reference repositories cloned into `vendor/` (gitignored):

- `vendor/TradingAgents` (TauricResearch/TradingAgents, ~127k stars): typed
  data tools, tool results carry an `as_of` and short evidence ids (`[e7]`),
  12k-character result cap, prompts require citing evidence and marking
  inferences, missing data must be stated.
- `vendor/ai-hedge-fund` (virattt/ai-hedge-fund, ~65k stars): a small
  point-in-time snapshot is pre-injected at session start; tools fetch the
  rest; data failures throw instead of degrading silently.
- `vendor/dexter` (virattt/dexter, ~28k stars): single agent with tool routing;
  API JSON is compressed into compact Markdown tables; derived indicators are
  computed by code, not by the model; result length caps and "persisted to
  file" overflow.
- `vendor/FinRobot` (AI4Finance-Foundation/FinRobot, ~8.6k stars): canonical
  data path with provenance; every numeric claim carries currency, period,
  source and as-of; tool surface narrowed to a few typed queries.
- `vendor/maverick-mcp` (wshobson/maverick-mcp, ~745 stars): read-only tool
  annotations and per-indicator tool granularity.

Consensus adopted here:

- **Inject a small, deterministic context card at session start; pull large
  data with typed tools.** The card carries scope identity, quote KPI, latest
  bar date, and a coverage list naming missing datasets.
- **All tool inputs are typed and scope-free.** Scope comes from
  `ToolContext.invest_scope`, so one session can never query another scope.
- **Derived numbers come from code.** Indicators, percentage changes,
  cumulative flows and returns are computed and formatted in Rust with the
  project unit contract (amounts in quote currency, ratios 0–1 fractions
  printed as `%`, volumes in shares/lots).
- **Every result states `as_of` / date and source; missing data is explicit.**
  The model is instructed not to fabricate numbers and to cite values with
  dates.
- **Read-only tools.** Tools only `SELECT`; writes stay in existing UI flows
  and document/skill edits through `Write`/`Edit`.

Not adopted: paid external APIs, a sidecar Python service, a second LLM call
inside a meta-tool, multi-agent bull/bear debates, minute-level cache buckets.

## Layout contract (`src/components/invest/InvestLayout.tsx`)

Four permanent columns, left to right:

```
instrument list rail | resizer | agent column | resizer | invest content | resizer | notes
```

- The list rail is a flat window-edge column (`.invest-list-col`), mirroring
  `.code-projects`; it owns the traffic-light clearance and contains the list
  header (view-kind toggle, import, ingest) plus `InstrumentList`.
- The agent column is `.study-left` with a permanent `<AgentSlot kind="invest" />`.
  `AgentWorkspace` no longer hides the invest panel behind `leftPane`.
- The content column keeps `.invest-center.content-pane` (K-line + detail tabs).
- The notes column keeps `.study-right` with `DocTabs` and `EditorPane`/`JsonFilePane`; it remains an editable working pane.
- The `leftPane` state and its list/agent toggle are removed. The focus chords
  `invest.focus-market` (⌘⌥R) and `invest.focus-agent` (⌘⌥A) now focus the list
  search box and the agent composer respectively.
- Width preferences: `investListWidth` = list rail (default 240),
  new `investAgentWidth` = agent column (default 300), `investContentWidth` =
  content column (default 560); notes take the remainder. The defaults fit the
  default 1280×820 window (240 + 300 + 560 + 9px chrome + ~171px notes) with
  the notes column above its 10% floor. The legacy `investSideWidth` key meant
  the combined list/agent column and is intentionally not reused (existing
  configs take the new list/agent defaults; an existing content preference is
  kept and clamped by CSS). Draggable seams:
  `investListDividerWidth` (list rail only), `leftDividerWidths`
  (agent ↔ content, sum conserved), `middleDividerWidth` (content ↔ notes).
  Every divider double-click resets its own column's default.
- CSS mirrors `.study-layout.with-projects`: list width clamps at 180px and
  leaves 30% for the three right-hand columns; agent and content keep the 10%
  floors calc'd against the list width. The 9px chrome reserve is the 0px list
  seam + two 3px dividers + 3px right inset, shared as
  `INVEST_CHROME_WIDTH` in the resize model. The agent header does not yield
  the traffic lights because the list rail is leftmost.

## Data tools contract (`src-tauri/src/agent/tools/invest.rs` + `src-tauri/src/invest/report.rs`)

All tools are read-only, return `ToolOutput::text`, run DB work in
`spawn_blocking`, and take the scope from `ToolContext.invest_scope` (no scope
parameter). Errors are readable text (`NO_DB`, `NO_INVEST_SCOPE`, `INVALID_SCOPE`,
`NOT_FOUND`) so the model can recover. Outputs are capped at 12,000 chars on a
character boundary.

| Tool | Input | Output |
|---|---|---|
| `invest_overview` | `{}` | Scope card: instrument master row (name, market, industry, kind, watch), stored quote snapshot with change and fetched time, bar count/range and explicit presence/latest date of kline, snapshot, fund_flow, financials, events, docs and skill. |
| `invest_kline` | `days` (10–250, default 60), `period` (`day`/`week`/`month`) | Window summary (bars, range, first→last close return, high/low with dates, average volume, annualized volatility using √252/√52/√12 for day/week/month, max drawdown) + the most recent 12 OHLCV rows. |
| `invest_indicators` | `{}` | From up to 500 daily bars: latest close and date, SMA5/10/20/60/120/200 with distance to close, MACD(12,26,9) DIF/DEA/histogram, RSI(14), BOLL(20,2), ATR(14), volume ratio, 5/20/60/120/250-bar returns, 52-week high/low, max drawdown, annualized volatility. Definitions and thresholds are printed beside values. |
| `invest_financials` | `limit` (1–16, default 8) | Period table newest first: revenue/revenue_yoy, net_profit/net_profit_yoy, deduct_profit, op_cashflow, EPS, gross_margin, net_margin, ROE, ROA, debt_ratio, current_ratio. Amounts in quote currency, ratios as `%`. Explicit empty-data note for non-CN markets. |
| `invest_fund_flow` | `days` (1–60, default 10) | Daily rows newest first: date, close, change_ratio, turnover, net_amount, net_ratio, main_net, main_ratio, plus 3/5-day cumulative net and main-net amounts. Explicit empty-data note. |
| `invest_events` | `query?` (string), `limit` (1–50, default 20) | Events of the scope (filtered by keyword when given) with date/kind/title/source/url/body excerpt, plus matching Markdown docs from the scope's FTS index (or all scope docs when no query). |
| `invest_peers` | `limit` (1–30, default 10) | Same-industry/sector stocks (or sector members) with latest snapshot price, change, PE and market cap. |
| `invest_forecasts` | `limit` (1–50, default 20) | Forecast history (as_of, target_date, direction, expected_move, confidence, actual_move, score, skill_version, mode) and accuracy summary. |

Supporting changes:

- `ToolContext` gains `invest_db: Option<invest::db::Db>`, passed from
  `AppState::invest_db` in `commands/agent/session.rs` and inherited by
  subagents. Production tools prefer their own read-only connection on
  `invest::db_path()` when the file exists (so the shared `AppState` mutex is
  never held while reports read docs/skill files); the injected handle is used
  when no file exists (in-memory tests).
- `read_skill` reads from `invest::root_dir()` (not `ctx.vault`).
- `src-tauri/src/invest/indicators.rs` holds pure indicator math with unit
  tests; `src-tauri/src/invest/report.rs` holds scoped queries + Markdown
  rendering with unit tests using an in-memory temp database.
- `invest_events` uses SQL-side scope + keyword filtering; docs use a
  scope-filtered FTS query (`docs::search_scoped`) instead of filtering a
  global top-N list. `invest_forecasts` prints the newest forecast's `as_of`
  in its header. Events/docs strings never cross scopes.
- `invest` agent definition adds the eight tools; `is_concurrency_safe`
  includes them; schemas are registered and validated, and a test locks
  `TOOL_NAMES` against the schema table and the invest whitelist.
- `build_user_context` appends an `# 投资标的上下文` section with the scope
  string and the `invest_overview` card when `invest_scope` is set (plus a
  hint to call the data tools). The invest system prompt is rewritten around
  the tool workflow: overview first, read_skill, indicators/kline/financials/
  fund_flow/events, cite numbers with dates and units, state missing data,
  keep the prediction JSON contract, and never touch the DB directly.

## Verification

- Rust: `cargo fmt && cargo check`, `cargo test --lib` covering indicators,
  report rendering, tool dispatch (with a temp DB and `invest_scope`), context
  card injection, schema table and the invest tool whitelist.
- Frontend: `pnpm gate` (lint, typecheck, format, vitest, UI box tests),
  including updated invest layout model tests, layout composition/traffic-lead
  gates, `scenariosInvest` four-column geometry (ordered, disjoint, resizable)
  and the invest command integration test.
- E2E spec `e2e/specs/investLayout.e2e.ts` updated to the four columns and
  three dividers (compiled by `pnpm typecheck:e2e`; not run unless built).
- Browser check against `localhost:1430` when needed for layout geometry.
