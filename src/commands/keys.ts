/**
 * Region-aware keybinding model.
 *
 * Each focus region owns a complete, independent key set (modelled on zed's
 * context keybindings):
 *   global  —— active under any focus (app-level actions only)
 *   notes   —— active when the note editor has focus
 *   reading —— active when the content region (PDF / web / WeChat Reading) has focus
 *   agent   —— active when the assistant panel has focus
 *   project —— active when the project view has focus (project list / project cards)
 *   code    —— active when the code editor has focus
 *   invest  —— active when the invest view has focus
 *
 * Layer rule: the global key set and every region's key set are **disjoint**
 * (locked by keys.test.ts, "the global key set and every region key set are
 * disjoint"). At any focus the active set is global ∪ the focused region, so
 * every key has exactly one meaning. A region's bindings
 * never fire in another region; a command that must work in several regions
 * (region switching, the content snapshot) is placed in each of them with its
 * own binding, so rebinding it in one region cannot change another. The
 * project cards edit markdown too: the note-editing commands are placed in
 * project as their own copy (same defaults, independent overrides).
 *
 * Overrides are configured in the region that owns the candidate key; the file
 * is `<vault>/.bnote/keybindings.json`:
 *   {
 *     "_hint": "…",
 *     "global":  { "nav.command-palette": "Mod-p" },
 *     "notes":   { "edit.toggle-bold": ["Mod-b"], "edit.toggle-italic": null },
 *     "reading": { "study.web-zoom-in": ["Mod-=", "Mod-Shift-="] },
 *     "agent":   { "agent.new-session": "Mod-Shift-n" }
 *   }
 * Omitted commands use the built-in default; null = unbound; a command
 * written under another region = moved to that region. The legacy flat table
 * (command → binding, without regions) is still readable and is split by each
 * command's default region.
 */

export type KeyRegion =
  "global" | "notes" | "reading" | "agent" | "project" | "code" | "browser" | "invest";

export const KEY_REGIONS: { id: KeyRegion; label: string; hint: string }[] = [
  {
    id: "global",
    label: "全局区",
    hint: "焦点在任何地方都生效。命令面板、设置、模式切换、退出这类动作放这里;文件跳转不在这里——笔记区与代码区各有自己的「快速打开文件」;全局区的键位与每一个区的键位互斥,同一个键不能同时出现在两处。",
  },
  {
    id: "notes",
    label: "笔记区",
    hint: "焦点在笔记编辑器时生效(三栏工作区右栏的笔记也算笔记区)。新建 / 保存笔记、编辑命令、日记跳转、字号都在这里。",
  },
  {
    id: "reading",
    label: "内容区",
    hint: "焦点在内容区时生效:PDF、网页、微信读书,以及中栏的工具栏。缩放与截图是本区自己的键位;翻页(PageUp/PageDown)在全局区——它滚动的是位于中栏的那一栏,与焦点无关。滚轮/点击滚过内容区后,键盘也归它(内容区不取得 DOM 焦点)。",
  },
  {
    id: "agent",
    label: "Agent区",
    hint: "焦点在 Agent区时生效(输入框、消息区、历史会话)。",
  },
  {
    id: "project",
    label: "项目区",
    hint: "焦点在项目视图(项目列表、项目卡片)时生效。项目卡片是编辑器,笔记区的编辑键位在本区各有一份,可在 keybindings.json 的 project 段单独改绑:⌘⇧↑/↓ 轮转项目、⌘⇧J 把待办发到今日日记重要紧急区最前、⌘⌥N 跳到右侧日记。",
  },
  {
    id: "code",
    label: "代码区",
    hint: "焦点在代码编辑器时生效。**这是独立的一界**:⌘S 在这里是「保存代码文件」,⌘⇧O 是「快速打开文件」,与笔记区各说各的。全局区的键位在本区同样生效,其余键位归代码区自己,可在 keybindings.json 的 code 段里改绑。",
  },
  {
    id: "browser",
    label: "网页区",
    hint: "焦点在网页区时生效:代码模式右栏的浏览器(地址栏、标签栏),以及网页本身——页面是独立的第一响应者,它的键位经 in-page runtime 转发回来。本区是浏览器自己的一界:⌘T/⌘W/⌘1-8/⌘L 是标签页的键位,与代码区的同名键互不影响(代码区的 ⌘W 可以仍是别的命令)。⌘⌥/ 在代码区、Agent区、网页区各有一份,用来在代码与网页之间切换。",
  },
  {
    id: "invest",
    label: "投资区",
    hint: "焦点在投资模式的标的列表 / K 线 / 详情面板时生效。标的切换(⌘⌥←/→)、周期切换、板块↔标的视图切换放这里;右栏笔记仍属笔记区,Agent 面板属 Agent区。",
  },
];

export const KEY_REGION_IDS: KeyRegion[] = KEY_REGIONS.map((r) => r.id);

/**
 * The label of a command row inside one region: the region name plus the
 * command's own action title, e.g. "Agent区：切换到内容区". The same command
 * can sit in several regions (with independent bindings), so the row must
 * say which copy it edits; the stored title stays region-neutral.
 */
export function commandTitleInRegion(region: KeyRegion, title: string): string {
  const label = KEY_REGIONS.find((r) => r.id === region)?.label ?? region;
  return `${label}：${title}`;
}

