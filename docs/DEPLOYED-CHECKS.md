# Deployed-only checks

A short list of behaviors no automated layer can reach on macOS: the embedded
E2E WebDriver drives the app's webview but not the window server, and browser
mode fakes the native side entirely. They are **not untestable** — they are
checked against the deployed app, one row at a time, before a release is
called done.

Evidence rule: fill the last column with a date and one line of what you saw
("2026-11-18: focus lock covered every space; Escape restored the editor").
An empty column on a release that touched that subsystem is a blocker, not a
formality — these are the exact areas the blind-test rounds found breakage
that 3,300+ green tests did not see.

| Behavior | Trigger | Expected | Last verified |
|---|---|---|---|
| Pomodoro focus lock takes over the screen | start a focus session | window sits above everything; timer visible; the event tap hard-locks input | — |
| Focus unlock restores the world | end the session / Escape | previous windows, level and cursor restored | — |
| Focus entry re-derives the cursor | start a focus session with the pointer resting over a control and do not move it; repeat from a background window and at a scheduled start; then end the session with the pointer resting | the pointer takes the shape of the element under it in the locked window immediately, and the restored window's shape after unlock (no hand or I-beam stuck from the pre-lock element and no stale hit from the pre-resize coordinates); the locked window is active and key | — |
| Window geometry changes re-derive the cursor | with the pointer resting over a button or the editor, move or resize the main window without moving the pointer; repeat with a restored window bounds change | the pointer shows the shape of the element that landed under it at once (the page re-hit-tests after the synthetic move; the old client coordinates are never used) | — |
| Clicking a tool re-derives the cursor | put the pointer over the PDF highlighter button and click without moving the pointer; repeat with the study web page's 高亮 / 文字 buttons | the pointer takes the tool's cursor at once — the pressed button and then the page show the annotation cursor, with no hand or I-beam left over from before the click | — |
| IME context switch follows editor focus | click across markdown, code and zh text | the system IME matches the context; a switch deferred by a busy context lands once the context is ready (no stuck Latin/zh state) | — |
| Cursor holds still on repeated moves | move the pointer slowly across a mermaid zoom card (agent transcript, code preview) and over a PDF with the highlighter tool active | `zoom-in` and the image cursor stay steady — no per-move re-set flicker, no arrow flashing between moves (one cursor object per shape, core type and picture in commands/cursor) | — |
| Cursor follows the element under the pointer | with a PDF open, click the highlighter, then move from that active button to the page and to the notes column; repeat on a study web page with the annotation tools | the selected tool button and the page show the annotation cursor immediately, other controls keep the hand, notes use the I-beam; leaving annotation mode restores the page's own cursors. No stuck cursor outside its region (the page resolves the CSS under the pointer through lib/pointerOwner and the native layer paints exactly that shape) | — |
| Mermaid card shows zoom-in and gives the pointer back | hover a mermaid card in the agent transcript, then move off it onto prose and onto a code-mode button | the card shows the zoom-in glass (a plus, not a minus); leaving it restores the I-beam or the hand at once, with no glass left behind | — |
| Code sidebar buttons show the hand | in code mode move along the project and session rows and over 新建会话 / 归档 / 移除 | every row and action button shows the hand on hover, with no click needed | — |
| Dividers resize without a click first | move onto a code/study/projects divider from the pane beside it | the column-resize cursor appears on hover, before any click or drag | — |
| Cursor follows the gesture across panes | start a divider drag (study, projects, code terminal, PDF outline), resize or move the drawing window, pan a zoomed Mermaid diagram, then move over the PDF page, the notes editor, a button and the agent composer without releasing | the whole window keeps the gesture's cursor until release; the cursor returns to the element's own shape at once on release | — |
| Divider drag over the native study preview | start the content/notes divider drag and move the pointer onto the web page's native view | the CSS gesture lock cannot reach a native child webview: if the page's own I-beam or hand wins there, record it as the known boundary; extending the contract to native is a separate change | — |
| Keyboard and crop changes re-derive the cursor | select the PDF highlighter and press Esc without moving the pointer; enter 框选 and press Esc; repeat while the pointer rests over an active tool button | the cursor switches to the element under the pointer at once (thin I-beam, arrow), with no heavier I-beam or crosshair left behind until a mouse move | — |
| Cursor follows a scroll under a stationary pointer | put the pointer over a mermaid zoom card, the PDF page and the notes column in turn, then scroll with the wheel or trackpad without moving the pointer | the shape follows the content that lands under the pointer at once — no zoom-in, annotation cursor or I-beam left over from the element that scrolled away (the owner resolves again on scroll; an unowned child webview is re-hit-tested by the native nudge) | — |
| Cursor returns after switching back | put the pointer over the PDF page with the highlighter active, a mermaid zoom card or the editor, switch to another app, then come back without moving the pointer | the same cursor is on screen immediately (the owned shape is re-asserted on activation and key change; an unowned view replays its last request) | — |
| PDF render + annotations in study mode | open a PDF, draw annotations | pages render, strokes persist across reopen | — |
| Child preview windows (study / creative) | open a preview, resize the main window | the preview window follows bounds and stays on top of nothing it shouldn't | — |
| Global shortcut → daily note | press the daily-note hotkey | the note is created/opened even when the app is not frontmost | — |
| Window bounds restore across relaunch | move the window, quit, relaunch | geometry reopens as stored (resolved through the same data-dir) | — |
| Invest divider double-click reset | double-click each divider | widths return to 280/680 defaults (the drag gesture itself is locked by the E2E spec; the embedded WebKitWebDriver never synthesizes `dblclick`, so this stays a real-gesture check) | — |
| Settings dialog renders every tab and persists an edit | open settings, visit every tab, change a value, close and reopen | every tab renders; the change survives the reopen and the next launch | — |
| Quick add and quick todo modals create the note | press the quick-add / quick-todo hotkey, enter text, confirm | the modal closes and the text lands in today's daily note | — |
| Kanban project board renders and persists a card move | open a project, move a card between columns | the card moves, the project file records the new column, and a reopen shows it there | — |
| Quick switcher opens a note | press its hotkey, type a note name, confirm | the list filters by path and the selected note opens | — |
| Session switcher lists project sessions | press its chord in the Agent panel, type a project name | sessions group under the project header, newest first, and the picked one opens in its project | — |
| Compaction is visible while it runs and after a restart | send a long conversation past the auto-compact threshold (or run `/compact`) | a labelled "正在压缩上下文…" strip shows during the summary request; a boundary row with the history counts appears afterwards, its summary expands, and the row is still there after relaunch | — |
| Context menu performs the note actions | right-click a file in the sidebar, rename and delete | rename applies inline and the file moves; delete removes it and the tree refreshes | — |
| Config JSON pane opens and saves | open the config file in the JSON pane, edit and save | the pane validates, saves, and the next launch reads the change | — |

Maintenance: add a row when a fix lands in native-only territory (window
levels, event taps, IME/TIS, webview chrome); say in the PR which row it
belongs to.
