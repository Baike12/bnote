import { DEFAULT_LATEX_CONFIG, type LatexConfig } from "@/editor/snippets/config";
import { DEFAULT_TYPEWRITER_POSITION } from "@/editor/typewriterPosition";
import { TREE_DEFAULT_WIDTH } from "@/code/treeWidth";
import { TERM_DEFAULT_HEIGHT } from "@/code/term/tabs";
import { CODE_FONT_DEFAULT } from "@/code/fontSize";
import { DEFAULT_PROJECTS_WIDTH } from "@/code/projectsWidth";
import { DRAWING_DEFAULT_HEIGHT, DRAWING_DEFAULT_WIDTH } from "@/app/drawingWindow";
import { arrangedMode, DEFAULT_AGENT_WIDTH, DEFAULT_CONTENT_WIDTH } from "@/study/layoutModel";
import { DEFAULT_DAILY_WIDTH, DEFAULT_SIDE_WIDTH } from "@/projects/layoutModel";
import {
  DEFAULT_INVEST_AGENT_WIDTH,
  DEFAULT_INVEST_CONTENT_WIDTH,
  DEFAULT_INVEST_DETAIL_HEIGHT,
  DEFAULT_INVEST_LIST_WIDTH,
} from "@/invest/layoutModel";
import { AgentImage } from "@/study/agentImages";
import { DEFAULT_CODE_VIM, type CodeVimMode } from "./codeVim";

export interface ImeSettings {
  /** The master switch of the automatic input source switching (follows the vim mode + Chinese input fields; macOS only) */
  enabled: boolean;
  /** Switch to the insert input source automatically while a Chinese input field is focused (study assistant / PDF annotations) */
  chineseFields: boolean;
  /** The id of the input source used in insert mode */
  insertSource: string;
  /** The id of the input source used in normal / visual mode */
  normalSource: string;
  /** Keep the English input source when entering insert mode with the cursor inside a formula (formula content is ASCII) */
  mathKeepsEnglish: boolean;
  /** Keep the English input source when entering insert mode with the cursor inside a fenced code block (code is ASCII) */
  codeKeepsEnglish: boolean;
}

/** A quick-add command: create a new note in a given folder with one click (modelled on Obsidian QuickAdd). */
export interface QuickAddCommand {
  /** The command name, e.g. "add bnote file" */
  name: string;
  /** The target folder below the vault root, supports the "a/b" sub-path; it is created when missing */
  folder: string;
  /** The template file (vault-relative path, usually in the folder configured under "Settings → Templates"); empty = no template */
  template?: string;
}

/** Multi-device sync of the Daily folder through a b-todo server (end-to-end encrypted; the key stays in this config file). */
export interface DailySyncSettings {
  /** Master switch: off = no connection is made and nothing else in the app changes. */
  enabled: boolean;
  /** The b-todo endpoint derived from the remote base URL, e.g.
   *  `https://realbaike.tech/bnote/todo`. Settings → 远程访问 owns the base URL;
   *  this value is corrected at startup and on save. */
  server: string;
  /** The shared sync key provisioned at server setup; never leaves this machine except as a derived token. */
  key: string;
}

/** Daily notes: heading numbering (their own switch) plus the sync configuration. The document template is fixed in code (see daily/model). */
export interface DailySettings {
  /** Heading auto-numbering inside a daily note; off by default - the fixed template headings (待办 / 重要紧急 / 足迹 …) read best unnumbered, and the global switch must not number them behind the user's back. */
  numberHeadings: boolean;
  sync: DailySyncSettings;
}

/** The UI theme: dark is the default when no data-theme attribute is set; light goes through the [data-theme="light"]
 *  variable overrides (tokens.css is the single source of color). */
export type ThemeName = "dark" | "light";