export const DEFAULT_BINDINGS: Record<string, string | string[]> = {
  // ⌘Q runs `app.quit`, which flushes the debounced writes and then destroys
  // the window (src/app/quit.ts) -- the menu's Quit item takes the same path.
  // The focus hard lock no longer swallows it: it is an ordinary app chord like
  // ⌘W, and a quit mid-stretch is recovered by the restore (endsAt on disk).
  "app.quit": "Mod-q",
  "workspace.new-note": "Mod-n",
  "workspace.quick-add": "Mod-Shift-a",
  // Capture a todo on the fly: same family as "send todo to the daily note"
  // (⌘⇧J), but the entry point is a dialog instead of the cursor line.
  "workspace.capture-todo": "Mod-Shift-k",
  // ⌘⇧O belongs to "open today's daily note". The former holder
  // workspace.open-vault yields that key — it is still reachable from the
  // command palette (⌘P) and the welcome screen; assign it a key yourself in
  // keybindings.json if you want one.
  "workspace.open-daily": "Mod-Shift-o",
  "workspace.save-note": "Mod-s",
  // Drawings take no keybinding by default: ⌘O belongs to the quick switcher
  // (as in Obsidian) and ⌘D is already taken in many personal configs. Assign
  // a key yourself in keybindings.json if you need one.
  "workspace.open-settings": "Mod-,",
  // Quick vault switch, aligned with zed's recent projects (R = Recent). Zed's
  // ⌃R is not reused — that is vim normal mode's redo, and the window-level
  // capture dispatch has no vim guard, so it would swallow the key.
  "workspace.switch-recent-vault": "Mod-Shift-r",

  "nav.quick-switcher": "Mod-o",
  "nav.back-link": "Mod-[",
  "nav.command-palette": "Mod-p",
  "nav.toggle-sidebar": "Mod-\\",
  "nav.focus-sidebar": "Mod-i",
  "nav.header-todos": "Mod-t",

  "edit.insert-math-block": "Mod-m",
  "edit.insert-inline-math": "Mod-Shift-m",
  "edit.insert-code-block": "Mod-Shift-c",
  "edit.insert-inline-code": "Mod-`",
  // Distinguished from the Mod-b (bold) family: the Shift slot goes to the
  // block-level container, the callout carries the "block annotation" — with
  // a selection it creates a titled block at the end of the note, without one
  // it jumps / goes back / opens an empty block in place (ops.insertCallout).
  "edit.insert-callout": "Mod-Shift-b",
  "edit.insert-wikilink": "Mod-k",
  "edit.insert-horizontal-rule": "Mod-Shift-h",
  "edit.toggle-bold": "Mod-b",
  "edit.toggle-italic": "Mod-Shift-i",
  "edit.toggle-strikethrough": "Mod-Shift-d",
  "edit.toggle-todo": "Mod-l",
  "edit.todo-to-daily": "Mod-Shift-j",
  "edit.toggle-bullet-list": "Mod-;",
  "edit.toggle-numbered-list": "Mod-Shift-;",
  "edit.toggle-heading": "Mod-j",
  "edit.heading-1": "Mod-1",
  "edit.heading-2": "Mod-2",
  "edit.heading-3": "Mod-3",
  "edit.heading-4": "Mod-4",
  "edit.heading-5": "Mod-5",
  "edit.heading-6": "Mod-6",

  "editor.toggle-live-preview": "Mod-e",
  "editor.toggle-vim": "Mod-Shift-v",
  "editor.toggle-typewriter": "Mod-Shift-t",
  "editor.toggle-snippets": "Mod-Shift-l",

  "view.toggle-study-mode": "Mod-Shift-s",
  "view.toggle-projects": "Mod-Shift-p",
  // Code mode's normal ↔ pure layout switch. It acts on the shape of the
  // window from any pane of code mode, so it lives as per-region copies in
  // every region code mode can put the keyboard in (see REGION_PLACEMENT) and
  // travels through the web page's own forwarding list — a global binding
  // never reaches the native child webview. ⌘⌥. is free in those regions.
  "view.toggle-code-pure-mode": "Mod-Alt-.",
  // ⌘⇧I is notes-region's toggle-italic; the invest chord sits with the
  // region-navigation family (⌘⌥A/N/R/P) instead — "go somewhere" always
  // reads the same.
  "view.toggle-invest-mode": "Mod-Alt-i",
  // The highlight tool of the focused surface (Agent panel prose / HTML
  // preview, PDF / web page in the content column). Global: the target is the
  // focused region, and the web page forwards the global layer back to the
  // main window (see pageForwardKeys).
  "view.toggle-highlight": "Mod-Escape",
  "view.zoom-in": "Mod-=",
  "view.zoom-out": "Mod--",
  "view.zoom-reset": "Mod-0",

  // Focus mode: ⌘⌥T starts one focus session (idempotent: pressing it again
  // while running does not restart it). There is no pause/end/unlock
  // keybinding afterwards — the session has to run to the end, so a second
  // key is not needed.
  "focus.pomodoro-start": "Mod-Alt-t",

  // Project management view (project region). ⌘⇧↑/↓ rotate the cards; ⌘⇧J is
  // the same key as the notes region's "send to the end of today's daily note",
  // but inside a project it means "insert at the top of today's todo area" —
  // the region override lets one key carry two intents by context. In the
  // project region ⌘⌥N is overridden to "go to the journal on the right".
  "project.prev": "Mod-Shift-ArrowUp",
  "project.next": "Mod-Shift-ArrowDown",
  "project.send-todo": "Mod-Shift-j",
  "project.new": "Mod-Shift-n",
  // ⌘⌫ means the same as in Finder (move to trash). It only covers the
  // "current project" and only applies inside the project region: the notes
  // region does not claim ⌘⌫, so editing the body never deletes a project.
  "project.delete": "Mod-Backspace",
  "project.focus-daily": "Mod-Alt-n",
  "region.focus-project": "Mod-Alt-p",

  // Page zoom of the study mode web preview (browser-level zoom: text
  // reflows, the whole page grows). Same keys as Chrome: ⌘= / ⌘- / ⌘0.
  // Configured in the reading region; while the focus is in the native child
  // webview the in-page runtime forwards them back to the main window over the
  // title channel (see ContentPane). ⌘⇧= is the physical form of the "+"
  // key and means the same as ⌘=.
  "study.web-zoom-in": ["Mod-=", "Mod-Shift-="],
  "study.web-zoom-out": "Mod--",
  "study.web-zoom-reset": "Mod-0",
  // ⌘S in the content region: the same "switch what I am working on" chord
  // the notes, Agent and code regions use (a file / a session). Here it opens
  // the materials switcher; keeping the modifier down and pressing S again
  // walks the list (see useSwitcherChord). The global layer keeps no ⌘S, so
  // the two key sets stay disjoint.
  "study.switch-material": "Mod-s",

  // Turning the page of the column in the middle: the study content column
  // (PDF / web page) or the assistant conversation while it holds the middle
  // (see study/pageTurn.ts). These are **global** — the target is the layout's
  // `mainColumn`, not the focus — so the step can be turned from any region.
  // The arrow keys are not bound here: the invest region owns them for chart
  // panning, and a global key may not collide with any region's key.
  "view.page-prev": "PageUp",
  "view.page-next": "PageDown",
  // Screenshot of the content region sent to the Agent panel (S = screenshot).
  // Key resolution goes through event.key: on macOS Option+letter turns into
  // characters like å/ß/®, so ⌥⌘S cannot be used; ⌘⇧E is free in the regions
  // that place this command (⌘⇧S is the global "toggle the three-column
  // workspace" and must not be taken). The action lives in builtin.ts +
  // study/pdfSnapshot.ts.
  "study.pdf-snap-to-agent": "Mod-Shift-e",
  // Switch between the main and the auxiliary session of the study assistant
  // (the session list lives inside the panel; the command only signals).
  "agent.switch-session": "Mod-Shift-y",
  // Lock the notes column to the right-hand position. ⌘⇧E is the Agent
  // region's key; the content snapshot that used to share the chord there
  // moves to ⌘⌥E in this region only (see REGION_DEFAULTS), its defaults in
  // the reading and notes regions are unchanged.
  "agent.toggle-notes-lock": "Mod-Shift-e",
  // The Agent region's own "switch" chord: the notes and code regions switch
  // files with ⌘S, and the assistant's analogue of a file is a session. A
  // global binding on ⌘S is shadowed while the focus is in the panel — the
  // region layer wins at runtime (see applyOverrides), and the overlay's list
  // is the Agent region's jump list.
  "agent.session-switcher": "Mod-s",

  // Region navigation: ⌘⌥A / ⌘⌥N / ⌘⌥R put the Agent / notes / content column
  // in the middle, and the keyboard moves with the middle column — the notes
  // and the Agent focus their input, the content (read-only in study mode)
  // claims the reading region and releases another column's caret. Each
  // region that can reach another holds its own copy of the command
  // (REGION_PLACEMENT), so every region can reach every other one; pressing
  // it inside its own region is useful too — it hands the focus back to that
  // region's input / editor (e.g. ⌘⌥A inside the Agent panel). When the focus
  // is in a PDF/web page, the in-page runtime forwards the keys back to the
  // main window over the title channel (see study/webAnnotations.ts).
  "region.focus-agent": "Mod-Alt-a",
  "region.focus-notes": "Mod-Alt-n",
  "region.focus-reading": "Mod-Alt-r",

  // Session actions inside the Agent panel. ⌘[ is the panel's own "back from
  // fork"; it is not a global back-link (that one lives in the notes region).
  "agent.toggle-creative": "Mod-Shift-g",
  "agent.new-session": "Mod-Shift-n",
  // Cycle this mode's model provider inside the Agent region only; other
  // regions (notes keeps insert-math-block) are unaffected.
  "agent.switch-provider": "Mod-m",
  "agent.fork-session": "Mod-Shift-f",
  "agent.back-from-fork": "Mod-[",
  "agent.focus-history": "Mod-Shift-h",
  // The chord lives in the Agent region but its target is code mode's
  // project-and-session column (see REGION_PLACEMENT). ⌘⌥L reads as "list";
  // the file tree's own focus chord (⌘⇧E) is already the PDF snapshot here.
  "code.focus-sessions": "Mod-Alt-l",
  // "Type a /": the command picker without reaching for the slash key. ⌘/ is
  // the usual "show commands" chord elsewhere (ZCode, VS Code) and is free in
  // this app; it is not one of the text field's editing chords, so it fires
  // with the caret inside the input box (see FORM_EDIT_CHORDS).
  "agent.slash-command": "Mod-/",

  // Code region (code region). These bindings only apply here — the notes /
  // reading regions and the Agent panel are unaffected, and vice versa (⌘S
  // saves the note in the notes region, the code file in the code region).
  // The bindings largely follow VSCode: F12 go to definition, ⇧F12 find
  // references, F2 rename, ⌃Space trigger completion. Not ⌘Space: on macOS
  // that belongs to Spotlight, which swallows the key before the app sees it.
  "code.save-file": "Mod-s",
  "code.quick-open": "Mod-Shift-o",
  "code.find-in-files": "Mod-Shift-f",
  "code.go-to-definition": "F12",
  "code.go-to-type-definition": "Mod-F12",
  // Back to where the last jump started (VSCode's ⌃−). Every jump — a
  // definition, a reference, a problem, a find-in-files hit — records its
  // origin, so this walks them backwards one press at a time.
  "code.go-back": "Ctrl--",
  "code.find-references": "Shift-F12",
  "code.rename-symbol": "F2",
  "code.trigger-completion": "Ctrl-Space",
  "code.toggle-tree": "Mod-b",
  // The project-and-session column. ⌘⇧B is insert-callout (one key, one
  // mnemonic across regions) and ⌘⌥B is the invest backtest, so this column
  // takes the free pair beside the tree's ⌘B.
  "code.toggle-projects-sidebar": "Mod-Alt-b",
  // Focus the file tree (VSCode/Zed's Explorer binding). Only active in the
  // code region; the content region's screenshot key ⌘⇧E is not placed in
  // code, so pressing it here focuses the tree and nothing else.
  "code.focus-tree": "Mod-Shift-e",
  // Back to the open file from anywhere in the code region: the keyboard is
  // often left in the terminal or the file tree, and Esc cannot be the way
  // back — the shell needs Esc as its own key. ⌘⌥E sits with the region family
  // (⌘⌥A / N / R / P), so "go somewhere" always reads the same.
  "code.focus-editor": "Mod-Alt-e",
  "code.toggle-problems": "Mod-Shift-m",
  // VSCode / Zed's integrated terminal key. Ctrl (not Mod): ⌘` is free on
  // macOS, but the habit comes from both references and the chord must not
  // collide with a future ⌘ binding.
  "code.toggle-terminal": "Ctrl-`",
  "code.next-tab": "Mod-Alt-ArrowRight",
  "code.prev-tab": "Mod-Alt-ArrowLeft",
  "code.next-problem": "F8",
  "code.prev-problem": "Shift-F8",
  // ⌘D matches the browser's own "diff" habit in the code pane.
  "code.git-diff": "Mod-d",
  "code.toggle-wrap": "Alt-z",
  // VSCode's markdown preview chord. The code region never binds Mod-Shift-v
  // elsewhere (the notes region's vim switch is its own table), so the habit
  // carries over unchanged.
  "code.toggle-markdown-preview": "Mod-Shift-v",
  // The web pane (ZCode's browser next to the editor). ⌘⌥/ is VS Code's
  // "open the integrated browser" chord; ⌘T / ⌘W / ⌘1-8 are the browser's
  // own tab keys and ⌘L focuses the address bar while the page holds the
  // keyboard. They live in the browser region (see REGION_PLACEMENT), so a
  // ⌘W bound to another command in the code region is left alone.
  "code.toggle-web-pane": "Mod-Alt-/",
  "code.new-web-tab": "Mod-t",
  "code.close-web-tab": "Mod-w",
  "code.focus-web-address": "Mod-l",
  "code.web-tab-1": "Mod-1",
  "code.web-tab-2": "Mod-2",
  "code.web-tab-3": "Mod-3",
  "code.web-tab-4": "Mod-4",
  "code.web-tab-5": "Mod-5",
  "code.web-tab-6": "Mod-6",
  "code.web-tab-7": "Mod-7",
  "code.web-tab-8": "Mod-8",

  // Invest region. ⌘⌥←/→ are free here (code.next/prev-tab own them only in
  // the code region; region isolation is the whole point of the model).
  "invest.next-instrument": "Mod-Alt-ArrowRight",
  "invest.prev-instrument": "Mod-Alt-ArrowLeft",
  "invest.next-doc": "Mod-Alt-ArrowDown",
  "invest.prev-doc": "Mod-Alt-ArrowUp",
  "invest.toggle-sector-view": "Mod-Alt-s",
  "invest.focus-market": "Mod-Alt-r",
  "invest.focus-agent": "Mod-Alt-a",
  "invest.search-knowledge": "Mod-Alt-p",
  // C15: the same-hexin convention — bare ↑/↓ walk the (filtered) list, Enter
  // opens the current scope's document.
  "invest.list-up": "ArrowUp",
  "invest.list-down": "ArrowDown",
  "invest.open-doc": "Enter",
  // C17: TradingView-style chart keys — ←/→ pan, -/= zoom.
  "invest.kline-scroll-left": "ArrowLeft",
  "invest.kline-scroll-right": "ArrowRight",
  "invest.kline-zoom-out": "-",
  "invest.kline-zoom-in": "=",
  // C18: the detail tabs are reachable from the keyboard too (⌘⌥1..7).
  "invest.detail-tab-1": "Mod-Alt-1",
  "invest.detail-tab-2": "Mod-Alt-2",
  "invest.detail-tab-3": "Mod-Alt-3",
  "invest.detail-tab-4": "Mod-Alt-4",
  "invest.detail-tab-5": "Mod-Alt-5",
  "invest.detail-tab-6": "Mod-Alt-6",
  "invest.detail-tab-7": "Mod-Alt-7",
  "invest.forecast-replay": "Mod-Alt-f",
  "invest.backtest-run": "Mod-Alt-b",
  "invest.kline-period-day": "Mod-1",
  "invest.kline-period-week": "Mod-2",
  "invest.kline-period-month": "Mod-3",
};

