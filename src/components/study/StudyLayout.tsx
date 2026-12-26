import { useEffect, useRef } from "react";
import { AgentSlot } from "../agent/AgentWorkspace";
import { ContentPane } from "./ContentPane";
import { CreativePreview } from "./CreativePreview";
import { EditorPane } from "../EditorPane";
import { JsonFilePane } from "../JsonFilePane";
import { DEFAULT_SETTINGS, selectMainColumn, useAppStore } from "@/state/appStore";
import { fileName, isJsonPath } from "@/lib/path";
import { focusedClass, leftDividerWidths, middleDividerWidth } from "@/study/layoutModel";
import { columnsInOrder } from "../layoutColumns";
import { startSplitDrag } from "../splitDrag";
import { releaseColumnCaret } from "@/lib/columnCaret";
import { regionFromTarget } from "@/commands/globalKeys";

/**
 * Study-mode three-column layout: agent (left) + content (middle) + notes
 * (right), with a draggable divider on each edge of the content column.
 *
 * The widths belong to the **columns**, not to the panes: the left column and
 * the middle column are stored in pixels in the settings
 * (`studyAgentWidth` / `studyContentWidth`), the notes column takes the rest.
 * Dragging the window edge only changes the notes column, the first two stay,
 * so the content width of the notes and agent panes and the PDF page size
 * remain stable. When the window gets too narrow, the CSS clamp shrinks the
 * first two columns (see --agent-w / --content-w in study.css) without
 * touching the stored preference.
 *
 * Because the widths belong to the columns, the focused arrangement (the pane
 * the user works in takes the middle, see mainColumn) resizes every pane to
 * the column it moved into: the three columns keep exactly the widths they
 * had. Dragging a divider follows the same rule — a divider always edits the
 * columns it separates, whichever pane is currently sitting there.
 *
 * Dragging a divider only moves the two adjacent columns: the width is
 * transferred between them, the column that is not adjacent stays put
 * (dragging left|middle does not move the notes column, dragging middle|notes
 * does not move the left column). The minimum width of a column is 10% of the
 * layout width and the divider is stopped at the limit (see layoutModel).
 *
 * During the drag the pixels go straight into CSS variables (no setState):
 * the panes hold CodeMirror instances and a 60 Hz re-render is far too
 * expensive; the value is committed once, on pointerup. The drag is computed
 * from the **offset**: the origin is where the divider currently sits, so
 * grabbing it 4 px off does not make it jump.
 *
 * All three columns stay **mounted permanently**: the agent panel and the
 * notes editor live in the tree the whole time, so switching content or
 * turning a page causes zero remounts and zero re-measures, and CodeMirror's
 * decorations and scroll position survive untouched. That is a feel
 * requirement, not an optimization.
 *
 * All three column headers carry `data-tauri-drag-region="deep"` (the
 * AgentPanel header / notes head): the title bar (Overlay style) is not
 * rendered at all in study mode, without it not a single spot of the window
 * could be dragged. `deep` rather than the bare attribute, because the bare
 * attribute only counts a direct press on the element that carries it, not
 * on the title text (a child span); `deep` walks the whole subtree, while
 * Tauri's drag.js stops at clickable elements (button/input/...) on its own,
 * so the buttons in the header stay clickable.
 *
 * The macOS traffic lights sit on top of the leftmost header, and the focused
 * arrangement changes which column that is: the clearance is `--study-lead`
 * and is applied to the agent header by default (and while the notes hold the
 * middle, the agent is still leftmost), to the content header (PDF toolbar or
 * code toolbar) while `.agent-focused` moves the content column to the far
 * left. It must travel with the order, never stay on a fixed column.
 *
 * **`parked`**: while another shape owns the window the layout is not
 * unmounted but parked — the middle column still holds a parsed PDF or a live
 * native web page, and remounting it would re-read the file / reload the page
 * and drop the reading position. Parked, only the content column is rendered
 * (the assistant column and the notes editor are the other shapes' business)
 * and the shell becomes an invisible overlay of the main area at the window's
 * size, so the column keeps its real geometry: a `display: none` would
 * collapse it to zero and reflow the PDF. The native web page is hidden
 * through the backend while parked (it always paints above the DOM, see
 * ContentPane).
 */