export interface Settings {
  vim: boolean;
  /**
   * The vim switch of the code editor: "inherit" follows the notes `vim`,
   * "on" / "off" pin it. The two habits can differ, but the global switch is
   * the one the user thinks in, so following is the default.
   */
  codeVim: CodeVimMode;
  /**
   * Whether the code editor wraps lines.
   *
   * The middle column is that narrow (620px by default, only 430px with the
   * file tree expanded), and without wrapping long lines can only be read
   * by scrolling sideways. Wrapping is the default; files that must align by
   * column can turn it off temporarily (⌥Z).
   */
  codeWrap: boolean;
  /**
   * Whether a markdown file opens **rendered** in code mode instead of as its
   * source. A per-tab toggle (⌘⇧V, the tab's "渲染" button) overrides it for
   * the tab's lifetime; this setting only decides the state a file starts in.
   */
  codeMarkdownPreview: boolean;
  /**
   * How many file tabs the code pane keeps open. Opening one more evicts the
   * oldest tab through the same close path as its × (a dirty buffer is
   * written, never dropped); the tab strip is a place to return to, not an
   * unbounded history.
   */
  codeTabLimit: number;
  /**
   * The width of the file tree (px). The editor takes the remaining width;
   * when the middle column narrows, the CSS clamp shrinks the display
   * without changing this preference. Drag the right edge of the file tree
   * to resize, double-click to reset.
   */
  codeTreeWidth: number;
  /**
   * The height of the terminal drawer at the bottom of the code pane (px).
   * The editor takes the rest; CSS clamps the display when the pane is short.
   * Drag the drawer's top edge to resize, double-click to reset.
   */
  codeTermHeight: number;
  /**
   * Global overrides for the language servers: languageId → launch command.
   *
   * The built-in defaults cover common languages such as ts / rust / go /
   * python; what is changed here is "which executable to use and with which
   * arguments". A project can put another layer in `.agents/lsp.json` (it
   * follows the vault, so a team shares it).
   */
  codeLspServers: Record<string, { command: string; args?: string[] }>;
  /**
   * The font size of the code pane in px (10–20, half-pixel steps). One value
   * covers the code editor, the JSON editor and the integrated terminal; the
   * note editor has its own `fontSize`.
   */
  codeFontSize: number;
  typewriter: boolean;
  /** The vertical cursor position of typewriter mode (a ratio of the viewport height, 0.5 = vertically centered, 20%–80%). */
  typewriterPosition: number;
  livePreview: boolean;
  mathPreview: boolean;
  snippets: boolean;
  autoSave: boolean;
  /** Auto numbering of headings: when a heading is set, renumber by level as 1 / 1.1 / 1.1.2 */
  autoNumberHeadings: boolean;
  /** The language identifier prefilled by "insert code block"; an empty string = no language */
  codeBlockLang: string;
  /** The UI theme (the whole variable set: editor + sidebar + overlays + syntax highlighting) */
  theme: ThemeName;
  /**
   * The three columns of study mode: left "study assistant", middle
   * "content", right "notes". The assistant and content widths are fixed
   * pixel values and the notes column takes the remaining width — dragging
   * the window leaves the first two columns alone, so the PDF page size and
   * the visible content do not jitter with the window. When the window is
   * too narrow the CSS shrinks the display.
   * The legacy ratio form / three-column arrays are converted once by
   * normalizeContentWidth when loading.
   */
  studyAgentWidth: number;
  studyContentWidth: number;
  /**
   * The code mode columns: agent (left) and code project (middle), in pixels.
   * Same discipline as the study columns — the notes column takes the rest,
   * and CSS clamps the display when the window is narrow.
   */
  codeAgentWidth: number;
  codeContentWidth: number;
  /**
   * The leftmost column of code mode: the project-and-session sidebar, in
   * pixels. It is the only column left of the agent, so its divider transfers
   * width between itself and the agent column; the rest stays put.
   */
  codeProjectsWidth: number;
  /** Whether the project-and-session sidebar of code mode is shown. */
  codeProjectsOpen: boolean;
  /**
   * Whether code mode uses the pure layout: two columns, agent left and
   * content right, with the projects rail kept. Normal mode is the full
   * arrangement (projects | agent | content | notes, with the focused swaps).
   * The notes pane stays mounted in pure mode, so switching back keeps its
   * document and undo history.
   */
  codePureMode: boolean;
  /**
   * Whether the notes column is locked to its right-hand position: it no
   * longer takes part in the focused swaps (`mainColumn` never becomes
   * "notes"), while the assistant and content can still trade the left and
   * middle columns. The notes remain editable in place.
   */
  notesPositionLocked: boolean;
  /**
   * The three columns of the project view: left "project navigation", middle
   * "project board", right "journal". The navigation and journal widths are
   * pixel values and the board takes the remaining width — dragging the
   * window only changes the board, so the journal's wrap width and the
   * number of columns it fits do not jitter with the window. When the
   * window is too narrow the CSS clamp shrinks the display.
   */
  projectsSideWidth: number;
  projectsDailyWidth: number;
  /**
   * The invest mode columns: instrument-list rail, agent analysis, middle
   * "K-line + details", right "notes". Same pixel discipline as the other
   * layouts — the notes column takes the rest.
   */
  investListWidth: number;
  investAgentWidth: number;
  investContentWidth: number;
  /**
   * The invest middle column's vertical split: 0 = the golden-ratio default
   * (detail panel 61.8%, chart 38.2%); a positive value is the dragged detail
   * height in px. The divider between the chart and the detail panel writes it.
   */
  investDetailHeight: number;
  /** The eye-care paper color of PDFs in study mode (a light green paper). */
  studyEyeCare: boolean;
  /** The ratio of the visible height scrolled per page turn in study mode (shared by PDF and web, 0.5 by default). */
  studyPageStep: number;
  /** The page zoom of the web preview in study mode (1 = 100%, 50%–300%). */
  studyWebZoom: number;
  /**
   * The composer's permission mode for agent tool calls:
   * `confirm` asks before every file change and shell command, `auto` runs
   * autonomously and only asks for a recognized dangerous command, `full`
   * never asks, `plan` is read-only research until the plan is approved.
   */
  agentPermissionMode: "confirm" | "auto" | "full" | "plan";
  /**
   * What Enter does while a turn is still generating: `queue` keeps the
   * message until the turn ends and then sends it, `interrupt` stops the turn
   * first and sends at once (Claude Code's interrupt-and-send; the partial
   * reply stays in the context).
   */
  agentSendWhileBusy: "queue" | "steer" | "start";
  /**
   * The conversation font scale of the study assistant (1 = 100%, 85%–160%).
   * The body baseline is 15px × this factor, and headings / code / tool
   * rows are derived with the same ratio; the "Aa" in the header adjusts
   * it and the readout is a percentage.
   */
  agentFontScale: number;
  /**
   * The master switch of select-to-translate in study mode. Once off, PDF
   * and web pages do not respond to a selection; once on, a single word is
   * only looked up in the built-in dictionary and two or more words call
   * the translation API.
   */
  studyTranslate: { enabled: boolean };
  fontSize: number;
  /**
   * The size the drawing canvas opens with (px): the Excalidraw canvas is a
   * rounded floating window, not a full-screen overlay. Dragging its edge
   * writes the same preference back, so "adjusted" and "default" are one
   * value; the display is clamped to the viewport, the preference is not.
   */
  drawingWidth: number;
  drawingHeight: number;
  ime: ImeSettings;
  /** The LaTeX Suite feature switches (aligned with obsidian-latex-suite, see editor/snippets/config) */
  latex: LatexConfig;
  quickAdd: QuickAddCommand[];
  /**
   * The templates folder (vault-relative path). The files in it can be
   * picked as a template by the quick-add commands and by the daily note;
   * empty = not configured.
   */
  templatesDir: string;
  /** The daily note config (the initial content of a new daily note, etc.). */
  daily: DailySettings;
}