/**
 * Commands without an explicit placement table are assigned by prefix; the
 * few exceptions are listed below.
 *
 * Note-editing actions live in the notes region, not in global: saving,
 * creating and opening a note, the quick switcher (it lists the vault's notes;
 * the code region has its own ⌘⇧O for project files), the link-back history,
 * editor font size and drawing all act on the note editor. Keeping them out of
 * global is what lets the global set stay disjoint from every region's set (⌘S
 * means "save the note" only where a note is being edited; the code region has
 * its own ⌘S).
 */
const REGION_EXACT: Record<string, KeyRegion> = {
  "nav.header-todos": "notes",
  "nav.back-link": "notes",
  "nav.quick-switcher": "notes",
  "workspace.new-note": "notes",
  // Quick add only ever creates a note in a vault folder, so it is note
  // creation, not an app-level action: same region as new-note.
  "workspace.quick-add": "notes",
  "workspace.open-daily": "notes",
  "workspace.save-note": "notes",
  "workspace.open-drawing": "notes",
  "workspace.finish-drawing": "notes",
  "workspace.save-note-and-close": "notes",
  "view.zoom-in": "notes",
  "view.zoom-out": "notes",
  "view.zoom-reset": "notes",
};

const REGION_PREFIXES: [string, KeyRegion][] = [
  // Every study command acts on the content column: zoom, the screenshot and
  // the materials switch. `study.pdf-snap-to-agent` adds its other regions
  // through REGION_PLACEMENT.
  ["study.", "reading"],
  ["region.", "reading"],
  ["agent.", "agent"],
  ["project.", "project"],
  ["edit.", "notes"],
  ["editor.", "notes"],
  ["code.", "code"],
  ["invest.", "invest"],
];

