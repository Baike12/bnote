import { useRef } from "react";
import { AgentSlot } from "../agent/AgentWorkspace";
import { CodeProjectPane } from "@/code/components/CodeProjectPane";
import { CodeWebPane } from "@/code/components/CodeWebPane";
import { ProjectsSidebar } from "@/code/components/ProjectsSidebar";
import { WorktreeModal } from "@/code/components/WorktreeModal";
import { EditorPane } from "../EditorPane";
import { JsonFilePane } from "../JsonFilePane";
import { DEFAULT_SETTINGS, selectMainColumn, useAppStore } from "@/state/appStore";
import { fileName, isJsonPath } from "@/lib/path";
import {
  focusedClass,
  leftDividerWidths,
  middleDividerWidth,
  twoColumnLeftWidth,
} from "@/study/layoutModel";
import { useCodeStore } from "@/code/store";
import { projectsDividerWidth, projectsReservedWidth } from "@/code/projectsWidth";
import { columnsInOrder } from "../layoutColumns";
import { startSplitDrag } from "../splitDrag";
import { releaseColumnCaret } from "@/lib/columnCaret";
import { regionFromTarget } from "@/commands/globalKeys";

/**
 * Code mode has two layouts: normal (projects | agent | code project | notes,
 * with the focused swaps) and pure (projects | agent | content, agent left
 * and content right, notes hidden).
 *
 * The projects column carries the project-and-session list, so the widths are
 * their own settings (`codeProjectsWidth` / `codeAgentWidth` /
 * `codeContentWidth`): entering code mode must not reshuffle the study
 * columns and vice versa.
 *
 * The drag discipline is identical to StudyLayout (see the long note there):
 * only the two adjacent columns move, the drag writes CSS variables, the
 * preference is committed once on pointerup, and the origin is measured from
 * the real on-screen widths so a CSS clamp cannot make the divider jump.
 */