export const DEFAULT_SETTINGS: Settings = {
  vim: false,
  codeVim: DEFAULT_CODE_VIM,
  codeWrap: true,
  codeMarkdownPreview: false,
  codeTabLimit: 5,
  codeTreeWidth: TREE_DEFAULT_WIDTH,
  codeTermHeight: TERM_DEFAULT_HEIGHT,
  codeLspServers: {},
  codeFontSize: CODE_FONT_DEFAULT,
  typewriter: false,
  typewriterPosition: DEFAULT_TYPEWRITER_POSITION,
  livePreview: true,
  mathPreview: true,
  snippets: true,
  autoSave: true,
  autoNumberHeadings: false,
  codeBlockLang: "ts",
  theme: "dark",
  studyAgentWidth: DEFAULT_AGENT_WIDTH,
  studyContentWidth: DEFAULT_CONTENT_WIDTH,
  codeAgentWidth: DEFAULT_AGENT_WIDTH,
  codeContentWidth: DEFAULT_CONTENT_WIDTH,
  codeProjectsWidth: DEFAULT_PROJECTS_WIDTH,
  codeProjectsOpen: true,
  codePureMode: false,
  notesPositionLocked: false,
  projectsSideWidth: DEFAULT_SIDE_WIDTH,
  projectsDailyWidth: DEFAULT_DAILY_WIDTH,
  investListWidth: DEFAULT_INVEST_LIST_WIDTH,
  investAgentWidth: DEFAULT_INVEST_AGENT_WIDTH,
  investContentWidth: DEFAULT_INVEST_CONTENT_WIDTH,
  investDetailHeight: DEFAULT_INVEST_DETAIL_HEIGHT,
  studyEyeCare: false,
  studyPageStep: 0.5,
  studyWebZoom: 1,
  agentFontScale: 1,
  agentPermissionMode: "auto",
  agentSendWhileBusy: "queue",
  studyTranslate: { enabled: false },
  fontSize: 16,
  drawingWidth: DRAWING_DEFAULT_WIDTH,
  drawingHeight: DRAWING_DEFAULT_HEIGHT,
  ime: {
    enabled: true,
    chineseFields: true,
    insertSource: "com.sogou.inputmethod.sogou.pinyin",
    normalSource: "com.apple.keylayout.ABC",
    mathKeepsEnglish: true,
    codeKeepsEnglish: true,
  },
  latex: { ...DEFAULT_LATEX_CONFIG },
  quickAdd: [],
  templatesDir: "",
  daily: {
    numberHeadings: false,
    sync: { enabled: false, server: "https://realbaike.tech/bnote/todo", key: "" },
  },
};