/**
 * The same command can belong to several regions at once (each region is
 * independent). The region-switch commands have a copy in every region: from
 * any region you can reach any other, and "hand the focus back to my own
 * region" is meaningful too — ⌘⌥A inside the Agent panel sends the focus
 * back to its input (especially needed from the message list / history).
 */
const REGION_PLACEMENT: Record<string, KeyRegion[]> = {
  "region.focus-agent": ["reading", "notes", "agent", "code"],
  // Invest mode's right column is the notes region; its agent panel reuses
  // ⌘⌥A with its own command (invest.focus-agent), so only the notes switch
  // is added there.
  "region.focus-notes": ["reading", "notes", "agent", "code", "invest"],
  // Reaching the content column exists in both three-column layouts: study
  // (PDF / web page, re-ordered only) and code (the open file, focused).
  "region.focus-reading": ["reading", "notes", "agent", "code"],
  // Both columns of the project view are focusable: the cards and the
  // journal on the right. ⌘⌥P sends the focus back to the cards in the
  // project region and holds in the journal column too (no need to go back
  // to the cards first).
  "region.focus-project": ["project", "notes"],
  // The content snapshot is used from the content region (capture the
  // visible page), the Agent panel (capture into the input) and the notes
  // region (capture while writing). It is not a cross-region chord any more —
  // each of those regions gets its own binding.
  "study.pdf-snap-to-agent": ["reading", "agent", "notes"],
  // "Focus the session list" starts from the Agent region (the assistant is
  // where the keyboard is when the user wants to switch sessions); its `when`
  // narrows it to code mode, whose leftmost column is that list.
  "code.focus-sessions": ["agent"],
  // Code mode's two layouts. The chord must work from every pane code mode
  // can put the keyboard in: the code editor, the agent, the browser (its
  // chrome and the native page, see WEB_KEY_COMMANDS), and the notes while
  // they hold the middle in normal mode. Each copy is independent, like the
  // browser toggle below.
  "view.toggle-code-pure-mode": ["code", "agent", "browser", "notes"],
  // The browser is its own region. ⌘W / ⌘T are the tab chords the platform
  // already taught every user, and in the code region they can be (and here
  // are) bound to something else — a per-region copy keeps the browser's
  // meanings without taking those chords away from the editor. The switch
  // itself is placed in the three places the user can be when the browser
  // appears: the code column, the agent column, and the browser.
  "code.toggle-web-pane": ["browser", "code", "agent"],
  "code.new-web-tab": ["browser"],
  "code.close-web-tab": ["browser"],
  "code.focus-web-address": ["browser"],
  "code.web-tab-1": ["browser"],
  "code.web-tab-2": ["browser"],
  "code.web-tab-3": ["browser"],
  "code.web-tab-4": ["browser"],
  "code.web-tab-5": ["browser"],
  "code.web-tab-6": ["browser"],
  "code.web-tab-7": ["browser"],
  "code.web-tab-8": ["browser"],
};

