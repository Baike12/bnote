//! The tool schema table exposed to the model.

use super::*;

pub fn tool_schemas() -> &'static [(&'static str, &'static str, Value)] {
    static SCHEMAS: std::sync::OnceLock<Vec<(&'static str, &'static str, Value)>> =
        std::sync::OnceLock::new();
    SCHEMAS.get_or_init(|| vec![
    (
        "Read",
        "Reads a file from the local filesystem. Text files (UTF-8, UTF-8 BOM, UTF-16, GBK) are decoded and returned in cat -n format with line numbers starting at 1 and LF line endings; a large file comes as a page (2000 lines or ~40 KB), and the notice names the offset/limit that continues it. PNG/JPEG/GIF/WebP images are returned as image content (large ones are downscaled); PDFs return the text of the requested pages (`pages`, default 1-10, max 20). Paths are relative to the working directory or absolute. You MUST read a file with this tool in this session before editing it: Edit and Write fail on an existing file that was not Read, and viewing it through Bash — cat, head, tail, sed, grep — does not count as reading it. Repeating the same offset/limit on a file that has not changed returns a short note instead of the content.",
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "File path, working-directory-relative or absolute"},
                "offset": {"type": "integer", "description": "Line number to start reading from (1-based)"},
                "limit": {"type": "integer", "description": "Number of lines to read"},
                "pages": {"type": "string", "description": "PDF only: page numbers such as \"3\", \"1-5\" or \"1,4,7\" (default 1-10, max 20 pages)"}
            },
            "required": ["file_path"]
        }),
    ),
    (
        "Write",
        "Writes a file to the local filesystem, overwriting it if it exists (parent directories are created). If this is an existing file, you MUST Read it with the Read tool first: overwriting fails unless the file was Read in this session (viewing it through Bash does not count) and has not changed on disk since. An existing file's encoding (UTF-8/GBK/UTF-16) and line endings (LF/CRLF) are preserved, the previous version is backed up, and the write is atomic. Prefer Edit for modifying existing files — it only sends the diff. NEVER create documentation files (*.md) or README files unless explicitly requested.",
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Working-directory-relative or absolute path"},
                "content": {"type": "string", "description": "Full file contents"}
            },
            "required": ["file_path", "content"]
        }),
    ),
    (
        "Edit",
        "Performs exact string replacement in a file. You MUST use the Read tool on the file in this session before editing — the edit fails if the file has not been Read (viewing it through Bash — cat, sed, grep — does not count) or changed on disk since that read. When editing text from Read output, preserve the exact indentation after the line-number prefix and never include the prefix in old_string or new_string. Matching falls back to quote-style-insensitive and trailing-whitespace-insensitive comparisons; the not-found error names the closest line. The edit FAILS if old_string is not unique — include more surrounding context to make it unique, or use replace_all. The file's encoding and line endings are preserved, the previous version is backed up, and the result shows the changed line numbers with surrounding context. To replace many occurrences at once set replace_all to true.",
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Working-directory-relative or absolute path"},
                "old_string": {"type": "string", "description": "Exact text to replace"},
                "new_string": {"type": "string", "description": "Replacement text (must differ from old_string)"},
                "replace_all": {"type": "boolean", "description": "Replace every occurrence (default false)"}
            },
            "required": ["file_path", "old_string", "new_string"]
        }),
    ),
    (
        "LS",
        "Lists the files under a directory (relative paths, sorted; hidden entries and .gitignore matches skipped; symlinks are not followed). Defaults to the working directory; pass path to scope it. The result is capped, so list a subdirectory when the tree is large.",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Directory to list, working-directory-relative or absolute; defaults to the working directory"}
            }
        }),
    ),
    (
        "WebFetch",
        "Fetches a URL and returns its readable text (HTML stripped, code blocks kept, ~40 KB cap) for you to extract from directly. Redirects are followed and the final URL is reported; a non-2xx response or a non-text content type is an error; the body read is capped at 2 MB. Use it for documentation and issues instead of curl.",
        json!({
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "http(s) URL"}
            },
            "required": ["url"]
        }),
    ),
    (
        "Bash",
        "Runs a shell command. The working directory persists between calls (cd is remembered); shell state does not. Returns combined stdout+stderr and the exit code; default 120s timeout, max 600s. With run_in_background=true the command runs detached and the result is a task id — read it with TaskOutput; the session is woken automatically when the task finishes. IMPORTANT: Avoid using this tool to run `find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless you have verified that a dedicated tool cannot accomplish the task — the dedicated tools are safer, cheaper, and easier for the user to review.",
        json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "The shell command to execute"},
                "timeout": {"type": "integer", "description": "Timeout in seconds; default 120, max 600"},
                "description": {"type": "string", "description": "A one-line active-voice description of what the command does"},
                "run_in_background": {"type": "boolean", "description": "Run detached; the completion wakes this session — read the output with TaskOutput then, do not poll"}
            },
            "required": ["command"]
        }),
    ),
    (
        "TaskOutput",
        "Reads background task output. Ids carry a kind prefix: b<n> a detached shell command (Bash run_in_background, or a foreground Bash that hit its timeout), a<n> a subagent, t<n> an integrated terminal. With no id it lists every background task of this session. block=true waits until the task finishes (or the timeout expires, or wait_for appears in new output, or since has new output) before returning; the session is also woken automatically when a task finishes, so you rarely need block. A running background command whose output stops growing on an interactive prompt also wakes the session once. since is the cursor printed by the previous read: pass it back to get only the new output. Without since, a block wait starts at the current end of output, so output already printed never ends the wait.",
        json!({
            "type": "object",
            "properties": {
                "task_id": {"type": ["string", "integer"], "description": "Task id (b3 / a2 / t1); a bare number means shell task b<n>"},
                "task_ids": {"type": "array", "items": {"type": "string"}, "description": "Several task ids at once"},
                "since": {"type": "integer", "description": "Only output after this cursor (from the previous read); omit it to start a block wait at the current end of output"},
                "block": {"type": "boolean", "description": "Wait for completion or new output before returning"},
                "timeout": {"type": "integer", "description": "Seconds to wait when block=true; default 30, max 300"},
                "wait_for": {"type": "string", "description": "Return as soon as new output contains this text"}
            }
        }),
    ),
    (
        "TaskStop",
        "Stops a running background task (task_id: a shell command's whole process group, a subagent's run, or a terminal) or a subagent (agent_id). A stopped subagent reports \"stopped\"; resume it with SendMessage.",
        json!({
            "type": "object",
            "properties": {
                "task_id": {"type": ["string", "integer"], "description": "The background task id (b3 / a2 / t1)"},
                "agent_id": {"type": "string", "description": "The agentId returned by the Agent tool"}
            }
        }),
    ),
    (
        "Terminal",
        "Drives the integrated terminal (a real PTY shell in the code pane). open starts a shell in cwd and returns its id t<n> — the workspace shows it in a tab, you may type into it, and this session is woken when the shell exits. read returns the output since a cursor (ANSI stripped); block=true waits for new output or for wait_for, and without since the wait starts at the current end of output. write sends input to a terminal this session opened (user terminals are read-only). close ends the shell. Use a terminal for interactive work (a REPL, a dev server you want to see, ssh); use Bash for one-shot commands.",
        json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["open", "list", "read", "write", "close"], "description": "What to do"},
                "term_id": {"type": "integer", "description": "The terminal id (the n in t<n>)"},
                "cwd": {"type": "string", "description": "open: directory for the shell (default: the working directory)"},
                "cols": {"type": "integer", "description": "open: columns (default 120)"},
                "rows": {"type": "integer", "description": "open: rows (default 30)"},
                "input": {"type": "string", "description": "write: the text to type"},
                "newline": {"type": "boolean", "description": "write: append a newline (default true)"},
                "since": {"type": "integer", "description": "read: only output after this cursor; omit it to start a block wait at the current end of output"},
                "block": {"type": "boolean", "description": "read: wait for new output before returning"},
                "timeout": {"type": "integer", "description": "read with block: seconds to wait, default 30, max 300"},
                "wait_for": {"type": "string", "description": "read with block: return as soon as new output contains this text"}
            },
            "required": ["action"]
        }),
    ),
    (
        "Glob",
        "Fast file pattern matching. Supports patterns like `**/*.rs` or `src/**/*.ts`; a pattern with no `/` matches at any depth, as rg does: `*.rs` includes `src/main.rs`. Respects .gitignore. Returns matching paths relative to `path`, sorted by modification time (newest first), capped at 500.",
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Glob pattern, e.g. `**/*.rs` or `src/**/*.ts`"},
                "path": {"type": "string", "description": "Directory to search in; defaults to the working directory"}
            },
            "required": ["pattern"]
        }),
    ),
    (
        "Grep",
        "Content search built on ripgrep. Use it for content search — the call and its result stay in the transcript for review. Rust/ripgrep regex syntax, matched per line unless `multiline` is set; `|` is alternation and `\\|` matches a literal pipe — do not escape `|`; escape literal braces and parentheses. `path` takes a file or a directory; `glob` and `type` filter files. `content` returns `path:line: text`; files_with_matches (the default) returns one path per matching file; count returns matches per file. Scope instead of raising limits; `offset` + `head_limit` page a large result.",
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Regular expression (ripgrep syntax)"},
                "path": {"type": "string", "description": "File or directory to search in; defaults to the working directory"},
                "glob": {"type": "string", "description": "File filter, e.g. `*.rs` or `src/**/*.ts`"},
                "type": {"type": "string", "description": "File type to search (rg --type), e.g. js, py, rust, go"},
                "output_mode": {
                    "type": "string",
                    "enum": ["content", "files_with_matches", "count"],
                    "description": "`content`: matching lines; `files_with_matches`: matching paths (default); `count`: matches per file"
                },
                "-B": {"type": "integer", "description": "Lines before each match (content mode)"},
                "-A": {"type": "integer", "description": "Lines after each match (content mode)"},
                "-C": {"type": "integer", "description": "Alias for context: lines before and after"},
                "context": {"type": "integer", "description": "Lines before and after each match (content mode)"},
                "-n": {"type": "boolean", "description": "Show line numbers in content mode (default true)"},
                "-i": {"type": "boolean", "description": "Case-insensitive"},
                "-o": {"type": "boolean", "description": "Print only the matched parts, one per line (content mode)"},
                "head_limit": {"type": "integer", "description": "Max emitted entries after offset (default 250); 0 = no cap"},
                "offset": {"type": "integer", "description": "Entries to skip before head_limit applies; works in every mode"},
                "multiline": {"type": "boolean", "description": "Let the pattern span lines (rg -U --multiline-dotall)"}
            },
            "required": ["pattern"]
        }),
    ),
    (
        "TodoWrite",
        "Replaces the session's todo list. Use it to plan multi-step work (3 or more distinct steps) and keep the user informed: one item = one step, at most ONE task in_progress at a time (one while work is actually underway), mark completed as soon as a step is done. Before ending the turn, update the list so no finished item stays pending or in_progress (remove items that no longer apply). content is imperative (what to do); activeForm is the present-progress form shown while running. The result returns the full updated list.",
        json!({
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "content": {"type": "string", "description": "Imperative form: what to do"},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "completed"]},
                            "activeForm": {"type": "string", "description": "Present-progress form shown while running"}
                        },
                        "required": ["content", "status"]
                    }
                }
            },
            "required": ["todos"]
        }),
    ),
    (
        "TodoRead",
        "Reads the session's current todo list back. Use it to check what is still open (after a compaction, before reporting done, or when resuming a long task); it takes no input.",
        json!({"type": "object", "properties": {}}),
    ),
    (
        "UpdateGoal",
        "Closes the user's session goal. The goal, its objective and its session context are shown in the <session-goal> block of every request; there is one goal per session and only the user creates, pauses, resumes or clears it. status \"complete\" records the completion claim — the session then runs an independent verification request against the objective, and the goal is only marked done when that check passes, so call it only after auditing every requirement against current evidence (files, command output, test results, artifacts). status \"blocked\" is for a genuine impasse after the same blocker persisted for three goal turns. evidence is mandatory either way.",
        json!({
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "enum": ["complete", "blocked"],
                    "description": "complete = claim the objective is fully done; blocked = no progress is possible without the user"
                },
                "evidence": {
                    "type": "string",
                    "description": "Concrete evidence for completion, or the blocker and what the user must decide"
                }
            },
            "required": ["status", "evidence"]
        }),
    ),
    (
        "ScheduleTask",
        "Schedules a prompt to run later or on a recurring schedule (bnote must be open; runs continue without this conversation being visible). The task inherits this session's mode, project and invest scope, so it runs in the same kind of session. Actions: create (title + prompt + exactly one of cron / delayMinutes / atMs), list, cancel, pause, resume, run_now. cron is standard 5-field local time (\"M H DoM Mon DoW\"); delayMinutes is a one-shot delay anchored to the real clock (prefer it over computing an absolute time yourself); atMs is an absolute epoch-millisecond instant. maxRuns optionally bounds a recurring task. cancel deletes a task outright — pause it instead when the user may want to resume it. The user can also manage tasks from the panel.",
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["create", "list", "cancel", "pause", "resume", "run_now"]
                },
                "id": {"type": "string", "description": "Task id for cancel / pause / resume / run_now"},
                "title": {"type": "string", "description": "Short title shown in the UI and at the top of each run"},
                "prompt": {"type": "string", "description": "The instruction the scheduled run receives"},
                "cron": {"type": "string", "description": "Recurring 5-field cron in local time, e.g. \"30 8 * * 1-5\""},
                "delayMinutes": {"type": "integer", "description": "One-shot: run once after this many minutes (>= 1)"},
                "atMs": {"type": "integer", "description": "One-shot: absolute epoch milliseconds (only when the user gave an exact instant)"},
                "maxRuns": {"type": "integer", "description": "Optional cap on the number of runs (recurring tasks)"}
            },
            "required": ["action"]
        }),
    ),
    (
        "Agent",
        "Launch a new agent to handle complex, multi-step tasks autonomously. Each agent has its own context window, its own tools and returns a single final report; use it for reading across several files or a codebase, independent parallel work, or long tool output that should stay out of this conversation. Do NOT use it for a single-fact lookup you can answer with Read, Glob or Grep directly, or for work whose next step depends on the result. Once delegated, do not duplicate its work.\n\nGive each agent a short 3-5 word `description` and a self-contained `prompt` (goal, what you learned or ruled out, file paths, whether to write code or only research). Launch independent agents in ONE message — they run in parallel (extras queue). The report is not visible to the user: relay it. `subagent_type` picks a type from the system-reminder (omit for general-purpose). Use SendMessage to continue a launched agent, TaskStop to stop it. Foreground returns the report; `run_in_background: true` returns immediately and notifies you on completion — never fabricate a pending result. `fork: true` inherits this transcript and parent model (`model` ignored). If the user explicitly asks for parallel agents or delegation, send all Agent calls in one message.",
        json!({
            "type": "object",
            "properties": {
                "description": {"type": "string", "description": "A short (3-5 word) description of the task"},
                "prompt": {"type": "string", "description": "The task for the agent to perform; self-contained, with all the context it needs"},
                "subagent_type": {"type": "string", "description": "Agent definition id to launch (default: general-purpose)"},
                "model": {"type": "string", "description": "Optional model override for this agent"},
                "run_in_background": {"type": "boolean", "description": "Run in the background and notify when done"},
                "fork": {"type": "boolean", "description": "Inherit this conversation's transcript (a forked worker)"}
            },
            "required": ["prompt"]
        }),
    ),
    (
        "SendMessage",
        "Send a message to a subagent you spawned earlier. A running agent receives it at its next turn; an agent that already finished (including one that stopped on an error or a rate limit) is resumed in the background with its full history intact, and you are notified when it reports back. Use the agentId from the Agent tool result.",
        json!({
            "type": "object",
            "properties": {
                "to": {"type": "string", "description": "The agentId returned by the Agent tool"},
                "summary": {"type": "string", "description": "A 5-10 word summary of the message"},
                "message": {"type": "string", "description": "The message or follow-up task for the agent"}
            },
            "required": ["to", "message"]
        }),
    ),
    (
        "AskUserQuestion",
        "Ask the user a question and wait for the answer. Use it when you genuinely need a decision only the user can make (a choice between approaches, missing requirements, an ambiguity that changes the implementation) — not as a first response to friction, and not about things you can look up yourself: read the file, search the code, or check the docs first. Ask 1-4 questions together, each with 2-4 concrete options; if you recommend one, make it the first and add \"(Recommended)\" to its label. An option may carry a `preview` (markdown: a mockup, a code snippet, a table) shown beside the options when it is focused; single-select questions only.",
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "description": "1-4 questions, asked together",
                    "minItems": 1,
                    "maxItems": 4,
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": {"type": "string", "description": "The full question, ending with a question mark"},
                            "header": {"type": "string", "maxLength": 12, "description": "Very short label (max 12 chars)"},
                            "multiSelect": {"type": "boolean", "description": "Allow several answers"},
                            "options": {
                                "type": "array",
                                "minItems": 2,
                                "maxItems": 4,
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": {"type": "string"},
                                        "description": {"type": "string"},
                                        "preview": {"type": "string", "description": "Markdown shown beside the options while this one is focused (single-select only)"}
                                    },
                                    "required": ["label"]
                                }
                            }
                        },
                        "required": ["question", "options"]
                    }
                }
            },
            "required": ["questions"]
        }),
    ),
    (
        "EnterPlanMode",
        "Switch this session into plan mode: explore the codebase freely (Read / Glob / Grep / read-only shell) but do not change anything — Write, Edit and mutating shell commands are denied. Use it when a task needs an agreed approach before implementation. Finish by calling ExitPlanMode with the plan.",
        json!({
            "type": "object",
            "properties": {}
        }),
    ),
    (
        "ExitPlanMode",
        "Present the finished plan for the user's approval. Only valid in plan mode. The plan must be self-contained markdown: goal, the files to touch, the steps in order, and how it will be verified. On approval you leave plan mode and start implementing; on rejection you stay in plan mode and revise.",
        json!({
            "type": "object",
            "properties": {
                "plan": {"type": "string", "description": "The complete plan in markdown"}
            },
            "required": ["plan"]
        }),
    ),
    (
        "preview_html",
        "Show a vault HTML file in the middle column live preview (creation mode). Call it after Write/Edit so the user sees the current version; call again after every change. The result includes a screenshot of the rendered page — look at it and fix layout problems before delivering. Do NOT pass HTML content here — write the file first, then preview it.",
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Vault-relative or absolute path of an .html file inside the vault"}
            },
            "required": ["path"]
        }),
    ),
    (
        "read_study_content",
        "Read the text of the web page currently open in the study panel. PDFs are not extracted into text: the user captures the reading area as a screenshot (⌘⇧E) instead.",
        json!({"type": "object", "properties": {}}),
    ),
    (
        "read_skill",
        "Read the current invest scope's prediction skill bundle: SKILL.md (the strategy rules), MEMORY.md (the verified facts and falsified hypotheses) and the version list. The scope is fixed by the session — there is no scope parameter, and no other scope's skill is reachable.",
        json!({
            "type": "object",
            "properties": {
                "part": {"type": "string", "enum": ["skill", "memory", "versions"], "description": "Which part to read; omitted = the whole bundle"}
            }
        }),
    ),
    (
        "invest_overview",
        "Read-only opening card for the session's invest scope: instrument master row (name, market, industry, kind, watch), the latest stored quote snapshot (price, change, open/high/low, volume, amount, turnover, PE, PB, market cap, limit prices, currency, fetched time), K-line coverage and the presence/latest date of fund_flow, financials, events, docs and the skill. Call this first, before any analysis. The scope is fixed by the session (no scope parameter); output states as_of, row counts and source, and names missing datasets explicitly.",
        json!({"type": "object", "properties": {}}),
    ),
    (
        "invest_kline",
        "Read-only K-line window for the session's invest scope: a summary (bar count, first→last close return, highest/lowest with dates, average volume, annualized volatility, max drawdown) plus the most recent 12 OHLCV rows. Period is day, week or month; days is 10-250 (default 60). Volumes are in shares (1 手 = 100 股). Use it to check recent price action and trend; the scope is fixed by the session.",
        json!({
            "type": "object",
            "properties": {
                "period": {
                    "type": "string",
                    "enum": ["day", "week", "month"],
                    "description": "Bar period (default day)"
                },
                "days": {
                    "type": "integer",
                    "minimum": 10,
                    "maximum": 250,
                    "description": "How many bars to summarize and render (10-250, default 60)"
                }
            }
        }),
    ),
    (
        "invest_indicators",
        "Read-only technical indicators computed by code from up to 500 daily bars of the session's invest scope: SMA 5/10/20/60/120/200 with distance to close, MACD(12,26,9) DIF/DEA/histogram, RSI(14) Wilder (>70 overbought, <30 oversold), BOLL(20,2), ATR(14), volume ratio, 5/20/60/120/250-bar returns, 52-week high/low, max drawdown and annualized volatility. Definitions and thresholds are printed beside the values; windows with too little history print missing instead of NaN. Use it instead of computing indicators yourself.",
        json!({"type": "object", "properties": {}}),
    ),
    (
        "invest_financials",
        "Read-only financial report periods for the session's invest scope, newest first: revenue/revenue_yoy, net_profit/net_profit_yoy, deduct_profit, op_cashflow, EPS, gross_margin, net_margin, ROE, ROA, debt_ratio, current_ratio. Amounts are in the quote currency; ratios (0-1 fractions) are printed as %. limit is 1-16 (default 8). Non-CN markets have no built-in financial source; an empty table is stated explicitly.",
        json!({
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 16,
                    "description": "Number of report periods (1-16, default 8)"
                }
            }
        }),
    ),
    (
        "invest_fund_flow",
        "Read-only daily fund flow for the session's invest scope, newest row first: date, close, change_ratio, turnover, net_amount, net_ratio, main_net, main_ratio, plus 3-day and 5-day cumulative net_amount and main_net. days is 1-60 (default 10). Amounts are in the quote currency; ratios are printed as %. Non-CN markets have no built-in fund-flow source; an empty table is stated explicitly.",
        json!({
            "type": "object",
            "properties": {
                "days": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 60,
                    "description": "Trading days of fund flow (1-60, default 10)"
                }
            }
        }),
    ),
    (
        "invest_events",
        "Read-only events and Markdown docs of the session's invest scope: events (date, kind, title, body excerpt, source, url) optionally filtered case-insensitively by query on title/body/source, plus the scope's Markdown docs (when query is given, full-text matches in this scope with an excerpt; otherwise every scope doc with its path). limit is 1-50 (default 20). Other scopes' events and docs are never returned.",
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Optional keyword to filter events and search the scope's docs (case-insensitive)"
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum events and docs listed (1-50, default 20)"
                }
            }
        }),
    ),
    (
        "invest_peers",
        "Read-only peer table for the session's invest scope: same-sector members (by sector_code) or same-industry stocks for a stock, or the sector's members for a sector scope, each with latest snapshot price, change, PE and market cap. limit is 1-30 (default 10). When no peer rows exist the result says so explicitly — do not invent peer companies.",
        json!({
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 30,
                    "description": "Maximum peer rows (1-30, default 10)"
                }
            }
        }),
    ),
    (
        "invest_forecasts",
        "Read-only forecast history for the session's invest scope, newest first (as_of, target_date, direction, expected_move, confidence, actual_move, score, skill_version, mode) plus the settled accuracy summary (count, average score, hit rate at score >= 0.7). limit is 1-50 (default 20). Other scopes' forecasts are never returned.",
        json!({
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum forecast rows (1-50, default 20)"
                }
            }
        }),
    ),
    (
        "Skill",
        "Load a skill's full instructions by name. Available skills are listed in the system-reminder; `args` holds any text the user typed after the skill name. When the user references a \"slash command\" or writes `/<something>`, they mean a skill — load it with this tool before acting on their request, passing any text they typed after the name in `args`. If the current message already contains a `<command-name>` tag, the skill has ALREADY been expanded into the conversation — follow those instructions directly instead of calling this tool again.",
        json!({
            "type": "object",
            "properties": {
                "skill": {"type": "string", "description": "Skill name from the listed skills"},
                "args": {"type": "string", "description": "Optional arguments the user passed after the slash command"}
            },
            "required": ["skill"]
        }),
    ),
    (
        "ToolSearch",
        "Fetches full schema definitions for deferred MCP tools so they can be called. Deferred tools are not in your tool list; their names are listed in the opening system-reminder. Search the deferred catalog by keyword or fetch exact names; the matching schemas are returned and the tools join your tool list on the next request, after which call them directly by name. Do not call ToolSearch again for a tool already loaded. Query forms: \"select:name1,name2\" fetches exact tool names; keywords (e.g. \"browser screenshot\") search names and descriptions; prefix a term with + to require it. Use this for MCP tools instead of guessing or calling an unloaded tool.",
        json!({
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "select:name1,name2 for exact names, or keywords with optional +required terms"},
                "limit": {"type": "integer", "description": "Maximum keyword matches to return (default 5, max 20)"}
            },
            "required": ["query"]
        }),
    ),
])
}