export type ModalKind =
  | "switcher"
  | "session-switcher"
  | "study-materials"
  | "palette"
  | "settings"
  | "quickadd"
  | "quicktodo"
  | "schedules"
  | null;

/**
 * One canvas session: the canvas is a full-screen overlay and while it is
 * open the command keybindings only let through the quick switcher / command
 * palette (see the canvas mode in globalKeys). An isNew session inserts the
 * finished drawing as a plain image embed at originPos when returning to the
 * source note — the insert happens during the finalization, not when the
 * canvas is opened.
 */
export interface DrawingSession {
  /** The absolute path of the drawing file (the single truth on disk, the canvas writes it on every save). */
  path: string;
  /** A file created in this session: when nothing was drawn, the file is deleted during the finalization. */
  isNew: boolean;
  /** The source note (the current note at ⌘D); the target of the embed fill-back. */
  originNote: string | null;
  /** The cursor position at ⌘D; the insertion point of the fill-back. null when an existing drawing is edited. */
  originPos: number | null;
}

/** The anchor of the link suggest panel: the viewport coordinates of the cursor's line (the panel uses them directly with position: fixed). */
export interface LinkAnchor {
  left: number;
  top: number;
  bottom: number;
}

/** One link hop: from → to. */
export interface LinkHop {
  from: string;
  to: string;
}

/**
 * The shape of the main area. Exactly one shape exists at a time: putting it in
 * the type makes "study mode and code mode at once" unrepresentable, which the
 * three separate booleans this replaces could not do.
 */
export type AppMode = "notes" | "study" | "code" | "projects" | "invest";

/**
 * Whether the mode's main area is the three-column workspace (assistant |
 * middle | notes): study, code and invest mount it, the notes / project views
 * replace it. The middle column's occupant is the mode's own slot in
 * `mainColumns` (the assistant, the content or the notes column — study and
 * code order all three columns by it, the invest workspace swaps the
 * assistant and the chart and keeps its list rail and notes put); the
 * assistant column's focus commands and the page-turn target both read that
 * state. One predicate owns "which modes have an arrangement" (arrangedMode).
 */
export function hasThreeColumnLayout(mode: AppMode): boolean {
  return arrangedMode(mode) !== null;
}

/** The code project open in code mode (the repository is independent of the vault). */
export interface CodeProjectRef {
  path: string;
  title: string;
}

/** The commands the study assistant panel can execute (signalled by the keybinding/command layer; the panel runs them itself). */
export type AgentPanelCommand =
  | "new"
  | "fork"
  | "back"
  | "history"
  | "focus-input"
  | "attach-images"
  | "toggle-creative"
  /** Cycle the model provider of this mode (the new selection is remembered for new sessions). */
  | "switch-provider"
  /** Type a "/" into the input box so the command / skill picker opens (the shortcut form of typing it). */
  | "slash-command";

/** What a panel command carries besides its kind. */
export interface AgentPanelPayload {
  /** The image payload of attach-images (the reading region screenshot goes here, bypassing the system clipboard). */
  images?: AgentImage[];
  /**
   * Text spliced into the input box before focusing it — a quoted code
   * selection. It travels with the focus command so "insert the quote" and
   * "focus the box" are one action, not two signals that could interleave.
   */
  insert?: string;
}

export interface AgentPanelCommandRequest extends AgentPanelPayload {
  seq: number;
  kind: AgentPanelCommand;
}