export function CodeLayout() {
  const projectsOpen = useAppStore((s) => s.settings.codeProjectsOpen);
  const pureMode = useAppStore((s) => s.settings.codePureMode);
  const webPane = useCodeStore((s) => s.webPane);
  const projectsWidth = useAppStore((s) => s.settings.codeProjectsWidth);
  const agentWidth = useAppStore((s) => s.settings.codeAgentWidth);
  const contentWidth = useAppStore((s) => s.settings.codeContentWidth);
  const patchSettings = useAppStore((s) => s.patchSettings);
  const mainColumn = useAppStore(selectMainColumn);
  const setMainColumn = useAppStore((s) => s.setMainColumn);
  const focused = focusedClass(mainColumn);
  const currentFile = useAppStore((s) => s.currentFile);
  const hostRef = useRef<HTMLDivElement>(null);
  const noteTitle = currentFile
    ? fileName(currentFile).replace(/\.(md|markdown|txt)$/i, "")
    : "笔记";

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
      // A divider drag moves a native webview's placeholder without
      // resizing it (the projects divider translates the content column):
      // the pane re-syncs its rectangle once per frame, like the study
      // layout's own preview.
      onMove: () => window.dispatchEvent(new Event("bnote:study-layout-resize")),
      onReset,
    });
  }

  /** Double-click (two taps) on a divider: restore that column's default width. */
  const resetProjectsWidth = () =>
    patchSettings({ codeProjectsWidth: DEFAULT_SETTINGS.codeProjectsWidth });
  const resetAgentWidth = () => patchSettings({ codeAgentWidth: DEFAULT_SETTINGS.codeAgentWidth });
  const resetContentWidth = () =>
    patchSettings({ codeContentWidth: DEFAULT_SETTINGS.codeContentWidth });

  function startProjectsDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    const projects = host.querySelector(".code-projects");
    const agent = host.querySelector(".study-left");
    const content = host.querySelector(".content-pane");
    if (!projects || !agent || !content) return;
    const projectsWidthNow = projects.getBoundingClientRect().width;
    // The columns to the right of this divider never move: their total is the
    // budget the projects column may not eat into. Pure mode's content column
    // is the remainder, not a fixed width (see projectsReservedWidth).
    const reserved = projectsReservedWidth({
      agentWidth: agent.getBoundingClientRect().width,
      contentWidth: content.getBoundingClientRect().width,
      pureMode,
    });
    startDrag(
      event,
      ["--projects-src"],
      { "--projects-src": projectsWidth },
      (dx) => ({
        "--projects-src": projectsDividerWidth(
          { projectsWidth: projectsWidthNow, hostWidth: hostRect.width, reservedWidth: reserved },
          dx,
        ),
      }),
      (values) => patchSettings({ codeProjectsWidth: values["--projects-src"] }),
      resetProjectsWidth,
    );
  }

  function startAgentDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    // The widths belong to the columns, so the divider always edits
    // left | middle; only the occupants change with the focused arrangement
    // (CSS `order` decides it — measured, never derived from mainColumn, see
    // columnsInOrder). The projects column is not adjacent here and stays put.
    const [leftPane, middlePane] = columnsInOrder(host);
    if (!leftPane || !middlePane) return;
    const hostRect = host.getBoundingClientRect();
    const leftWidth = leftPane.getBoundingClientRect().width;
    const rightWidth = middlePane.getBoundingClientRect().width;
    if (pureMode) {
      // Pure mode: the agent is on the left at its own width and the content
      // takes the right remainder, so only the agent width is a preference —
      // committing the measured content width would shift the split again when
      // normal mode returns.
      startDrag(
        event,
        ["--agent-src"],
        { "--agent-src": agentWidth },
        (dx) => ({
          "--agent-src": twoColumnLeftWidth({ leftWidth, hostWidth: hostRect.width }, dx),
        }),
        (values) => patchSettings({ codeAgentWidth: values["--agent-src"] }),
        resetAgentWidth,
      );
      return;
    }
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
          codeAgentWidth: values["--agent-src"],
          codeContentWidth: values["--content-src"],
        }),
      resetAgentWidth,
    );
  }

  function startContentDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    // The middle column is the second of the three; it never moves while
    // dragging (see startAgentDrag).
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
      (values) => patchSettings({ codeContentWidth: values["--content-src"] }),
      resetContentWidth,
    );
  }

  return (
    <div
      className={`study-layout code-layout${focused ? ` ${focused}` : ""}${
        projectsOpen ? " with-projects" : ""
      }${pureMode ? " pure-mode" : ""}`}
      ref={hostRef}
      // The arrangement follows a COMPLETED click, not the press: reordering
      // the columns on pointerdown moves the pressed row (the file tree's)
      // out from under the pointer before mouseup, so the click never reaches
      // it — "click a file while the assistant is in the middle" swapped the
      // column and opened nothing. A click capture runs before the row's own
      // handler and the DOM only moves after the event, so both happen.
      // The caret follows the click the same way it does in StudyLayout (see
      // releaseColumnCaret): the centered column owns the keyboard.
      //
      // The notes column has no claim here: a side notes column is a preview
      // the reader scrolls in, not a request to reorder the layout under the
      // pointer. ⌘⌥N centers it and notesColumnEditable keeps a side column
      // read-only (the same rule as StudyLayout).
      onClickCapture={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest(".content-pane")) {
          setMainColumn("content");
          // The content column has two occupants with their own key regions:
          // the code pane ("code") and the web pane ("browser"). Keep the
          // clicked pane's region — passing "code" unconditionally blurred the
          // address bar right after the click focused it, so it could not be
          // clicked into and Enter never reached its input.
          releaseColumnCaret(regionFromTarget(event.target) ?? "code");
        }
      }}
      style={
        {
          "--projects-src": `${projectsWidth}px`,
          "--agent-src": `${agentWidth}px`,
          "--content-src": `${contentWidth}px`,
        } as React.CSSProperties
      }
    >
      {projectsOpen && (
        <>
          <ProjectsSidebar />
          <div
            className="study-resizer resizer-projects"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整项目侧栏宽度"
            title="拖动调整项目侧栏宽度,双击恢复默认"
            onPointerDown={startProjectsDrag}
          />
        </>
      )}
      <div className="study-left">
        <AgentSlot kind="code" />
      </div>
      <div
        className="study-resizer resizer-agent"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整左栏宽度"
        title="拖动调整左栏宽度,双击恢复默认"
        onPointerDown={startAgentDrag}
      />
      {/* The code pane and the web pane are exclusive occupants of the
          content column, both mounted: their buffers, terminals and pages
          survive a switch. The native webviews paint above the DOM, so the
          web pane is shown/hidden through the backend, not by unmounting. */}
      <div className={`content-pane code-mode-content${webPane ? " is-web" : ""}`}>
        <CodeProjectPane />
        <CodeWebPane active={webPane} />
      </div>
      <div
        className="study-resizer resizer-content"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整中间栏宽度"
        title="拖动调整中间栏宽度,双击恢复默认"
        onPointerDown={startContentDrag}
      />
      <div className="study-right">
        <div className="study-notes-head" data-tauri-drag-region="deep">
          <span className="study-notes-title">{noteTitle}</span>
        </div>
        {isJsonPath(currentFile) ? <JsonFilePane /> : <EditorPane />}
      </div>
      <WorktreeModal />
    </div>
  );
}
