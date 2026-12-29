import { EditorView } from "@codemirror/view";
import { insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { editorApi } from "@/editor/api";
import { enterContinueListItem } from "@/editor/ops";
import { getCM, Vim } from "@/editor/vim/vim";
import { getContextAt, mathRegions } from "@/editor/context";
import { autoFraction } from "@/editor/snippets/autofraction";
import { tryAutoExpand } from "@/editor/snippets/extension";
import { useAppStore } from "@/state/appStore";
import { api, agentApi, type SkillInfo } from "@/lib/tauri";
import type { SkillHint } from "@/agent/skillChip";
import * as actions from "@/app/actions";
import { useCodeStore } from "@/code/store";
import { TranscriptLine } from "@/study/transcript";
import {
  footprintDay,
  footprintRevision,
  setFootprintHistoryForTest,
  setFootprintIndexForTest,
  todayFootprintEntries,
} from "@/footprint/store";
import { FootprintBlock } from "@/footprint/model";
import { documentPath } from "@/editor/docPath";
import { dailyPathFor, isDailyPath } from "@/daily/model";
import { todayStamp } from "@/lib/todoStamp";
import "./harnessCore";
import "./harnessMounts";
import "./harnessAgentModel";
import "./harnessTranscript";
import { TreeRow, LinkPanelState } from "./harnessTypes";

declare global {
  interface Window {
    __view: EditorView;
    __cursor: () => { line: number; col: number; pos: number };
    __setCursor: (line: number, col: number) => void;
    __loadDoc: (text: string) => number;
    __toggleTodo: () => void;
    __cycleHeading: () => void;
    __toggleList: (kind: "bullet" | "numbered") => void;
    __setTypewriter: (on: boolean) => void;
    __setTypewriterPosition: (position: number) => void;
    __enterAt: (text: string, line: number, col: number) => { which: string; after: string };
    /** Repeated Enter (the multi-press version of `__enterAt`), to observe the step-by-step fallback. */
    __enterTimes: (
      text: string,
      line: number,
      col: number,
      times: number,
    ) => { which: string[]; steps: string[]; cursors: { line: number; col: number }[] };
    /** The real file-switch path (setState, the syntax tree is reset), to reproduce/verify the first-frame render. */
    __loadFileDoc: (text: string, path?: string | null) => void;
    /** Set currentFile (commands keyed by file, such as the round-trip memory, need it set explicitly). */
    __setCurrentFile: (path: string | null) => void;
    /** Run the Enter key sequence right after loadDocument -- a deterministic reproduction of the empty-tree window. */
    __enterAfterLoad: (
      text: string,
      line: number,
      col: number,
    ) => { which: string; after: string; cursor: { line: number; col: number } };
    /** Probe for the empty-tree window: isActiveAt / tree coverage. */
    __freshProbe: (
      text: string,
      pos: number,
    ) => {
      activeNeg: boolean;
      activePos: boolean;
      treeLen: number;
      docLen: number;
      treeComplete: boolean;
    };
    __setAutoNumber: (on: boolean) => void;
    __renumber: () => void;
    __undo: () => boolean;
    __redo: () => boolean;
    /** Round-trip jump between the header question and the todo. */
    __jumpHeaderTodos: () => void;
    /** Insert a code block (the language comes from the codeBlockLang setting; a selection wraps the selected lines). */
    __insertCodeBlock: () => void;
    /** Insert a math block (shares the whole-line block insertion geometry with the code block). */
    __insertMathBlock: () => void;
    /** Insert a Callout block (the caret lands right after the `::: ` opening fence, next to the title slot; a selection wraps the selected lines). */
    __insertCallout: () => void;
    /** Change the code block language setting (through the real patchSettings path). */
    __setCodeBlockLang: (lang: string) => void;
    /** The current vim mode; null when vim is not installed (the compartment is empty). */
    __vimMode: () => string | null;
    /** Turn vim on/off according to the setting (same path as the real setting). */
    __setVim: (on: boolean) => void;
    /** Feed a key sequence to the vim engine (the real handleKey path). */
    __vimKeys: (keys: string[]) => { mode: string | null; doc: string; panel: string | null };
    /** A real Tab / Shift+Tab: goes through the CM keymap (snippet session -> matrix -> tabout). */
    __tab: (shift?: boolean, times?: number) => { heads: number[]; docs: string[] };
    /** Real typing (an input.type transaction); the closing-bracket jump-over goes through exactly this. */
    __typeChar: (ch: string) => { doc: string; head: number };
    /** Mount the settings modal (the real component plus the page's own store instance), returns the visible text. */
    __mountSettings: () => Promise<string>;
    /** Mount the real <DrawingCanvas/> on a fake scene (size in px), returns its unmount function once the window is on screen. */
    __mountDrawing: (size: { width: number; height: number }) => Promise<() => void>;
    /** Mount the focus chip (the real component plus the status bar shell), returns the unmount function. */
    __mountFocusChip: (durations?: number[]) => () => void;
    /** Mount the note pane (the real component), returns the status bar text (for layout checks). */
    __mountEditorPane: () => Promise<string>;
    __unmountSettings: () => void;
    /** Call the engine's openNotification directly, returns the bottom panel content (null when there is no panel). */
    __vimNotify: (text: string, durationMs?: number) => string | null;
    /** Profiling entry point: the module instances the page itself loaded (an injected script that uses a dynamic import gets a split instance). */
    __perfHooks: () => {
      getCM: typeof getCM;
      Vim: typeof Vim;
      enterContinueListItem: typeof enterContinueListItem;
      insertNewlineContinueMarkup: typeof insertNewlineContinueMarkup;
      insertNewlineAndIndent: typeof insertNewlineAndIndent;
      mathRegions: typeof mathRegions;
      getContextAt: typeof getContextAt;
      autoFraction: typeof autoFraction;
      tryAutoExpand: typeof tryAutoExpand;
      snippetStore: { enabled: boolean };
    };
    /** A fake vault (in-memory directory tree) plus the real Sidebar (waits for the index to be ready). */
    __mountSidebar: (entries: string[]) => Promise<string[]>;
    /** Really unmount the sidebar (this is the shape of collapsing it with Cmd-\: the component disappears together with its store subscription). */
    __unmountSidebar: () => void;
    /** A fake vault (in-memory directory tree) without the sidebar -- the editor-side chain only needs the vault. */
    __fakeVault: (entries: string[]) => Promise<string[]>;
    /** Mount the real <LinkSuggest/>, returns the unmount function (for A/B measurement). */
    __mountLinkSuggest: () => () => void;
    /** The panel's current render state (null when it is not mounted). */
    __linkPanel: () => LinkPanelState | null;
    /** Install the real keybinding dispatch (globalKeys -> runCommand). */
    __installGlobalKeys: () => void;
    /** The keybinding override table (not written to disk): to verify which region owns a given key. */
    __applyKeyOverrides: (overrides: unknown) => void;
    /** The current tree rows (including the inline rename state). */
    __treeRows: () => TreeRow[];
    /** Run the real newFolder and wait for the chain to settle. */
    __newFolder: (parent?: string, timeoutMs?: number) => Promise<TreeRow[]>;
    /** Type name into the rename input and press Enter. */
    __renameCommit: (name: string) => boolean;
    /** In-memory clipboard: inject content (for the Cmd-C/Cmd-X/Cmd-V assertions of the editor and forms). */
    __setClipboard: (text: string) => void;
    /** Read back the in-memory clipboard (assert the written content after Cmd-C/Cmd-X). */
    __readClipboard: () => string;
    /** The application store (read/drive the sidebar-related state). */
    __store: typeof useAppStore;
    /** The code project store (a fake project can be injected for layout checks). */
    __codeStore: typeof useCodeStore;
    /** The application-level actions (openNote / openWikiLink / goBackLink...). */
    __actions: typeof actions;
    /** The IPC layer (the object the fake vault replaces). */
    __api: typeof api;
    /** The agent IPC methods (mutable): stub a session/send/edit to drive the panel's flow. */
    __agentApi: typeof agentApi;
    /** Mount the real study mode components (AgentPanel + ContentPane), returns the unmount function. */
    __mountStudyLayout: () => () => void;
    /** Mount the code mode layout (agent | code project | notes), returns the unmount function. */
    __mountCodeLayout: () => () => void;
    /** Mount the invest mode layout with a seeded instrument and bars, returns the unmount function. */
    __mountInvestLayout: (options?: {
      viewKind?: "stocks" | "sectors" | "account";
      account?: import("@/invest/types").InvestAccountView | null;
    }) => () => void;
    /** Mount the diff pane over one injected patch, returns the unmount function. */
    __mountDiffView: (patch: string) => () => void;
    /** Mount the diff pane over several injected changed files, returns the unmount function. */
    __mountDiffViewFiles: (files: { path: string; patch: string }[]) => () => void;
    /** Mount the materials switcher overlay (the reading region's ⌘S), returns the unmount function. */
    __mountStudyMaterialsSwitcher: () => () => void;
    /** Mount the study assistant header (a pure presentational component with fake session data), to verify the dropdown/auxiliary bar geometry. */
    __mountAgentHeader: (spec: {
      convs: {
        key: string;
        label: string;
        parent: string | null;
        basedOn: string;
      }[];
      activeKey?: string;
      width?: number;
      /** Conversation font scale (--agent-fs, 1 by default). */
      fontScale?: number;
      /** The highlight tool is on (its button shows the active state). */
      highlightTool?: boolean;
    }) => () => void;
    /** Mount the real agent composer over a fake panel (no backend), to measure the skill pill and hint. The host turns data-ready="1" once the prompt is set. */
    __mountAgentComposer: (spec?: {
      text?: string;
      skills?: (string | SkillHint)[];
      width?: number;
    }) => () => void;
    /** Mount the real composer footnote (provider quota + context ring + model + send), to measure the footer row. */
    __mountAgentMeta: (spec?: {
      width?: number;
      quota?: {
        providerId: string;
        providerName: string;
        remainingPercent: number;
        windows: { label: string; remainingPercent: number }[];
      } | null;
      usageRequests?: { at: number; model: string; input: number; cacheRead: number }[];
    }) => () => void;
    /** Mount the real skill settings tab with stub rows (exact frontmatter flags), to verify the visibility badges. */
    __mountAgentSkillsTab: (skills: SkillInfo[]) => () => void;
    /** Mount the real model settings tab with an in-memory two-provider catalog. */
    __mountAgentModelTab: (mode?: "coding" | "creative" | "study" | "invest") => () => void;
    /** Mount the real project management view (project list / card lane / daily notes), returns the unmount function.
     *  contents preloads the file contents of the fake vault (vault-relative path -> text). */
    __mountProjects: (entries: string[], contents?: Record<string, string>) => Promise<() => void>;
    /** Run one command (the direct entry point of the keybinding chain, bypassing the synthesized keydown). */
    __runCommand: (id: string) => void;
    /** Read the document text of the focused editor (project card / daily note). */
    __paneDoc: () => string | null;
    /** The text of a line (1-based) in the focused editor. */
    __paneLine: (line: number) => string | null;
    /** Put the focused editor at a line and column (1-based line, 0-based column). */
    __paneCursor: (line: number, col?: number) => void;
    /** The file path of the currently focused editor. */
    __panePath: () => string | null;
    /** The focused editor instance (the project view has two: the project card / the daily note). */
    __editorApi: typeof editorApi;
    /**
     * Seed the remembered cursor positions (the map the remember-cursor-position
     * replay reads). `rememberCursorPosition` writes it, but a test needs to
     * start from a known value.
     */
    __setCursorMemory: (positions: Record<string, { pos: number; scroll: number }>) => void;
    /** The remembered cursor positions as they are now (read back after a save). */
    __cursorMemory: () => Record<string, { pos: number; scroll: number }>;
    /** Replace a line (1-based) of the focused editor, to simulate "editing a todo in the daily note". */
    __paneReplaceLine: (line: number, text: string) => void;
    /** Study mode PDF verification: inject a PDF's bytes and open the reader (mount the study layout first). */
    __openStudyPdf: (base64: string, relPath?: string, annotationsJson?: string) => Promise<string>;
    /** Read the content of a file in the fake vault (for the annotation persistence assertions); null when it does not exist. */
    __readFakeFile: (path: string) => string | null;
    /** The mini markdown renderer for study mode agent replies (returns HTML). */
    __renderAgentMd: (text: string) => string;
    /** Mount one real HtmlPreview (the live render of an agent `html` code block); returns the unmount function. */
    __mountHtmlPreview: (code: string) => () => void;
    /**
     * Mount the real agent transcript with one synthetic assistant turn built
     * through the real model helpers; returns the unmount function. Verifies
     * the work rows' stream order (thinking / narration / tool calls) in the
     * real DOM without a backend.
     */
    __mountAgentTranscript: (spec: {
      rows: (
        | { kind: "thinking"; text: string }
        | { kind: "text"; text: string }
        | { kind: "tool"; id: string; name: string; input?: unknown; output?: string; ok?: boolean }
      )[];
      /** Mark the turn as live (the work section starts open). */
      busy?: boolean;
      width?: number;
      /** The directory relative file paths resolve against (see `FileRootContext`). */
      fileRoot?: string | null;
      /** Highlights the panel would hold for this conversation (anchored to the single entry). */
      highlights?: { quote: string; prefix?: string; suffix?: string; offset?: number }[];
      /** The highlight tool is on. */
      highlightTool?: boolean;
    }) => () => void;
    /**
     * Mount the real assistant transcript, so the rendered row order (prose at
     * its stream position, answer outside the work section) can be read from
     * the DOM; returns the unmount function.
     *
     * `rows` builds one live turn through the real model helpers (the shape a
     * coding session streams: thinking, prose, tool call, prose, …).
     * `streaming` keeps the work section open, the way a live turn shows it.
     */
    __mountTranscript: (
      lines?: TranscriptLine[],
      opts?: {
        streaming?: boolean;
        rows?: (
          | { kind: "think"; text: string }
          | { kind: "text"; text: string }
          | { kind: "tool"; id: string; name: string; input?: unknown; output?: string }
        )[];
        /**
         * A dispatched subagent: the Agent row of `rows` (id = the card's
         * toolUseId) is drawn as the real SubagentCard, its preview fed with
         * these entries. open / stop land in the host's dataset.lastAction
         * (`open:<convKey>` / `stop:<agentId>`).
         */
        agent?: {
          agentId?: string;
          toolUseId?: string;
          label: string;
          model?: string;
          status?: "running" | "done" | "failed" | "stopped";
          startedAt?: number;
          tokens?: number | null;
          report?: string;
          output?: string;
          entries?: { role: "user" | "assistant" | "notice"; text: string }[];
        };
        /**
         * The "edit and resend" handle: `editTarget` is the row drawn with the
         * handle (the last user message), `editingIndex` the one loaded in the
         * composer (its row says "✎ 编辑中" instead). A click lands in the
         * host's dataset.lastAction as `edit:<index>`.
         */
        editTarget?: number | null;
        editingIndex?: number | null;
      },
    ) => () => void;
    /**
     * The streaming pipeline probe: mounts the real transcript and reducer and
     * feeds them a scripted bursty stream through the chosen pipeline, using
     * manual frames (no rAF, so a background tab measures honestly). `run`
     * returns the per-frame reveal picture: the largest jump in visible
     * characters, the frame count and the time to the full text.
     */
    __mountStreamProbe: (spec: {
      /** How many bursts to send (default 20). */
      bursts?: number;
      /** Characters per burst (default 30). */
      burstSize?: number;
      /** Milliseconds between bursts (default 100). */
      intervalMs?: number;
      width?: number;
    }) => {
      run: () => {
        pipeline: string;
        total: number;
        frames: number;
        maxJump: number;
        timeToFinal: number;
        samples: { t: number; len: number }[];
      };
      unmount: () => void;
    };
    /**
     * The todo panel above the composer: the real AgentTodos with a fake list.
     * The click lands in the host's dataset.lastAction (`toggle:open` /
     * `toggle:closed`).
     */
    __mountAgentTodos: (spec: {
      todos: {
        content: string;
        status: "pending" | "in_progress" | "completed";
        active_form?: string;
      }[];
      width?: number;
    }) => () => void;
    /** The syntax tree node names of the current document (for debugging). */
    __treeNames: () => string[];
    /** The syntax tree node names@range of a given line (1-based) (for debugging the render chain). */
    __treeAt: (line: number) => string[];
    /** Every decoration of the current view (widget class name/line class + range), grouped by source (for debugging the render chain). */
    __decos: () => Record<string, string[]>;
    /** Inject a fake footprint index (bypassing the baseline/rotation by building the module singleton directly and broadcasting).
     *  With a day, the injected index is that historical day's frozen archive. */
    __setFootprints: (entries: { path: string; blocks: FootprintBlock[] }[], day?: string) => void;
    /** Footprint debugging entry point: the internal state of the same-origin instance in the app. */
    __fpDebug: () => {
      vault: string | null;
      entries: { path: string; blocks: FootprintBlock[] }[];
      day: string | null;
      revision: number;
      docPath: string | null;
      wantDaily: string | null;
      isDaily: boolean | null;
    };
  }
}

window.__treeNames = () => {
  const names: string[] = [];
  const walk = (
    node: { name: string; from: number; to: number; firstChild: unknown; nextSibling: unknown },
    depth: number,
  ) => {
    names.push("  ".repeat(depth) + node.name);
    for (
      let child = node.firstChild as typeof node;
      child;
      child = child.nextSibling as typeof node
    ) {
      walk(child, depth + 1);
    }
  };
  const tree = syntaxTree(editorApi.view!.state);
  walk(tree.topNode, 0);
  return names;
};

window.__treeAt = (line) => {
  const view = editorApi.view!;
  const doc = view.state.doc;
  const l = doc.line(Math.min(Math.max(1, line), doc.lines));
  const names: string[] = [];
  syntaxTree(view.state).iterate({
    from: l.from,
    to: l.to,
    enter: (node) => {
      names.push(`${node.name}@${node.from}-${node.to}`);
      return true;
    },
  });
  return names;
};

window.__decos = () => {
  const view = editorApi.view!;
  const doc = view.state.doc;
  const grouped: Record<string, string[]> = {};
  for (const set of view.state.facet(EditorView.decorations)) {
    if (
      typeof set !== "object" ||
      set === null ||
      typeof (set as { between?: unknown }).between !== "function"
    )
      continue;
    const label =
      (set as { debugSource?: string }).debugSource ?? `set@${(set as object).constructor.name}`;
    const out = grouped[label] ?? (grouped[label] = []);
    set.between(0, doc.length, (from, to, deco) => {
      const kind =
        (deco as { widget?: { constructor: { name: string } } }).widget?.constructor.name ??
        (deco as { class?: string }).class ??
        "line";
      out.push(`${kind} ${from}..${to}`);
    });
  }
  return grouped;
};

/** Inject a fake footprint index (use it with __loadFileDoc to open today's daily note path, to verify the footprint area rendering/folding/jumping);
 *  with a day, a historical day's archive is injected (open that day's daily note to verify the historical aggregation). */
window.__setFootprints = (entries, day) => {
  const vault = useAppStore.getState().vaultPath;
  if (!vault) throw new Error("no vault: call __fakeVault([...]) first");
  const index = new Map(entries.map((e) => [e.path, e.blocks]));
  if (day) setFootprintHistoryForTest(vault, day, index);
  else setFootprintIndexForTest(vault, index);
};

/** Footprint debugging entry point: the internal state of the same-origin instance in the app (docPath/index/decision inputs). */
window.__fpDebug = () => {
  const vault = useAppStore.getState().vaultPath;
  return {
    vault,
    entries: todayFootprintEntries(),
    day: footprintDay(),
    revision: footprintRevision(),
    docPath: documentPath(editorApi.view!.state),
    wantDaily: vault ? dailyPathFor(vault, todayStamp()) : null,
    isDaily:
      documentPath(editorApi.view!.state) !== null
        ? isDailyPath(documentPath(editorApi.view!.state)!)
        : null,
  };
};