/**
 * Default bindings that differ per region.
 *
 * The region model already lets the same command be bound differently per
 * region, and the same key is the natural default in one region while it is
 * already taken (or meaningless) in another. ⌘N is the case: it is "new note"
 * in the notes region, and "fork this session" in the code region — the code
 * region has no note command, and the thing the user is working with there is
 * the session, so an empty ⌘N would only be a dead key.
 *
 * The entry adds the region to the command's default placement (see
 * defaultRegionsOf), so the settings page and `docs/keybindings.md` show it
 * there like any other binding.
 */
const REGION_DEFAULTS: Partial<Record<KeyRegion, BindingMap>> = {
  agent: {
    // ⌘⇧E in the Agent region now toggles the notes position lock; the
    // content snapshot keeps its own key there instead of disappearing.
    "study.pdf-snap-to-agent": "Mod-Alt-e",
  },
  code: {
    "agent.fork-session": "Mod-n",
    // Back to the main session while the code editor owns the keyboard. ⌘[ is
    // the app's own "back" chord (nav.back-link, agent.back-from-fork's
    // default), so the family stays readable.
    "agent.back-from-fork": "Mod-[",
  },
};

/**
 * Note-editing commands mirrored into the project region.
 *
 * The project cards are a CodeMirror editor for markdown too, so bold /
 * toggle-todo / save must keep working there. Under the independence rule the
 * project region does not inherit the notes table at runtime; instead each of
 * these commands is placed in project as its **own copy** (default binding
 * same as notes, overrides independent). `edit.todo-to-daily` is excluded:
 * in the project region ⌘⇧J is project.send-todo's meaning.
 */
const PROJECT_MIRRORED_EXCLUDED = new Set(["edit.todo-to-daily"]);

/** The command's default region (primary region, used as the fallback when no explicit region is given). */
export function defaultRegionOf(id: string): KeyRegion {
  const placement = REGION_PLACEMENT[id];
  if (placement) return placement[0];
  const exact = REGION_EXACT[id];
  if (exact) return exact;
  for (const [prefix, region] of REGION_PREFIXES) {
    if (id.startsWith(prefix)) return region;
  }
  return "global";
}

/** The regions a command appears in by default (most commands have exactly one). */
export function defaultRegionsOf(id: string): KeyRegion[] {
  const placed = REGION_PLACEMENT[id];
  const ordered = placed ?? [defaultRegionOf(id)];
  // A per-region default (REGION_DEFAULTS) adds its region to the placement.
  const extra = KEY_REGION_IDS.filter(
    (region) => REGION_DEFAULTS[region]?.[id] !== undefined && !ordered.includes(region),
  );
  const regions = extra.length === 0 ? ordered : [...ordered, ...extra];
  // The project region owns a copy of the note-editing commands (see
  // PROJECT_MIRRORED_EXCLUDED); its overrides stay independent of notes.
  if (
    defaultRegionOf(id) === "notes" &&
    !PROJECT_MIRRORED_EXCLUDED.has(id) &&
    !regions.includes("project")
  ) {
    return [...regions, "project"];
  }
  return regions;
}

export type BindingValue = string | string[] | null;
export type BindingMap = Record<string, BindingValue>;
export type Keymap = Record<KeyRegion, BindingMap>;
export type OverrideMap = Partial<Record<KeyRegion, BindingMap>>;

function emptyKeymap(): Keymap {
  const km = {} as Keymap;
  for (const region of KEY_REGION_IDS) km[region] = {};
  return km;
}

function defaultKeymap(): Keymap {
  const km = emptyKeymap();
  for (const [id, value] of Object.entries(DEFAULT_BINDINGS)) {
    for (const region of defaultRegionsOf(id)) km[region][id] = value;
  }
  // Per-region defaults win over the shared key (see REGION_DEFAULTS).
  for (const [region, bindings] of Object.entries(REGION_DEFAULTS)) {
    for (const [id, value] of Object.entries(bindings ?? {})) km[region as KeyRegion][id] = value;
  }
  return km;
}

let current: Keymap = defaultKeymap();
/** Per-region "key → command" index: each keystroke looks up at most two Maps instead of scanning the binding table. */
let keyIndex: Record<KeyRegion, Map<string, string[]>> = indexShell();

function indexShell(): Record<KeyRegion, Map<string, string[]>> {
  const out = {} as Record<KeyRegion, Map<string, string[]>>;
  for (const region of KEY_REGION_IDS) out[region] = new Map();
  return out;
}

function reindex(): void {
  const byKey = indexShell();
  for (const region of KEY_REGION_IDS) {
    const keys = byKey[region];
    for (const [id, value] of Object.entries(current[region])) {
      for (const key of keysOf(value)) {
        const list = keys.get(key);
        if (list) list.push(id);
        else keys.set(key, [id]);
      }
    }
  }
  keyIndex = byKey;
}

reindex();

export function setKeymap(km: Keymap): void {
  current = km;
  reindex();
}

/** Whether the command has an entry in this region (including the null of an "explicitly unbound" command). */
export function commandInRegion(id: string, region: KeyRegion): boolean {
  return Object.prototype.hasOwnProperty.call(current[region], id);
}

/** The regions the command currently appears in (defaults plus user overrides). */
export function commandRegions(id: string): KeyRegion[] {
  return KEY_REGION_IDS.filter((region) => commandInRegion(id, region));
}

/**
 * Which region tab a row of the settings page belongs to: it appears when
 * the region holds an entry (including null); a command that was never
 * configured is shown once under its default region so it does not vanish
 * from the list.
 */
export function commandBelongs(id: string, region: KeyRegion): boolean {
  if (commandInRegion(id, region)) return true;
  return commandRegions(id).length === 0 && defaultRegionOf(id) === region;
}

/** The command's default region (without multi-region placement it is its only region). */
export function regionOfCommand(id: string): KeyRegion {
  return defaultRegionOf(id);
}

