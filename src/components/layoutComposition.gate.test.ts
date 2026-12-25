import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Gate for the two three-column layouts' composition.
 *
 * The DOM order of a layout is its visual order (flex row): agent column,
 * resizer, content column, resizer, notes column. Every column and every
 * resizer is a separate element with its own CSS and its own drag seam; a
 * reorder, a dropped column, or a panel mounted with the other mode's kind
 * still compiles, and the only layer that would notice is a browser run. The
 * E2E specs assert the rendered result; this gate makes the intended shape
 * auditable in `pnpm gate` and names the pieces the E2E selectors rely on.
 *
 * Study parks rather than unmounts: while another shape owns the window the
 * content column (PDF reader / live web page) must keep its fiber, so its
 * slot is not wrapped in the `parked ? null :` guard while the three other
 * pieces are.
 */

const study = readFileSync("src/components/study/StudyLayout.tsx", "utf8");
const code = readFileSync("src/components/code/CodeLayout.tsx", "utf8");
const invest = readFileSync("src/components/invest/InvestLayout.tsx", "utf8");

function expectInOrder(source: string, fragments: string[]): void {
  let at = -1;
  for (const fragment of fragments) {
    const next = source.indexOf(fragment);
    expect(next, `${fragment} is missing from the layout`).toBeGreaterThan(-1);
    expect(next, `${fragment} is out of order`).toBeGreaterThan(at);
    at = next;
  }
}

describe("study layout: agent | content | notes", () => {
  it("renders the three columns in order, with a divider on each edge of the content", () => {
    expectInOrder(study, [
      '<div className="study-left">',
      '<AgentSlot kind="study" />',
      'className="study-resizer resizer-agent"',
      "{creativeMode ? <CreativePreview /> : <ContentPane />}",
      'className="study-resizer resizer-content"',
      "<StudyNotesColumn />",
    ]);
    // The notes column holds the real editor (and the JSON pane for a .json file).
    expect(study).toContain("<EditorPane />");
    expect(study).toContain("<JsonFilePane />");
  });

  it("parks the assistant and notes but keeps the content column mounted", () => {
    // Exactly the four side pieces are guarded; the content column is not.
    expect(study.split("parked ? null :").length - 1).toBe(4);
    expect(study).toContain("{creativeMode ? <CreativePreview /> : <ContentPane />}");
  });

  it("each divider commits the columns it separates", () => {
    // The agent|content divider transfers width between both adjacent columns;
    // the content|notes divider moves only the middle one.
    expect(study).toContain('"--agent-src": widths.left');
    expect(study).toContain('"--content-src": widths.middle');
    expect(study).toContain('studyAgentWidth: values["--agent-src"]');
    expect(study).toContain('studyContentWidth: values["--content-src"]');
    // Double-click restores the default of the column each divider owns.
    expect(study).toContain("patchSettings({ studyAgentWidth: DEFAULT_SETTINGS.studyAgentWidth })");
    expect(study).toContain(
      "patchSettings({ studyContentWidth: DEFAULT_SETTINGS.studyContentWidth })",
    );
  });

  it("never mounts the code mode's panel kind", () => {
    expect(study).toContain('<AgentSlot kind="study" />');
    expect(study).not.toContain('<AgentSlot kind="code" />');
  });
});