/// Tools that may run concurrently with their neighbours in one assistant
/// message (CC's `isConcurrencySafe`). Everything else — anything that writes,
/// spawns or mutates session state — runs alone and in call order.
///
/// `Agent` is safe: each launch has its own child session, its own context
/// window and its own abort token, and the parent's shared state (children
/// map, request log) is behind a mutex. Without it, "spawn three agents in one
/// message" silently ran them one after another — the exact reason the model's
/// parallel-delegation prompt had no effect.
pub fn is_concurrency_safe(name: &str) -> bool {
    matches!(
        canonical(name),
        "Read"
            | "LS"
            | "Glob"
            | "Grep"
            | "WebFetch"
            | "read_study_content"
            | "read_skill"
            | "invest_overview"
            | "invest_kline"
            | "invest_indicators"
            | "invest_financials"
            | "invest_fund_flow"
            | "invest_events"
            | "invest_peers"
            | "invest_forecasts"
            | "Skill"
            | "TodoRead"
            | "Agent"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn every_tool_schema_is_a_well_formed_object() {
        let mut seen = HashSet::new();
        for (name, description, schema) in tool_schemas() {
            assert!(seen.insert(*name), "{name} is declared twice");
            assert!(
                !description.trim().is_empty(),
                "{name} has no model-facing description"
            );
            assert_eq!(schema["type"], "object", "{name} is not an object schema");
            let properties = schema["properties"]
                .as_object()
                .unwrap_or_else(|| panic!("{name} has no properties object"));
            for (key, value) in properties {
                assert!(
                    value.is_object(),
                    "{name}.{key} must be a property schema object"
                );
            }
            if let Some(required) = schema["required"].as_array() {
                for key in required {
                    let key = key.as_str().expect("required entries are strings");
                    assert!(
                        properties.contains_key(key),
                        "{name} requires {key} without declaring it"
                    );
                }
            }
        }
    }

    #[test]
    fn the_agent_description_stays_concise_and_names_delegation_rules() {
        let description = tool_schemas()
            .iter()
            .find(|(name, _, _)| *name == "Agent")
            .map(|(_, description, _)| *description)
            .expect("Agent tool schema");
        // The description owns the interface mechanics; behavioral guidance
        // lives in SESSION_GUIDANCE.md, and the agent listing travels in the
        // opening system-reminder so the tool description stays byte-stable.
        assert!(description.contains("single-fact lookup"));
        assert!(description.contains("fork: true"));
        assert!(description.contains("user explicitly asks"));
        assert!(!description.contains("Available agent types"));
        assert!(
            description.chars().count() < 1_300,
            "Agent description grew back to {} chars",
            description.chars().count()
        );
    }

    #[test]
    fn tool_search_takes_a_query_and_an_optional_limit() {
        let (_, description, schema) = tool_schemas()
            .iter()
            .find(|(name, _, _)| *name == "ToolSearch")
            .expect("ToolSearch schema");
        assert!(description.contains("select:"));
        assert_eq!(schema["required"], json!(["query"]));
        assert_eq!(schema["properties"]["query"]["type"], "string");
        assert_eq!(schema["properties"]["limit"]["type"], "integer");
        assert!(!is_concurrency_safe("ToolSearch"));
    }

    #[test]
    fn the_file_tools_state_the_read_gate_in_their_own_schema() {
        for (name, phrase) in [
            ("Read", "before editing it"),
            ("Write", "MUST Read it with the Read tool first"),
            ("Edit", "MUST use the Read tool on the file in this session"),
        ] {
            let description = tool_schemas()
                .iter()
                .find(|(n, _, _)| *n == name)
                .map(|(_, description, _)| *description)
                .unwrap_or_else(|| panic!("{name} schema"));
            assert!(description.contains(phrase), "{name}: {description}");
            assert!(
                description.contains("Bash") && description.contains("does not count"),
                "{name} must say that viewing through Bash does not register a read"
            );
        }
    }

    #[test]
    fn the_dedup_mechanisms_live_in_their_own_schema() {
        let desc = |name: &str| {
            tool_schemas()
                .iter()
                .find(|(n, _, _)| *n == name)
                .map(|(_, description, _)| *description)
                .unwrap_or_else(|| panic!("{name} schema"))
        };
        // The user's /<something> means a skill unless the message came back
        // already expanded.
        let skill = desc("Skill");
        assert!(skill.contains("slash command"));
        assert!(skill.contains("<something>"));
        assert!(skill.contains("<command-name>"));
        // The escaped-pipe mistake must not come back in Grep patterns.
        let grep = desc("Grep");
        assert!(grep.contains("alternation"));
        assert!(grep.contains("literal pipe"));
        assert!(grep.contains("do not escape `|`"));
        // Asking must not replace a lookup the model can do itself.
        assert!(desc("AskUserQuestion").contains("look up yourself"));
        // Background work: the completion wakes the session; never poll.
        let bash_schema = tool_schemas()
            .iter()
            .find(|(n, _, _)| *n == "Bash")
            .map(|(_, _, schema)| schema)
            .expect("Bash schema");
        let bg = bash_schema["properties"]["run_in_background"]["description"]
            .as_str()
            .expect("run_in_background description");
        assert!(bg.contains("wakes this session"), "{bg}");
        assert!(bg.contains("do not poll"), "{bg}");
        assert!(desc("Bash").contains("woken automatically"));
        assert!(desc("TaskOutput").contains("woken automatically"));
    }

    #[test]
    fn concurrency_safe_is_a_read_only_subset_of_the_declared_tools() {
        let declared: HashSet<&str> = tool_schemas().iter().map(|(name, _, _)| *name).collect();
        // Every tool the parallel path claims is safe must still exist in the
        // schema table: a rename that leaves the list behind would silently
        // serialize (or keep parallel) the wrong tool.
        for safe in [
            "Read",
            "LS",
            "Glob",
            "Grep",
            "WebFetch",
            "read_study_content",
            "read_skill",
            "invest_overview",
            "invest_kline",
            "invest_indicators",
            "invest_financials",
            "invest_fund_flow",
            "invest_events",
            "invest_peers",
            "invest_forecasts",
            "Skill",
            "TodoRead",
            "Agent",
        ] {
            assert!(declared.contains(safe), "{safe} is not a declared tool");
            assert!(is_concurrency_safe(safe), "{safe} must run concurrently");
        }
        for mutating in ["Write", "Edit", "Bash", "Terminal", "TodoWrite"] {
            assert!(
                !is_concurrency_safe(mutating),
                "{mutating} mutates session state and must run alone"
            );
        }
        // Legacy snake_case names resolve through `canonical`.
        assert!(is_concurrency_safe("read_file"));
        assert!(is_concurrency_safe("task"));
        assert!(!is_concurrency_safe("bash"));
    }

    #[test]
    fn every_invest_tool_name_has_a_schema_and_an_invest_whitelist_entry() {
        let declared: HashSet<&str> = tool_schemas().iter().map(|(name, _, _)| *name).collect();
        let invest = crate::agent::defs::definition("invest").expect("invest definition");
        let effective = invest.effective_tools();
        for name in crate::agent::tools::invest::TOOL_NAMES {
            assert!(declared.contains(name), "missing schema for {name}");
            assert!(
                effective.iter().any(|tool| tool == name),
                "missing from the invest whitelist: {name}"
            );
        }
    }
}