/** The built-in default bindings of this region (an override identical to the default need not be written). */
export function defaultBindingsFor(id: string, region: KeyRegion): string[] {
  if (!defaultRegionsOf(id).includes(region)) return [];
  // The region's own default first: ⌘N means "fork" in the code region and
  // "new note" in the notes region, so the settings page must show the key
  // that actually applies there.
  const own = REGION_DEFAULTS[region]?.[id];
  return keysOf(own ?? DEFAULT_BINDINGS[id]);
}

export function keysOf(value: BindingValue | undefined): string[] {
  if (typeof value === "string") return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((k) => typeof k === "string" && k);
  return [];
}

/**
 * Resolved bindings for a command. Passing region = only that region (the
 * settings page edits per region); omitting it = all regions merged and
 * de-duplicated (the command palette / hint bar show "which keys trigger
 * it").
 */
export function bindingsForCommand(id: string, region?: KeyRegion): string[] {
  if (region) return keysOf(current[region]?.[id]);
  const out: string[] = [];
  for (const r of KEY_REGION_IDS) {
    for (const key of keysOf(current[r][id])) {
      if (!out.includes(key)) out.push(key);
    }
  }
  return out;
}

/**
 * The commands this key may trigger in the current region: the region's own
 * bindings first, then the global bindings. The two sets are disjoint by
 * contract (crossLayerConflicts names user overrides that break it), so in
 * practice exactly one of them matches. A list is returned instead of a
 * single id — when the previous command's `when` is false, the dispatch
 * layer tries the next one.
 *
 * Passing "global" (the focus is in no region — a modal is open) returns only
 * global commands: a region binding must never steal the focus from an
 * overlay.
 */