/**
 * The notes column. It owns the layout's only subscription to the current
 * file, so switching notes does not re-render the parked layout (and with it
 * the PDF reader / the content column) while another shape is on screen.
 */
function StudyNotesColumn() {
  const currentFile = useAppStore((s) => s.currentFile);
  const title = currentFile ? fileName(currentFile).replace(/\.(md|markdown|txt)$/i, "") : "笔记";
  return (
    <div className="study-right">
      {/* Study mode has no .titlebar, so the only drag regions of the window are the column headers. */}
      <div className="study-notes-head" data-tauri-drag-region="deep">
        <span className="study-notes-title">{title}</span>
      </div>
      {isJsonPath(currentFile) ? <JsonFilePane /> : <EditorPane />}
    </div>
  );
}

export function StudyLayout({ parked = false }: { parked?: boolean } = {}) {
  const agentWidth = useAppStore((s) => s.settings.studyAgentWidth);
  const contentWidth = useAppStore((s) => s.settings.studyContentWidth);
  const patchSettings = useAppStore((s) => s.patchSettings);
  const mainColumn = useAppStore(selectMainColumn);
  const setMainColumn = useAppStore((s) => s.setMainColumn);
  const focused = focusedClass(mainColumn);
  const creativeMode = useAppStore((s) => s.creativeMode);
  const hostRef = useRef<HTMLDivElement>(null);

  // The native web preview is a child webview mounted above the DOM: it only
  // follows layout changes it is told about. Every focused arrangement moves
  // or resizes the content pane, so the signal is the only way it learns the
  // new bounds (same channel as a split drag).
  useEffect(() => {
    window.dispatchEvent(new Event("bnote:study-layout-resize"));
  }, [mainColumn]);

  /**
   * Shared drag skeleton for one divider: `compute(dx)` turns the "pointer
   * offset from the press point" into the variables to write; the value is
   * committed once on pointerup (see splitDrag). The project view uses the
   * same one.
   */
  function startDrag(
    event: React.PointerEvent<HTMLDivElement>,
    variables: string[],
    stored: Record<string, number>,
    compute: (dx: number) => Record<string, number>,
    commit: (values: Record<string, number>) => void,
    onReset: () => void,
  ) {
    startSplitDrag({
      event,
      host: hostRef.current,
      variables,
      stored,
      compute,
      commit,
      // The native web preview is a child webview mounted above the DOM and
      // only follows size changes by itself; dragging the agent column only
      // translates the content column without resizing it, so this signal is
      // needed to make it re-report its bounds (see ContentPane's
      // previewSyncRef).
      onMove: () => window.dispatchEvent(new Event("bnote:study-layout-resize")),
      onReset,
    });
  }

  /**
   * left|middle: the width is transferred between the two adjacent columns,
   * the notes column stays.
   * The origin measures the **real column widths on screen** (CSS may have
   * clamped them), and the offset is taken from the divider's current
   * position.
   *
   * The stored widths belong to the columns, not to the panes: the focused
   * arrangement only changes `order` (see study.css), so this divider always
   * edits "left | middle" — the panes are only the occupants.
   */
  function startAgentDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    // The two columns this divider separates, in visual order (see
    // columnsInOrder: CSS `order` decides the arrangement).
    const [leftPane, middlePane] = columnsInOrder(host);
    if (!leftPane || !middlePane) return;
    const hostRect = host.getBoundingClientRect();
    const leftWidth = leftPane.getBoundingClientRect().width;
    const rightWidth = middlePane.getBoundingClientRect().width;
    startDrag(
      event,
      ["--agent-src", "--content-src"],
      { "--agent-src": agentWidth, "--content-src": contentWidth },
      (dx) => {
        const widths = leftDividerWidths(
          { leftWidth, middleWidth: rightWidth, hostWidth: hostRect.width },
          dx,
        );
        return { "--agent-src": widths.left, "--content-src": widths.middle };
      },
      (values) =>
        patchSettings({
          studyAgentWidth: values["--agent-src"],
          studyContentWidth: values["--content-src"],
        }),
      resetLeftSplit,
    );
  }

  /** middle|right: the width is transferred between the middle column and the right column, the left column stays. */
  function startContentDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    // The middle column is the second of the three; it never moves while
    // dragging, so measuring once is enough (see startAgentDrag).
    const middle = columnsInOrder(host)[1];
    if (!middle) return;
    const hostRect = host.getBoundingClientRect();
    const middleRect = middle.getBoundingClientRect();
    const subjectLeft = middleRect.left - hostRect.left;
    const subjectWidth = middleRect.width;
    startDrag(
      event,
      ["--content-src"],
      { "--content-src": contentWidth },
      (dx) => ({
        "--content-src": middleDividerWidth(
          { middleLeft: subjectLeft, middleWidth: subjectWidth, hostWidth: hostRect.width },
          dx,
        ),
      }),
      (values) => patchSettings({ studyContentWidth: values["--content-src"] }),
      resetMiddleSplit,
    );
  }

  /** Double-click on a divider: restore that column's default width. */
  function resetLeftSplit() {
    patchSettings({ studyAgentWidth: DEFAULT_SETTINGS.studyAgentWidth });
  }

  function resetMiddleSplit() {
    patchSettings({ studyContentWidth: DEFAULT_SETTINGS.studyContentWidth });
  }

  return (
    <div
      className={`study-layout${focused ? ` ${focused}` : ""}${parked ? " parked" : ""}`}
      ref={hostRef}
      onClickCapture={(event) => {
        // A completed click in the reader is the explicit "I read here" signal:
        // the middle column follows it and stays there. The reader never takes
        // DOM focus, so a click there would otherwise leave the caret in the
        // notes editor — the centered column and the typing target would
        // disagree (see releaseColumnCaret). Captured at click, not press:
        // swapping on pointerdown reorders the columns under the held pointer,
        // and the click then lands on the wrong element (a pressed row/button
        // never sees its own click).
        //
        // The notes column has no claim here. A side notes column is a preview
        // the reader scrolls and selects in; centering it on every click
        // reordered all three columns under the pointer and focused an editor
        // that was only being read (2026-12-06). ⌘⌥N is the explicit "work in
        // the notes" command, and notesColumnEditable keeps a side column
        // read-only. The assistant panel writes its own state (it is
        // portalled, so this capture never sees its clicks).
        const target = event.target as HTMLElement;
        if (target.closest(".content-pane")) {
          setMainColumn("content");
          // Keep the region of the clicked occupant: the content column can
          // host a pane with its own key region (the web preview's "browser").
          releaseColumnCaret(regionFromTarget(event.target) ?? "reading");
        }
      }}
      style={
        {
          "--agent-src": `${agentWidth}px`,
          "--content-src": `${contentWidth}px`,
        } as React.CSSProperties
      }
    >
      {/* The assistant column, the dividers and the notes editor belong to
          study mode being on screen; the content column stays mounted in every
          shape (see the `parked` note above). Their React slots are kept
          (null instead of removed) so the content column keeps its fiber and
          therefore its PDF reader / web page. */}
      {parked ? null : (
        <div className="study-left">
          <AgentSlot kind="study" />
        </div>
      )}
      {parked ? null : (
        <div
          className="study-resizer resizer-agent"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整左栏宽度"
          title="拖动调整左栏宽度,双击恢复默认"
          onPointerDown={startAgentDrag}
        />
      )}
      {creativeMode ? <CreativePreview /> : <ContentPane />}
      {parked ? null : (
        <div
          className="study-resizer resizer-content"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整中间栏宽度"
          title="拖动调整中间栏宽度,双击恢复默认"
          onPointerDown={startContentDrag}
        />
      )}
      {parked ? null : <StudyNotesColumn />}
    </div>
  );
}