describe("code layout: projects | agent | code | notes", () => {
  it("renders the four columns in order when the projects sidebar is open", () => {
    expectInOrder(code, [
      "{projectsOpen && (",
      "<ProjectsSidebar />",
      'className="study-resizer resizer-projects"',
      '<AgentSlot kind="code" />',
      'className="study-resizer resizer-agent"',
      'content-pane code-mode-content${webPane ? " is-web" : ""}',
      "<CodeProjectPane />",
      "<CodeWebPane active={webPane} />",
      'className="study-resizer resizer-content"',
      '<div className="study-right">',
      "<EditorPane />",
      "<WorktreeModal />",
    ]);
  });

  it("marks pure mode with a class and keeps the editor mounted", () => {
    // Pure mode is a CSS layout switch, not an unmount: the note editor keeps
    // its document and undo stack across the switch (the same reason study
    // parks its layout). The column, its divider and the layout class are the
    // only pieces that change.
    expect(code).toContain('${pureMode ? " pure-mode" : ""}');
    expect(code).toContain("<EditorPane />");
    expect(code).toContain("<JsonFilePane />");
    // The pure-mode seam moves only the agent width: the content is the
    // remainder while the notes are hidden.
    expect(code).toContain("twoColumnLeftWidth(");
    expect(code).toContain("if (pureMode) {");
  });

  it("each divider commits its own mode's widths", () => {
    // Entering code mode must never reshape the study columns: the settings
    // keys are the code ones throughout.
    expect(code).toContain('codeProjectsWidth: values["--projects-src"]');
    expect(code).toContain('codeAgentWidth: values["--agent-src"]');
    expect(code).toContain('codeContentWidth: values["--content-src"]');
    expect(code).toContain("codeProjectsWidth: DEFAULT_SETTINGS.codeProjectsWidth");
    expect(code).toContain("codeAgentWidth: DEFAULT_SETTINGS.codeAgentWidth");
    expect(code).toContain("codeContentWidth: DEFAULT_SETTINGS.codeContentWidth");
    // The study keys appear nowhere in the code layout.
    expect(code).not.toContain("studyAgentWidth");
    expect(code).not.toContain("studyContentWidth");
  });

  it("shares the divider seam with study but keeps the projects column its own", () => {
    for (const source of [study, code]) {
      expect(source).toContain("leftDividerWidths(");
      expect(source).toContain("middleDividerWidth(");
      // The seam is the only entry to the model; a raw width computation here
      // is the argument-order drift dividerSeam.gate.test.ts forbids.
      expect(source).not.toMatch(/drag(Left|Middle)Edge\(/);
    }
    expect(code).toContain("projectsDividerWidth(");
    expect(study).not.toContain("projectsDividerWidth(");
  });

  it("keeps the code/web switch in both content occupants", () => {
    // The switch lives with the content it replaces: the code toolbar opens
    // the web pane and the web toolbar returns to code, so the way back is
    // never hidden behind the state that replaced it.
    const projectPane = readFileSync("src/code/components/CodeProjectPane.tsx", "utf8");
    const webPane = readFileSync("src/code/components/CodeWebPane.tsx", "utf8");
    expect(projectPane).toContain('runCommand("code.toggle-web-pane")');
    expect(webPane).toContain('runCommand("code.toggle-web-pane")');
  });

  it("never mounts the study mode's panel kind", () => {
    expect(code).toContain('<AgentSlot kind="code" />');
    expect(code).not.toContain('<AgentSlot kind="study" />');
  });
});

describe("invest layout: list | agent | content | notes", () => {
  it("renders the four columns in order with a divider on every seam", () => {
    expectInOrder(invest, [
      '<div className="invest-list-col">',
      "<InstrumentList />",
      'className="study-resizer resizer-invest-list"',
      '<div className="study-left">',
      '<AgentSlot kind="invest" />',
      'className="study-resizer resizer-agent"',
      "invest-center content-pane",
      'className="study-resizer resizer-content"',
      'className="study-right"',
      "<EditorPane />",
    ]);
  });

  it("keeps the list and the agent permanent instead of a left-pane toggle", () => {
    expect(invest).not.toContain("leftPane");
    expect(invest).not.toContain("setLeftPane");
    expect(invest).not.toContain("<InstrumentList /> :");
  });

  it("each divider commits its own invest column width", () => {
    expect(invest).toContain('investListWidth: values["--invest-list-src"]');
    expect(invest).toContain('investAgentWidth: values["--invest-agent-src"]');
    expect(invest).toContain('investContentWidth: values["--invest-content-src"]');
    expect(invest).toContain("investListDividerWidth(");
    // Invest widths belong to invest mode only; the study/code keys appear
    // nowhere in the layout.
    expect(invest).not.toContain("studyAgentWidth");
    expect(invest).not.toContain("studyContentWidth");
    expect(invest).not.toContain("codeAgentWidth");
    expect(invest).not.toContain("codeContentWidth");
    expect(invest).not.toMatch(/drag(Left|Middle|Side)Edge\(/);
  });

  it("never mounts the study or code panel kind", () => {
    expect(invest).not.toContain('<AgentSlot kind="study" />');
    expect(invest).not.toContain('<AgentSlot kind="code" />');
  });

  it("takes the agent's middle arrangement from mainColumn, never the notes", () => {
    // The workspace swaps the agent and the chart like the other three-column
    // layouts; the list rail and the notes stay put (investFocusedClass).
    expect(invest).toContain("investFocusedClass(mainColumn)");
    expect(invest).toContain('${focused ? ` ${focused}` : ""}');
    expect(invest).not.toMatch(/focusedClass\(/);
  });
});

/**
 * The middle column follows the pane the user works in. Two claimants are
 * wired here (the assistant panel writes its own state: it is portalled into
 * the column, so the layout's capture never sees its clicks); a layout that
 * stops claiming one of them silently loses the behavior, and only a browser
 * run would notice.
 *
 * The notes column is deliberately not a claimant (2026-12-06): it is a
 * preview while it sits on the side, and centering it on every click
 * reordered all three columns under the pointer and moved the caret into a
 * column the user was only reading. ⌘⌥N centers it; notesColumnEditable keeps
 * a side notes pane read-only.
 */
describe("a click inside a column claims the middle", () => {
  it("every layout claims the reader, and nothing moves on a notes click", () => {
    for (const source of [study, code, invest]) {
      expect(source).toContain('closest(".content-pane")');
      expect(source).not.toContain('closest(".study-right")');
      expect(source).not.toMatch(/setMainColumn\("notes"\)/);
    }
  });

  it("the claimed reader also takes the caret from the other columns", () => {
    // The middle column owns the keyboard: without the release, a click in the
    // reader leaves the caret in the notes editor (a PDF never takes DOM
    // focus), so typing would land in the column that is not in the middle.
    // The release must keep the CLICKED pane's region, not a fixed one: the
    // code layout's content column also hosts the web pane (region "browser"),
    // and a hardcoded "code" blurred the address bar right after the click
    // focused it — the input could not be clicked into and Enter never ran.
    // The invest workspace keeps its notes editable on the right (they are the
    // working pane there, not a preview), so clicking the chart does not
    // release the caret.
    expect(study).toContain('releaseColumnCaret(regionFromTarget(event.target) ?? "reading")');
    expect(code).toContain('releaseColumnCaret(regionFromTarget(event.target) ?? "code")');
    expect(readFileSync("src/code/components/CodeWebPane.tsx", "utf8")).toContain(
      'data-key-region="browser"',
    );
  });
});

/**
 * The notes pane is a keyboard region only while it is the working pane.
 *
 * `data-key-region` is what claims keyboard ownership from pointer / wheel
 * events (commands/globalKeys.ts). A side notes column is a read-only preview
 * (notesColumnEditable), so it must not claim the keyboard — otherwise reading
 * the preview switches the chord map to the notes region and the working
 * column's copy of a chord (the notes switch itself included) stops running.
 */
describe("a notes preview does not claim the keyboard", () => {
  it("both notes panes derive the region attribute from the working-pane predicate", () => {
    for (const path of ["src/components/EditorPane.tsx", "src/components/JsonFilePane.tsx"]) {
      const source = readFileSync(path, "utf8");
      expect(source).toContain("data-key-region={notesKeyRegion(");
      expect(source).not.toContain('data-key-region="notes"');
    }
  });
});