export function commandsForKey(key: string, region: KeyRegion): string[] {
  const own = keyIndex[region].get(key);
  const out = own ? own.slice() : [];
  if (region === "global") return out;
  const global = keyIndex.global.get(key);
  if (global) {
    for (const id of global) if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The keys that must be forwarded back to the main window while the focus is
 * in the native web child webview.
 *
 * The child webview's keydown does not bubble to the main window, so the
 * in-page runtime only honors this list (on a match it writes document.title
 * and comes back over the title channel). The list is derived from the
 * binding table instead of being hand-enumerated: global commands are active
 * under any focus, and the content region's bindings are executed by the main
 * window too. Missing one means one keybinding silently dies inside a web
 * page.
 *
 * `pageOwnsPaging` says the page is the middle column's page-turn target
 * right now (study mode, `mainColumn === "content"`): then it turns its own
 * pages locally — no IPC round trip, and the split line stays snapped to a
 * text line — so its keys must not be forwarded. When the middle column is
 * the assistant conversation instead, the same keys are forwarded and the
 * main window scrolls the middle column.
 *
 * A PDF screenshot is meaningless for a web page in either case: it stays in
 * the page's own hands and is never forwarded.
 */
const PAGE_PAGING_COMMANDS = new Set(["view.page-prev", "view.page-next"]);
const PAGE_NEVER_FORWARDED = new Set(["study.pdf-snap-to-agent"]);

function collectForwardKeys(
  regions: KeyRegion[],
  skip: (region: KeyRegion, id: string) => boolean = () => false,
): string[] {
  const out: string[] = [];
  for (const region of regions) {
    for (const [id, value] of Object.entries(current[region])) {
      if (skip(region, id)) continue;
      for (const key of keysOf(value)) if (!out.includes(key)) out.push(key);
    }
  }
  return out;
}

export function pageForwardKeys(pageOwnsPaging: boolean): string[] {
  return collectForwardKeys(["global", "reading"], (_region, id) => {
    if (PAGE_NEVER_FORWARDED.has(id)) return true;
    return pageOwnsPaging && PAGE_PAGING_COMMANDS.has(id);
  });
}

/**
 * The keys forwarded back to the main window while the focus is inside the
 * Agent panel's HTML preview iframe.
 *
 * The framed document is sandboxed: its keydowns never reach the main window's
 * window-level dispatcher. The frame matches these keys with the same parser
 * and reports a hit over the preview message channel; the main window runs the
 * command in the agent region, exactly like a key pressed in the panel. The
 * list is derived from the binding table for the same reason as
 * `pageForwardKeys`: a rebinding follows without a second key list drifting.
 */
export function agentPreviewForwardKeys(): string[] {
  return collectForwardKeys(["global", "agent"]);
}

/** One command that must be unbound before a captured key can be assigned. */
export interface CaptureConflict {
  id: string;
  /** Every region copy that holds the key; a command can sit in several regions. */
  regions: KeyRegion[];
}

/**
 * The commands currently holding `key` that must give it up when `region`
 * captures it. Assigning a key has to keep the key sets exclusive, so the
 * conflicts are:
 *   - a region capture: the same region's holders + the global layer;
 *   - a global capture: every region's holders (a global key is active under
 *     any focus).
 * `exceptId` is the command being rebound (it may already hold the key).
 * Pure over the current keymap, so the settings UI and its tests share it.
 */
export function captureConflicts(
  region: KeyRegion,
  key: string,
  exceptId: string,
): CaptureConflict[] {
  const holders = new Map<string, Set<KeyRegion>>();
  const collect = (holder: KeyRegion) => {
    for (const [id, value] of Object.entries(current[holder])) {
      if (id === exceptId || !keysOf(value).includes(key)) continue;
      const set = holders.get(id) ?? new Set<KeyRegion>();
      set.add(holder);
      holders.set(id, set);
    }
  };
  if (region === "global") {
    for (const holder of KEY_REGION_IDS) collect(holder);
  } else {
    collect(region);
    collect("global");
  }
  return [...holders].map(([id, regions]) => ({ id, regions: [...regions] }));
}

/**
 * Every key bound to more than one command in one region. The dispatch layer
 * tries the returned list in order and the first command whose `when` is true
 * wins, so a conflict is not always a bug — but a silent one is
 * undebuggable, and user overrides bypass the default-keymap uniqueness gate
 * (keys.test.ts "no key is bound twice inside one region" only sees the
 * defaults). The overrides application names every collision loudly.
 */
export function keyConflicts(km: Keymap): { region: KeyRegion; key: string; ids: string[] }[] {
  const out: { region: KeyRegion; key: string; ids: string[] }[] = [];
  for (const region of KEY_REGION_IDS) {
    const byKey = new Map<string, string[]>();
    for (const [id, value] of Object.entries(km[region])) {
      for (const key of keysOf(value)) {
        const list = byKey.get(key);
        if (list) list.push(id);
        else byKey.set(key, [id]);
      }
    }
    for (const [key, ids] of byKey) {
      if (ids.length > 1) out.push({ region, key, ids });
    }
  }
  return out;
}

/**
 * The layer rule: a key bound in the global layer must not be bound in any
 * region, and vice versa. The default table satisfies it (gated by
 * keybindingLayers.gate.test.ts); a user override can break it, and then the
 * region binding wins at runtime while the global meaning becomes unreachable
 * from that region — so the collision is named loudly.
 */
export interface LayerConflict {
  region: Exclude<KeyRegion, "global">;
  key: string;
  globalIds: string[];
  regionIds: string[];
}

export function crossLayerConflicts(km: Keymap): LayerConflict[] {
  const globalByKey = new Map<string, string[]>();
  for (const [id, value] of Object.entries(km.global)) {
    for (const key of keysOf(value)) {
      const list = globalByKey.get(key);
      if (list) list.push(id);
      else globalByKey.set(key, [id]);
    }
  }
  const out: LayerConflict[] = [];
  for (const region of KEY_REGION_IDS) {
    if (region === "global") continue;
    const byKey = new Map<string, string[]>();
    for (const [id, value] of Object.entries(km[region])) {
      for (const key of keysOf(value)) {
        const list = byKey.get(key);
        if (list) list.push(id);
        else byKey.set(key, [id]);
      }
    }
    for (const [key, ids] of byKey) {
      const globalIds = globalByKey.get(key);
      if (globalIds) out.push({ region, key, globalIds, regionIds: ids });
    }
  }
  return out;
}

/**
 * Apply the user overrides: lay down the defaults first, then place the
 * overrides per region. The regions **do not affect each other** — the same
 * command may have one binding in several regions (as the region-switch
 * commands do); null only unbinds that region.
 */
export function applyOverrides(overrides: OverrideMap): void {
  const km = defaultKeymap();
  for (const region of KEY_REGION_IDS) {
    const map = overrides[region];
    if (!map) continue;
    for (const [id, value] of Object.entries(map)) {
      km[region][id] = value;
    }
  }
  // User data is never rejected, but a colliding key is not allowed to
  // silently shadow the default holder — the conflict is named so the
  // settings UI (and the user) can resolve it deliberately.
  const conflicts = keyConflicts(km);
  if (conflicts.length > 0) {
    console.warn(
      "keybinding conflicts after user overrides (the first command whose `when` is true wins):",
      conflicts.map((c) => `${c.region} ${c.key}: ${c.ids.join(" vs ")}`),
    );
  }
  // Global × region collisions violate the layer rule: the region binding
  // wins where it is pressed, so the global command silently loses that key.
  const layers = crossLayerConflicts(km);
  if (layers.length > 0) {
    console.warn(
      "keybinding conflicts between the global layer and a region (the region binding wins there):",
      layers.map(
        (c) =>
          `${c.region} ${c.key}: global ${c.globalIds.join(" vs ")} / ${c.regionIds.join(" vs ")}`,
      ),
    );
  }
  setKeymap(km);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeValue(value: unknown): BindingValue | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (Array.isArray(value)) {
    const keys = value.filter((k): k is string => typeof k === "string" && k.trim() !== "");
    return keys.length > 0 ? keys : null;
  }
  return undefined;
}

/**
 * Command ids renamed when the regions were renamed. An existing
 * keybindings.json keeps working: the reader maps the old id to the current
 * command before placing it (the flat-table split also uses the new id's
 * default region).
 */
const LEGACY_COMMAND_IDS: Record<string, string> = {
  "study.agent-switch-session": "agent.switch-session",
  // The page-turn commands became global (the middle column's page, not the
  // study content's): the old ids are still read and placed by the command's
  // **current** default region when they come from a regionless table.
  "study.pdf-prev-page": "view.page-prev",
  "study.pdf-next-page": "view.page-next",
  // The notes-fold toggle became the normal ↔ pure layout switch of code mode.
  "view.toggle-code-notes": "view.toggle-code-pure-mode",
};

function canonicalCommandId(id: string): string {
  return LEGACY_COMMAND_IDS[id] ?? id;
}

/**
 * Read the config file: the new format is grouped by region; the legacy flat
 * table (command → binding) is still readable and every entry is split by the
 * command's default region — no existing keybinding is lost on upgrade.
 */
export function normalizeOverrides(raw: unknown): OverrideMap {
  if (!isPlainObject(raw)) return {};
  const out: OverrideMap = {};
  const hasRegions = KEY_REGION_IDS.some((region) => isPlainObject(raw[region]));
  if (!hasRegions) {
    for (const [rawId, value] of Object.entries(raw)) {
      if (rawId.startsWith("_") || rawId.startsWith("$")) continue;
      const normalized = normalizeValue(value);
      if (normalized === undefined) continue;
      const id = canonicalCommandId(rawId);
      const region = defaultRegionOf(id);
      (out[region] ??= {})[id] = normalized;
    }
    return out;
  }
  for (const region of KEY_REGION_IDS) {
    const map = raw[region];
    if (!isPlainObject(map)) continue;
    for (const [rawId, value] of Object.entries(map)) {
      if (rawId.startsWith("_") || rawId.startsWith("$")) continue;
      const normalized = normalizeValue(value);
      if (normalized === undefined) continue;
      (out[region] ??= {})[canonicalCommandId(rawId)] = normalized;
    }
  }
  return out;
}

const FILE_HINT =
  "按焦点区域覆盖快捷键。global 区的键位与每个区的键位互斥:同一个键不能同时出现在两处。每个区只在焦点位于该区时生效,区与区之间互不继承、互不影响;同一条命令可以在多个区各有一份(区域切换、内容截图就是如此),各区的绑定独立。省略的命令用默认键位,null 只解绑该区。保存即生效。";

/** Write the config file: only the overrides are written (an entry identical to the default need not be written), empty regions are omitted. */
export function serializeOverrides(overrides: OverrideMap): string {
  const doc: Record<string, unknown> = { _hint: FILE_HINT };
  for (const region of KEY_REGION_IDS) {
    const map = overrides[region];
    if (!map || Object.keys(map).length === 0) continue;
    doc[region] = map;
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** For the legacy (regionless) write path: all regions flattened into one command → binding table. */
export function flattenOverrides(overrides: OverrideMap): BindingMap {
  const flat: BindingMap = {};
  for (const region of KEY_REGION_IDS) {
    const map = overrides[region];
    if (!map) continue;
    for (const [id, value] of Object.entries(map)) flat[id] = value;
  }
  return flat;
}

export function bindingEquals(a: BindingValue | undefined, b: BindingValue | undefined): boolean {
  const left = keysOf(a);
  const right = keysOf(b);
  return left.length === right.length && left.every((k, i) => k === right[i]);
}

/**
 * Normalization of the event's main key: Shift+symbol and macOS Option+letter
 * are both restored to the **physical key**.
 *
 * On macOS Option+letter produces an event.key of å/ß/®, and Option+N even
 * produces "Dead" — while the binding table says "Mod-Alt-a", so event.key
 * never matches on its own. The body must be self-contained: it is
 * serialized into the web runtime (see study/webAnnotations.ts).
 */
export function eventKeyName(event: {
  key: string;
  code: string;
  shiftKey: boolean;
  altKey: boolean;
}): string {
  const SYMBOLS: Record<string, string> = {
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Backslash: "\\",
    BracketLeft: "[",
    BracketRight: "]",
    Minus: "-",
    Equal: "=",
    Backquote: "`",
  };
  let key = event.key;
  if (key === " ") return "Space";
  if (key.length === 1) key = key.toLowerCase();
  if (event.shiftKey && key.length === 1 && !/[a-z0-9]/.test(key)) {
    key = SYMBOLS[event.code] ?? key;
  }
  if (event.altKey && (key === "Dead" || (key.length === 1 && !/[a-z0-9]/.test(key)))) {
    if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3).toLowerCase();
    else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
    else key = SYMBOLS[event.code] ?? key;
  }
  return key;
}

/**
 * The keys that may become a keybinding even without a modifier. Only
 * navigation/function keys are accepted: if bare letters and digits were
 * allowed, the window-level dispatch would swallow normal typing.
 */
const PLAIN_KEYS = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  // The invest region binds bare Enter (open the scope's doc) and bare
  // -/= (chart zoom, the TradingView convention). They can become bindings
  // only once eventToKey recognizes them.
  "Enter",
  "-",
  "=",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

/**
 * Bare navigation keys have native meanings in the editor and in inputs
 * (moving the cursor, scrolling, and for Enter - = : submitting and typing).
 * The window-level command dispatch must not take them — modified bindings
 * are not in this set: the user explicitly pressed ⌃J and wants the command
 * to run.
 */
const FOCUS_OWNED_PLAIN_KEYS = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Enter",
  "-",
  "=",
]);

/** Keys that carry no modifier and belong to the editor. */
export function isPlainFocusOwnedKey(event: KeyboardEvent): boolean {
  return (
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    FOCUS_OWNED_PLAIN_KEYS.has(event.key)
  );
}

/**
 * The platform's text editing chords: the text input controls
 * (input/textarea) own them.
 *
 * Once a region binds the same key, the window-level dispatch may not take
 * it — otherwise, after binding ⌘A to some command in the notes region, ⌘A
 * inside the editor's search box or the link-suggest input would no longer
 * select all. The editor itself is contenteditable and is not in this set
 * (there ⌘A belongs to the editor/command).
 */
const FORM_EDIT_CHORDS = new Set(["Mod-a", "Mod-c", "Mod-x", "Mod-v", "Mod-z", "Mod-Shift-z"]);

/** Whether the key should stay inside the text input control (tagName comes from the event target element). */
export function formOwnsEditChord(key: string, tagName: string | null | undefined): boolean {
  if (tagName !== "INPUT" && tagName !== "TEXTAREA") return false;
  return FORM_EDIT_CHORDS.has(key);
}

/** Whether the focus sits in an editor/input that consumes keys itself. */
export function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/** Normalizes a KeyboardEvent into a CM6 key string for the settings UI. */
export function eventToKey(e: KeyboardEvent): string | null {
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (!mod && !e.altKey && !e.shiftKey && !e.ctrlKey && !PLAIN_KEYS.has(e.key)) {
    return null;
  }

  const key = eventKeyName(e);

  // A lone modifier press is not a binding.
  if (["Shift", "Control", "Alt", "Meta"].includes(key)) return null;

  const parts: string[] = [];
  if (mod) parts.push("Mod");
  if (e.shiftKey) parts.push("Shift");
  if (e.altKey) parts.push("Alt");
  if (isMac && e.ctrlKey) parts.push("Ctrl");
  if (!isMac && e.metaKey) parts.push("Meta");
  parts.push(key);
  return parts.join("-");
}

/** Navigation keys read better as glyphs in chips and tooltips. */
const KEY_GLYPH: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

/**
 * Split a binding string into "modifiers + main key".
 *
 * A plain `split("-")` does not work: the minus key is itself "-"
 * (⌘− is written "Mod--"), so splitting on the separator only leaves a row
 * of empty strings. Instead the modifiers are peeled off one by one from the
 * front and the rest is the main key — "Mod--" loses "Mod-" and leaves "-",
 * "Mod-Shift-=" loses two and leaves "=".
 *
 * This function is serialized into the web runtime (injected into the native
 * webview), so its body must be self-contained: the modifier table lives
 * inside the function and no module constant is referenced.
 */
export function parseBinding(binding: string): { mods: string[]; key: string } {
  const MODIFIERS = ["Mod", "Shift", "Alt", "Ctrl", "Meta"];
  const mods: string[] = [];
  let rest = binding;
  for (;;) {
    const name = MODIFIERS.find((m) => rest.length > m.length + 1 && rest.startsWith(`${m}-`));
    if (!name) break;
    mods.push(name);
    rest = rest.slice(name.length + 1);
  }
  return { mods, key: rest };
}

/** Human-friendly display, e.g. "Ctrl-Shift-M" → "⌘⇧M" (mac) / "Ctrl+Shift+M". */
export function formatBinding(key: string): string {
  const label = (p: string) => KEY_GLYPH[p] ?? (p.length === 1 ? p.toUpperCase() : p);
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const { mods, key: base } = parseBinding(key);
  if (isMac) {
    const glyph = (p: string) =>
      p === "Mod" ? "⌘" : p === "Shift" ? "⇧" : p === "Alt" ? "⌥" : p === "Ctrl" ? "⌃" : label(p);
    return [...mods.map(glyph), label(base)].join("");
  }
  return [...mods, base].map(label).join("+");
}
