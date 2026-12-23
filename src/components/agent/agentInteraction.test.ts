import { describe, expect, it } from "vitest";
import { readAllCss } from "@/styles/cssSource";
import { readFileSync } from "node:fs";
import { transcriptSource } from "@/test/transcriptSource";
import { panelSource } from "@/test/panelSource";

/**
 * Gates for the agent panel's collapsible work section and its approval dock.
 *
 * Root cause (2026-11-08): the turn's work section, its thinking block and its
 * tool cards are nested native <details>. React dispatches a descendant's
 * toggle event to ancestor onToggle handlers, so the work section's handler
 * read the CHILD's open state and wrote it to itself: collapsing one tool
 * collapsed the whole section, and reopening revealed every previously opened
 * child at once. A descendant CSS selector (`.agent-turn-work[open]
 * .agent-tool-chevron`) also spun every tool chevron when the section opened,
 * reading as "all tools expanded". The approval / question cards were a
 * centered modal overlay instead of sitting above the input box.
 *
 * A node test without DOM cannot click details, so the invariants are locked
 * at the source: one writer per open state, the chevron rotation scoped to its
 * own summary, and the cards in normal flow above the composer (ZCode's bottom
 * dock). The live click-through is verified in the browser harness.
 */
const css = readAllCss().replace(/\/\*[\s\S]*?\*\//g, "");
const transcript = transcriptSource;
const panel = panelSource;

const rule = (selector: string): string => {
  for (const block of css.split("}")) {
    const at = block.lastIndexOf("{");
    if (at < 0) continue;
    const selectors = block
      .slice(0, at)
      .split(",")
      .map((s: string) => s.trim());
    if (selectors.includes(selector)) return block.slice(at + 1);
  }
  expect(null, `${selector} 规则消失`).not.toBeNull();
  return "";
};

describe("turn work section: one writer per open state", () => {
  /** The work section's own toggle handler, from its opening to the next `}}`. */
  const toggleHandler = (): string => {
    const start = transcript.indexOf("onToggle={(e) => {");
    return transcript.slice(start, transcript.indexOf("}}", start) + 2);
  };

  it("the section's own toggle is the only writer of its open state, through the rule module", () => {
    // React walks the fiber tree for onToggle, so a child details' toggle also
    // reaches this handler; `own` separates the two. What each kind does
    // (descendant vs own, echo of our own write vs the user's click) is the
    // rule module `./turnWork.ts`, unit-tested in turnWork.test.ts.
    const handler = toggleHandler();
    expect(handler).toMatch(/own: e\.target === e\.currentTarget/);
    expect(handler).toMatch(/applySectionToggle\(/);
    // The disclosure store is the one writer; the component never keeps a
    // second copy of the open state.
    expect(handler).toMatch(/update\(applied\.open, applied\.touched\)/);
    expect(handler).not.toMatch(/setSection/);
  });

  it("the streaming → done edge decides through openWhenSettled", () => {
    // The collapse and the user's own choice are one rule; writing the boolean
    // inline here is how the rules drift apart (the echo bug of 2026-11-23
    // lived in this handler). What the rule decides is locked in the DOM by
    // turnWorkCollapse.integration.test.tsx — a source string cannot see a
    // section that fails to collapse.
    expect(transcript).toMatch(/openWhenSettled\(\{ open, touched \}, turn\)/);
  });
});

describe("chevron rotation is scoped to its own summary", () => {
  it("the work section rotates only its own chevron, not every tool chevron", () => {
    expect(rule(".agent-turn-work[open] > summary .agent-tool-chevron")).toMatch(
      /transform:\s*rotate\(90deg\)/,
    );
    // The unscoped descendant selector is the bug: it matched every tool
    // chevron inside an open section.
    expect(css).not.toMatch(/\.agent-turn-work\[open\]\s+\.agent-tool-chevron/);
  });

  it("a tool chevron rotates only when that tool is open", () => {
    expect(rule(".agent-tool[open] .agent-tool-chevron")).toMatch(/transform:\s*rotate\(90deg\)/);
  });
});

describe("approval / question cards sit above the composer (ZCode's bottom dock)", () => {
  it("the card wrapper is a normal-flow dock item, not a centered modal overlay", () => {
    const wrapper = rule(".agent-approval");
    expect(wrapper).not.toMatch(/position:\s*absolute/);
    expect(wrapper).not.toMatch(/inset:/);
    expect(wrapper).toMatch(/flex-shrink:\s*0/);
  });

  it("the card spans the column and scrolls inside a bounded height", () => {
    const card = rule(".agent-approval-card");
    expect(card).not.toMatch(/max-width:\s*420px/);
    expect(card).toMatch(/max-height:\s*min\(60vh,\s*420px\)/);
    expect(card).toMatch(/overflow:\s*auto/);
  });

  it("both cards render before the composer, exactly once (not as a trailing overlay)", () => {
    const code = panel.replace(/\/\*[\s\S]*?\*\//g, "");
    const composerAt = code.indexOf('className="agent-composer"');
    const approvalAt = code.indexOf("<AgentApprovalCard");
    const questionAt = code.indexOf("<AgentQuestionCard");
    expect(composerAt).toBeGreaterThan(-1);
    expect(approvalAt).toBeGreaterThan(-1);
    expect(questionAt).toBeGreaterThan(-1);
    expect(approvalAt).toBeLessThan(composerAt);
    expect(questionAt).toBeLessThan(composerAt);
    // Exactly one mount each: a second copy after the composer would reintroduce
    // the overlay.
    expect(code.split("<AgentApprovalCard").length).toBe(2);
    expect(code.split("<AgentQuestionCard").length).toBe(2);
  });
});

describe("sending while a turn is still generating", () => {
  it("hands the message to the backend admission and never aborts an agent", () => {
    // Sending is not a stop. The backend decides queue / steer / start from
    // the setting and the running state; the panel never calls abort on a
    // send, so an existing subagent cannot be cancelled by typing.
    const submitAt = panel.indexOf("async function submit(");
    expect(submitAt).toBeGreaterThan(-1);
    const submit = panel.slice(submitAt, panel.indexOf("async function send()", submitAt));
    expect(submit).toMatch(/submitMessage\(/);
    expect(submit).toMatch(/sendWhileBusy/);
    expect(submit).not.toMatch(/abortSession\(/);
    expect(panel).not.toMatch(/queueEnqueue\(/);
    const sendAt = panel.indexOf("async function send()");
    const send = panel.slice(sendAt, panel.indexOf("\n  function abort()", sendAt));
    expect(send).toMatch(/await submit\(/);
    expect(send).not.toMatch(/abortSession\(/);
  });

  it("Enter on an empty composer sends the queue head now through the backend", () => {
    // The keyboard's 立即: the oldest queued message takes the same backend
    // path as the strip's button, which yields the turn and detaches attached
    // agents — it never calls abort, so no running agent is cancelled.
    const sendAt = panel.indexOf("async function send()");
    const send = panel.slice(sendAt, panel.indexOf("\n  function abort()", sendAt));
    const emptyAt = send.indexOf("if (!text && pendingImages.length === 0)");
    expect(emptyAt).toBeGreaterThan(-1);
    const empty = send.slice(emptyAt, send.indexOf("return;", emptyAt));
    expect(empty).toMatch(/const head = queued\[0\];/);
    expect(empty).toMatch(/if \(head && !conv\.agent\) sendQueuedNow\(head\.id\);/);
    expect(empty).not.toMatch(/abort/);
    // One handler for the strip's button and the composer gesture.
    expect(panel).toContain("sendQueuedNow: sendNowQueued,");
    expect(panel).toContain("queued: queueFor(");
    expect(panel).toContain("onClick={() => sendNowQueued(item.id)}");
  });
});

/**
 * The virtualizer holds the reader's place through late layout growth.
 *
 * Regression (2026-12-01): a unit is built at its real height while the spacer
 * above still holds the estimate, so every row below it moves by the estimate's
 * error; the first-measurement anchor was captured *after* that move, so it
 * preserved the shifted view. Scrolling up a long session jumped by the error
 * of every turn mounted above the reader. `measurementShift` now pays that
 * difference in scrollTop before the frame paints, for the first measurement
 * and for any later growth of the same unit — and only when the unit's old
 * bottom sat above the reader's anchor (2026-12-10: a unit that straddles the
 * top edge is what the reader is looking at, and paying it dragged the view by
 * the whole height of the html preview it contained).
 */
describe("a unit growing above the viewport pays its height in scrollTop", () => {
  it("pays a unit measured for the first time above the viewport", () => {
    // `before` is the height the last render's spacer used: the previous
    // measurement, or the estimate for a unit that had never been mounted.
    expect(transcript).toMatch(/const before =\s*previous \?\?/);
    expect(transcript).toMatch(
      /measurementShift\(\s*rect\.top,\s*before,\s*viewportTop,\s*delta\)/,
    );
    // Through the one scroll writer: marked as the app's own (a deferred
    // diagram render must not starve) and recorded as the applied target.
    expect(transcript).toMatch(/writeScrollTop\(scroller, scroller\.scrollTop \+ shift\)/);
    // No anchor taken after the shift: it would freeze the shifted view.
    expect(transcript).not.toContain("pendingAnchor");
  });

  it("skips the correction at the tail, where the follow pin owns the view", () => {
    expect(transcript).toMatch(/if \(!atEnd\.current\) \{/);
  });
});

/**
 * The workspace keeps a panel alive by re-parenting its mount between the
 * layout's column and a hidden host. That move keeps the React tree but not
 * the browser's scroll offsets inside it: a re-parented transcript comes back
 * at scrollTop 0 and, measured 2026-12-01, without even a scroll event to
 * announce it. The panel therefore restores the reader's place from its own
 * memory on every move, and ignores the scrolls an off-screen panel reports.
 */
describe("a re-parented mount keeps the reader's place", () => {
  const workspaceSrc = readFileSync("src/components/agent/AgentWorkspace.tsx", "utf8");

  it("the workspace announces the move after the mount is in its new host", () => {
    const place = workspaceSrc.slice(workspaceSrc.indexOf("function placePanels"));
    expect(place).toMatch(/target\.appendChild\(el\);[\s\S]{0,400}?notifyPanelHostMoved\(key\);/);
  });

  it("the panel listens for its own scope and counts the moves", () => {
    expect(panel).toContain("onPanelHostMoved(binding.key");
    expect(panel).toContain("hostMoves={hostMoves}");
  });

  it("the transcript restores the memory's place on a move, like a conversation switch", () => {
    const moved = transcriptSource.indexOf("if (hostMoves === 0) return;");
    expect(moved).toBeGreaterThan(-1);
    const effect = transcriptSource.slice(moved);
    expect(effect).toContain("const saved = memory.get(conversationKey);");
    // Not at the tail: the anchor goes back through the same geometry lookup
    // the conversation switch uses; the measurements that follow keep it.
    expect(effect).toMatch(/scrollTopForAnchor\(units, geometry, saved, padTop\)/);
    expect(effect).toMatch(/writeScrollTop\(scroller, target\)/);
    // Following the tail: the end is the place.
    expect(effect).toMatch(
      /if \(saved\.atEnd\) \{[\s\S]*?writeScrollTop\(scroller, scroller\.scrollHeight\);/,
    );
  });

  it("an off-screen panel's DOM scroll is not recorded", () => {
    // The hidden host lays the panel out for real; the browser's reset to 0
    // must not become "the reader is at the top" in the memory or the follow.
    expect(transcript).toMatch(/if \(!visible\) return;/);
    expect(panel).toMatch(/if \(!activeRef\.current\) return;/);
  });
});

/**
 * Gate for the prompt box as a vim surface.
 *
 * The composer used to be a `<textarea>`, which cannot run the notes area's vim
 * engine: a second vim implemented over a textarea would drift from the
 * engine's rules and could not share the vimrc's mappings (the parser, the
 * native `imap` registrations and the command mappings all belong to
 * `@replit/codemirror-vim`). It is now a CodeMirror editor mounting the same
 * extensions, configured from the one vimrc copy the loader publishes.
 */
describe("the agent composer runs the shared vim engine", () => {
  const composer = readFileSync("src/components/agent/AgentComposer.tsx", "utf8");
  const panelSrc = panelSource;

  it("the vim mount is the notes area's extension set, driven by the global switch", () => {
    expect(composer).toMatch(/useAppStore\(\(s\) => s\.settings\.vim\)/);
    for (const ext of [
      "vimModeExtension()",
      "vimKeyCaptureExtension()",
      "vimActiveLine()",
      "vimCursorFlushExtension()",
    ]) {
      expect(composer).toContain(ext);
    }
    expect(composer).toContain("commandMappingKeymap(mappings)");
    // One vimrc for both: the composer renders from the loader's copy and is
    // notified when it reloads (a note switch or an edited vimrc).
    expect(composer).toContain("onVimMappingsChanged(setMappings)");
    expect(composer).toContain("vimMappings");
  });

  it("the panel mounts the editor, not a textarea, and routes its own keys before the engine", () => {
    expect(panelSrc).not.toContain("<textarea");
    expect(panelSrc.split("<AgentComposer").length).toBe(2);
    // The routed keys are one rule module; the component keeps the capture
    // listener (Preview) so the engine inside never sees them.
    expect(panelSrc).toContain("composerKeyAction({");
    expect(composer).toContain("onKeyDownCapture={onKeyDownCapture}");
  });

  it("the IME intent of the box follows the global vim switch", () => {
    // vim on → the mode decides (insert Chinese, normal English); vim off →
    // the plain Chinese writing field it always was.
    expect(composer).toContain("imeOnComposerFocus(true)");
    // The Chinese-field marker is dropped while vim is on: the mode decides
    // then, and the marker would pin the field to Chinese.
    expect(composer).toContain('...(vim ? {} : { "data-ime-chinese": "true" }),');
    expect(panelSrc).toContain("imeOnComposerFocus(true)");
    // A caret click re-asserts only after checking the current source; the
    // composer is also measured by the editor key-latency probe.
    expect(composer).toContain("imeOnComposerPointerDown()");
    expect(composer).toContain("editorPerfProbe()");
  });
});

/**
 * Gate for "edit and resend" (ZCode's `editUserQuery`).
 *
 * The panel used to offer no way back: a wrong prompt could only be followed by
 * a correction, and the model kept reading the wrong question plus whatever the
 * first attempt had produced. The rewrite is a branch cut, so the three parts
 * that must agree are locked here at the source: the send path takes the edit
 * route, the dying turn is silenced while the backend rewinds, and the record
 * gets the marker that makes a restore read the same conversation.
 */
describe("edit and resend", () => {
  const panelSrc = panelSource;
  const transcriptSrc = transcriptSource;
  const streamSrc = readFileSync("src/components/agent/streamEvents.ts", "utf8");

  it("sending an edit calls the backend rewrite, never a plain send", () => {
    const edited = panelSrc.slice(panelSrc.indexOf("async function sendEdited("));
    expect(edited).toContain("agentApi.editUserMessage(");
    // The trimmed rows and the record marker both come from the backend's
    // kept count and the surviving prefix (one source for both).
    expect(edited).toContain("rewindPrefix(live?.entries ?? conv.entries, edit.index)");
    expect(edited).toContain("writer.persistRewind(conv.key, rewindKeep(prefix))");
  });

  it("a running turn is discarded while the rewrite happens", () => {
    // The stream handler must not draw or record the turn being cut away, or
    // the partial reply comes back above the rewritten message.
    expect(panelSrc).toContain("discardingRef.current.add(conv.key)");
    expect(panelSrc).toContain("discarding: (convKey) => discardingRef.current.has(convKey)");
    expect(streamSrc).toContain("if (discarded(convKey)) return;");
    expect(streamSrc).toContain("if (discarded(convKey)) return;\n    ctx.persistTurn");
  });

  it("only the last user message offers the handle, and it says where the text went", () => {
    expect(transcriptSrc).toContain("editable={editTarget === index}");
    expect(transcriptSrc).toContain("editing={editingIndex === index}");
    expect(transcriptSrc).toContain("这条消息正在下方输入框里编辑");
    expect(transcriptSrc).toContain("✎ 编辑中");
    expect(panelSrc).toContain(
      "editTargetIndex =\n    activeConv && !activeConv.agent && activeConv.sessionId\n      ? lastUserEntryIndex(activeConv.entries)",
    );
  });

  it("the composer says it is rewriting a message and can always send", () => {
    expect(panelSrc).toContain('className="agent-edit-bar"');
    expect(panelSrc).toContain("正在编辑上一条消息");
    // While a turn runs the button is Stop; an edit is what stops it, so the
    // button must stay Send in edit mode.
    expect(panelSrc).toContain(
      "busy={activeBusy && !(editing && editing.convKey === activeConv?.key)}",
    );
  });
});
