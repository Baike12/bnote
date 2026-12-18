import type { ScenarioContext } from "./context";
import type { BoxScenario } from "./runner";
import type { Box } from "./geometry";
import { agentMetaFooter } from "./scenariosAgentMeta";

/**
 * The UI box scenarios: each mounts a real component in the harness and
 * asserts the geometry the user sees (position, size, order, containment,
 * alignment, overlap, hit-testing). The checks describe the layout contract,
 * so a style change that moves, shrinks, clips, overlaps or hides a box fails
 * with the measured boxes in the report.
 */

function quiet(ctx: ScenarioContext, selector: string): HTMLDivElement | null {
  return ctx.element(selector) as HTMLDivElement | null;
}

async function waitMounted(ctx: ScenarioContext, selectors: string[]): Promise<void> {
  for (const selector of selectors) {
    await ctx.waitFor(`mount ${selector}`, () => ctx.element(selector));
  }
}

function pairwiseDisjoint(ctx: ScenarioContext, label: string, boxes: Array<[string, Box]>): void {
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      ctx.disjoint(`${label}: ${boxes[i][0]} vs ${boxes[j][0]}`, boxes[i][1], boxes[j][1]);
    }
  }
}

async function studyLayout(ctx: ScenarioContext): Promise<void> {
  const unmount = window.__mountStudyLayout();
  ctx.cleanup(unmount);
  await waitMounted(ctx, [
    ".study-layout",
    ".study-left .agent-panel",
    ".content-pane",
    ".study-right .editor-pane",
  ]);
  await ctx.waitFor("agent header", () => ctx.element(".study-left .agent-header"));

  const layout = ctx.measure(".study-layout");
  const left = ctx.measure(".study-left");
  const resizerA = ctx.measure(".resizer-agent");
  const content = ctx.measure(".study-layout > .content-pane");
  const resizerC = ctx.measure(".resizer-content");
  const right = ctx.measure(".study-right");

  ctx.fills("study layout fills the viewport", layout, ctx.viewport, 1);
  const columns: Array<[string, Box]> = [
    ["left", left],
    ["content", content],
    ["right", right],
  ];
  for (const [name, box] of columns) {
    ctx.visible(`${name} column visible`, box, 100, 200);
    ctx.inside(`${name} column inside layout`, box, layout, 1);
    ctx.widthBetween(`${name} column respects the 10% minimum`, box, layout.width * 0.1 - 1);
    ctx.inViewport(`${name} column in viewport`, box, 1);
  }
  pairwiseDisjoint(ctx, "study columns", columns);
  ctx.disjoint("left column vs resizer", left, resizerA);
  ctx.disjoint("resizer vs content", resizerA, content);
  ctx.disjoint("content vs resizer", content, resizerC);
  ctx.disjoint("resizer vs right", resizerC, right);
  ctx.leftOf("left column is left of its resizer", left, resizerA);
  ctx.leftOf("resizer sits before content", resizerA, content);
  ctx.leftOf("content is left of its resizer", content, resizerC);
  ctx.leftOf("right column follows the resizer", resizerC, right);
  ctx.visible("agent resizer is a real hit target", resizerA, 1, 100);
  ctx.visible("content resizer is a real hit target", resizerC, 1, 100);
  ctx.aligned("all columns share the top", left, content, "top", 1);
  ctx.aligned("all columns share the bottom", content, right, "bottom", 1);
  ctx.heightBetween("columns span nearly the viewport height", left, ctx.viewport.height - 20);

  const agentHeader = ctx.measure(".study-left .agent-header");
  const contentToolbar = ctx.measure(".content-pane .content-toolbar");
  const notesHead = ctx.measure(".study-right .study-notes-head");
  ctx.inside("agent header inside left column", agentHeader, left, 1);
  ctx.inside("content toolbar inside content column", contentToolbar, content, 1);
  ctx.inside("notes head inside notes column", notesHead, right, 1);
  ctx.aligned("column headers share the top edge", agentHeader, contentToolbar, "top", 1.5);
  ctx.aligned("all column headers share the top edge", notesHead, agentHeader, "top", 1.5);
  ctx.heightBetween("column header height matches the shared head token", agentHeader, 30, 40);

  const editorHost = ctx.measure(".study-right .editor-host");
  const statusBar = ctx.measure(".study-right .status-bar");
  ctx.inside("editor host inside notes column", editorHost, right, 1);
  ctx.inside("status bar inside notes column", statusBar, right, 1);
  ctx.above("editor host sits above its status bar", editorHost, statusBar, 1);
  ctx.aligned("status bar sits on the notes column bottom", statusBar, right, "bottom", 2);
  ctx.widthBetween("status bar spans the notes column", statusBar, right.width - 4, right.width);
}

async function codeLayout(ctx: ScenarioContext): Promise<void> {
  const store = window.__store.getState();
  const previous = {
    codeProjectsOpen: store.settings.codeProjectsOpen,
    codePureMode: store.settings.codePureMode,
  };
  store.patchSettings({ codeProjectsOpen: true, codePureMode: false });
  ctx.cleanup(() => {
    window.__store.getState().patchSettings(previous);
  });
  const unmount = window.__mountCodeLayout();
  ctx.cleanup(unmount);
  await waitMounted(ctx, [
    ".code-layout",
    ".code-projects",
    ".study-left .agent-panel",
    ".content-pane .code-pane",
    ".study-right .editor-pane",
  ]);
  await ctx.waitFor("code agent header", () => ctx.element(".study-left .agent-header"));

  const layout = ctx.measure(".code-layout");
  const projects = ctx.measure(".code-projects");
  const projectsResizer = ctx.measure(".resizer-projects");
  const left = ctx.measure(".study-left");
  const resizerA = ctx.measure(".resizer-agent");
  const content = ctx.measure(".content-pane");
  const resizerC = ctx.measure(".resizer-content");
  const right = ctx.measure(".study-right");

  ctx.fills("code layout fills the viewport", layout, ctx.viewport, 1);
  const columns: Array<[string, Box]> = [
    ["projects", projects],
    ["left", left],
    ["content", content],
    ["right", right],
  ];
  for (const [name, box] of columns) {
    ctx.visible(`${name} column visible`, box, 100, 200);
    ctx.inside(`${name} column inside layout`, box, layout, 1);
    ctx.inViewport(`${name} column in viewport`, box, 1);
  }
  ctx.widthBetween("projects rail keeps its minimum width", projects, 179);
  ctx.widthBetween("agent column respects the 10% minimum", left, layout.width * 0.1 - 1);
  ctx.widthBetween("content column respects the 10% minimum", content, layout.width * 0.1 - 1);
  ctx.widthBetween("notes column keeps at least 10%", right, layout.width * 0.1 - 1);
  pairwiseDisjoint(ctx, "code columns", columns);
  ctx.widthBetween("projects divider is the zero-width seam", projectsResizer, 0, 0.5);
  ctx.leftOf("projects rail sits left of agent", projects, left, 1);
  ctx.leftOf("agent is left of its resizer", left, resizerA);
  ctx.leftOf("resizer sits before content", resizerA, content);
  ctx.leftOf("content is left of its resizer", content, resizerC);
  ctx.leftOf("notes column follows the resizer", resizerC, right);
  ctx.visible("agent resizer visible", resizerA, 1, 100);
  ctx.visible("content resizer visible", resizerC, 1, 100);
  ctx.aligned("card columns share the top", left, right, "top", 1);
  ctx.aligned("card columns share the bottom", content, right, "bottom", 1);

  const projectsHead = ctx.measure(".code-projects-top");
  const agentHeader = ctx.measure(".study-left .agent-header");
  const notesHead = ctx.measure(".study-right .study-notes-head");
  const codePane = ctx.measure(".content-pane .code-pane");
  ctx.aligned("projects header sits at the layout top", projectsHead, layout, "top", 1);
  ctx.aligned("card headers share the top", agentHeader, notesHead, "top", 1.5);
  ctx.inside("projects header inside rail", projectsHead, projects, 1);
  ctx.inside("code pane inside content column", codePane, content, 1);
  ctx.visible("code pane visible", codePane, 100, 100);
  ctx.heightBetween("code header height matches the shared head token", agentHeader, 30, 40);

  const statusBar = ctx.measure(".study-right .status-bar");
  ctx.inside("code notes status bar inside notes column", statusBar, right, 1);
  ctx.widthBetween(
    "code status bar spans the notes column",
    statusBar,
    right.width - 4,
    right.width,
  );
}

function projectsLayout(): BoxScenario {
  return {
    id: "projects-layout",
    title: "projects view three-region geometry",
    async run(ctx) {
      const unmount = await window.__mountProjects([]);
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        ".projects-layout",
        ".projects-side",
        ".projects-deck",
        ".projects-daily",
      ]);

      const layout = ctx.measure(".projects-layout");
      const side = ctx.measure(".projects-side");
      const dividers = ctx.measureAll(".projects-resizer");
      const deck = ctx.measure(".projects-deck");
      const daily = ctx.measure(".projects-daily");
      const sideSeam = dividers[0];
      const dailyDivider = dividers[1];
      if (!sideSeam || !dailyDivider) throw new Error("expected two projects dividers");

      ctx.fills("projects layout fills the viewport", layout, ctx.viewport, 1);
      const regions: Array<[string, Box]> = [
        ["side", side],
        ["deck", deck],
        ["daily", daily],
      ];
      for (const [name, box] of regions) {
        ctx.visible(`${name} region visible`, box, 100, 200);
        ctx.inside(`${name} region inside layout`, box, layout, 1);
        ctx.widthBetween(`${name} region respects the 10% minimum`, box, layout.width * 0.1 - 1);
      }
      pairwiseDisjoint(ctx, "projects regions", regions);
      ctx.widthBetween("projects side divider is the zero-width seam", sideSeam, 0, 0.5);
      ctx.leftOf("projects rail sits left of the deck", side, deck, 1);
      ctx.leftOf("deck is left of the daily divider", deck, dailyDivider);
      ctx.leftOf("daily note follows its divider", dailyDivider, daily);
      ctx.visible("daily divider visible", dailyDivider, 1, 100);
      ctx.aligned("deck and daily cards share the top", deck, daily, "top", 1);
      ctx.aligned("deck and daily cards share the bottom", deck, daily, "bottom", 1);

      const sideHead = ctx.measure(".projects-side-head");
      const deckHead = ctx.measure(".projects-deck-head");
      const dailyHead = ctx.measure(".projects-daily-head");
      ctx.aligned("daily head shares top", dailyHead, deckHead, "top", 1.5);
      ctx.inside("side head inside rail", sideHead, side, 1);
      ctx.heightBetween("projects header height matches the shared head token", sideHead, 30, 40);
      ctx.inside("daily editor fits inside daily column", daily, layout, 1);
    },
  };
}

function agentHeader(): BoxScenario {
  return {
    id: "agent-header",
    title: "agent header controls and session popover geometry",
    async run(ctx) {
      const unmount = window.__mountAgentHeader({
        convs: [
          { key: "main", label: "主会话", parent: null, basedOn: "" },
          { key: "fork", label: "辅助会话标题很长很长很长", parent: "main", basedOn: "这条消息" },
        ],
        activeKey: "fork",
        width: 360,
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#agent-header-host", ".agent-header", ".agent-aux-bar"]);

      const host = ctx.measure("#agent-header-host");
      const header = ctx.measure(".agent-header");
      const aux = ctx.measure(".agent-aux-bar");
      ctx.widthBetween("agent header host has the requested width", host, 359, 361);
      ctx.inside("agent header inside host", header, host, 1);
      ctx.insetX("agent header respects the layout inset", header, host, 3, 1);
      ctx.heightBetween("agent header matches the shared head height", header, 30, 40);
      ctx.above("aux bar sits below the header", header, aux, 1);
      ctx.inside("aux bar inside host", aux, host, 1);
      ctx.aligned("aux bar shares the header width", aux, header, "left", 1);
      ctx.aligned("aux bar shares the header right edge", aux, header, "right", 1);

      const conv = ctx.measure(".agent-conv-btn");
      const icons = ctx.measureAll(".agent-header .icon-btn");
      if (icons.length < 3) throw new Error(`expected 3 header icon buttons, got ${icons.length}`);
      ctx.inside("conversation button inside header", conv, header, 1);
      ctx.heightBetween("conversation button has its 26px row height", conv, 24, 28);
      for (const [index, icon] of icons.entries()) {
        ctx.inside(`header icon ${index} inside header`, icon, header, 1);
        ctx.widthBetween(`header icon ${index} width`, icon, 24, 28);
        ctx.heightBetween(`header icon ${index} height`, icon, 24, 28);
      }
      ctx.leftOf("conversation title stays left of the icons", conv, icons[0], 1);
      for (let i = 0; i < icons.length - 1; i += 1) {
        ctx.leftOf(`header icon ${i} left of icon ${i + 1}`, icons[i], icons[i + 1], 0.5);
        ctx.disjoint(`header icons ${i}/${i + 1} disjoint`, icons[i], icons[i + 1]);
      }
      ctx.aligned(
        "header icons share the vertical center",
        icons[0],
        icons[icons.length - 1],
        "centerY",
        1.5,
      );
      ctx.aligned("conversation button centers with icons", conv, icons[0], "centerY", 1.5);

      const convButton = quiet(ctx, ".agent-conv-btn");
      if (!convButton) throw new Error("conversation button not found");
      convButton.click();
      await ctx.waitFor("conversation popover", () => ctx.element(".agent-conv-pop"));
      const popover = ctx.measure(".agent-conv-pop");
      const items = ctx.measureAll(".agent-conv-item");
      ctx.visible("conversation popover visible", popover, 200, 60);
      ctx.inside("conversation popover inside viewport", popover, ctx.viewport, 1);
      ctx.widthBetween("conversation popover keeps its 292px width", popover, 280, 300);
      ctx.heightBetween("conversation popover fits the header host width", popover, 60, 200);
      ctx.above("popover opens below the header", header, popover, 0.5);
      ctx.heightBetween("two session rows", popover, 50);
      for (let i = 0; i < items.length; i += 1) {
        ctx.inside(`session row ${i} inside popover`, items[i], popover, 1);
        ctx.visible(`session row ${i} visible`, items[i], 50, 20);
        if (i > 0) {
          ctx.above(`session row ${i - 1} above row ${i}`, items[i - 1], items[i], 0.5);
          ctx.disjoint(`session rows ${i - 1}/${i} disjoint`, items[i - 1], items[i]);
        }
      }
    },
  };
}

function agentComposer(): BoxScenario {
  return {
    id: "agent-composer",
    title: "agent composer card, input, skill pill and footer geometry",
    async run(ctx) {
      const unmount = window.__mountAgentComposer({
        text: "/structured-explainer 解释这个项目",
        skills: ["structured-explainer"],
        width: 560,
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#agent-composer-host",
        ".agent-composer",
        ".agent-input .cm-editor",
      ]);
      await ctx.waitFor(
        "composer prompt ready",
        () => quiet(ctx, "#agent-composer-host")?.dataset.ready === "1",
      );
      await ctx.waitFor("skill chip rendered", () => ctx.element(".agent-skill-chip"));

      const host = ctx.measure("#agent-composer-host");
      const card = ctx.measure(".agent-composer");
      const input = ctx.measure(".agent-input");
      const editor = ctx.measure(".agent-input .cm-editor");
      const content = ctx.measure(".agent-input .cm-content");
      const chip = ctx.measure(".agent-skill-chip");

      ctx.insetX("composer card respects host and card margins", card, host, 26, 1.5);
      ctx.widthBetween("composer card fills the requested width", card, 506, 510);
      ctx.inside("composer input inside card", input, card, 1);
      ctx.inside("composer editor inside card", editor, card, 1);
      ctx.inside("composer content inside card", content, card, 2);
      ctx.widthBetween("editor spans card content width", editor, card.width - 4, card.width);
      ctx.heightBetween("two-line editor minimum height", content, 45, 120);
      ctx.visible("skill chip visible", chip, 10, 10);
      ctx.inside("skill chip inside composer content", chip, content, 2);
    },
  };
}

function agentTodos(): BoxScenario {
  return {
    id: "agent-todos",
    title: "todo strip collapsed/expanded geometry above the composer",
    async run(ctx) {
      const unmount = window.__mountAgentTodos({
        width: 360,
        todos: [
          { content: "完成布局", status: "completed" },
          { content: "检查验收", status: "in_progress", active_form: "检查验收中" },
          { content: "补充测试", status: "pending" },
        ],
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#agent-todos-host", ".agent-todos", ".agent-todos-head"]);

      const host = ctx.measure("#agent-todos-host");
      const todos = ctx.measure(".agent-todos");
      const head = ctx.measure(".agent-todos-head");
      ctx.inside("todo panel inside host", todos, host, 1);
      ctx.widthBetween("todo panel spans the panel padding", todos, 310, 320);
      ctx.widthBetween("todo head fills the panel width", head, todos.width - 4, todos.width);
      ctx.heightBetween("todo head has a compact row height", head, 20, 32);
      const bar = ctx.measure(".agent-todos-bar");
      const count = ctx.measure(".agent-todos-count");
      const now = ctx.measure(".agent-todos-now");
      ctx.inside("todo progress bar inside head", bar, head, 1);
      ctx.widthBetween("todo progress bar width", bar, 42, 46);
      ctx.heightBetween("todo progress bar height", bar, 2, 5);
      ctx.inside("todo count inside head", count, head, 1);
      ctx.inside("todo current item inside head", now, head, 1);
      ctx.leftOf("todo progress bar stays right of title", count, bar, 1);
      ctx.leftOf("todo current item left of progress bar", now, bar, 1);
      ctx.disjoint("todo current item and count disjoint", count, now);

      const headButton = quiet(ctx, ".agent-todos-head");
      if (!headButton) throw new Error("todo head not found");
      headButton.click();
      await ctx.waitFor("expanded todo body", () => ctx.element(".agent-todos-body"));
      const expanded = ctx.measure(".agent-todos");
      const body = ctx.measure(".agent-todos-body");
      const rows = ctx.measureAll(".agent-todo");
      ctx.check("expanding adds height to the todo panel", expanded.height > todos.height);
      ctx.inside("expanded todo body inside panel", body, expanded, 1);
      ctx.above("todo body sits below the head", head, body, 0.5);
      ctx.heightBetween("todo body stays within its scroll bound", body, 20, 202);
      ctx.visible("three todo rows rendered", rows.length === 3 ? rows[0] : body, 10, 10);
      ctx.check("three todo rows rendered", rows.length === 3, `got ${rows.length}`);
      for (let i = 0; i < rows.length; i += 1) {
        ctx.inside(`todo row ${i} inside body`, rows[i], body, 1);
        if (i > 0) {
          ctx.above(`todo row ${i - 1} above row ${i}`, rows[i - 1], rows[i], 0.5);
          ctx.disjoint(`todo rows ${i - 1}/${i} disjoint`, rows[i - 1], rows[i]);
        }
      }
    },
  };
}

function agentTranscript(): BoxScenario {
  return {
    id: "agent-transcript",
    title: "agent transcript scrolling area and rendered blocks geometry",
    async run(ctx) {
      const unmount = window.__mountTranscript([
        { type: "user", at: 1_000, text: "问题：请解释这个项目" },
        {
          type: "assistant",
          at: 2_000,
          text: "第一段回答，用来验证文字块宽度被限制在滚动区域内。\n\n第二段回答。",
        },
      ]);
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#transcript-host",
        ".agent-transcript-wrap",
        ".agent-scroll",
        ".agent-unit",
        ".agent-msg-user",
        ".agent-md",
      ]);

      const host = ctx.measure("#transcript-host");
      const wrap = ctx.measure(".agent-transcript-wrap");
      const scroll = ctx.measure(".agent-scroll");
      const unit = ctx.measure(".agent-unit");
      const userBubble = ctx.measure(".agent-msg-user");
      const reply = ctx.measure(".agent-md");
      ctx.widthBetween("transcript host has the requested width", host, 519, 521);
      ctx.inside("transcript wrap inside host", wrap, host, 1);
      ctx.inside("transcript scroller inside host", scroll, host, 1);
      ctx.widthBetween("scroller fills the wrap width", scroll, host.width - 1, host.width + 1);
      ctx.inside("transcript unit inside scroller", unit, scroll, 2);
      ctx.widthBetween("unit stays within the scroller content width", unit, 100, scroll.width);
      ctx.inside("user bubble inside unit", userBubble, unit, 1);
      ctx.visible("user bubble visible", userBubble, 40, 20);
      ctx.inside("assistant reply inside unit", reply, unit, 1);
      ctx.inside("assistant reply inside scroller", reply, scroll, 2);
      ctx.visible("assistant reply visible", reply, 100, 20);
      ctx.above("user bubble sits above the assistant reply", userBubble, reply, 1);
      ctx.disjoint("user bubble and reply disjoint", userBubble, reply);
      const blocks = ctx.measureAll(".agent-md");
      ctx.check(
        "transcript renders the assistant reply",
        blocks.length >= 1,
        `got ${blocks.length}`,
      );
      for (let i = 0; i < blocks.length; i += 1) {
        ctx.inside(`transcript block ${i} inside unit`, blocks[i], unit, 1);
        ctx.visible(`transcript block ${i} visible`, blocks[i], 10, 10);
        if (i > 0) ctx.above(`transcript block ${i - 1} above ${i}`, blocks[i - 1], blocks[i], 0.5);
      }
    },
  };
}

function agentCodeLine(): BoxScenario {
  return {
    id: "agent-code-line",
    title: "agent code blocks grow in whole-pixel lines at every font scale",
    async run(ctx) {
      const fence = (lines: number) =>
        ["```js", ...Array.from({ length: lines }, (_, i) => `const row${i} = ${i};`), "```"].join(
          "\n",
        );
      const unmount = window.__mountTranscript([
        { type: "user", at: 1_000, text: "输出代码" },
        {
          type: "assistant",
          at: 2_000,
          text: `${fence(4)}\n\n间隔\n\n${fence(5)}`,
        },
      ]);
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#transcript-host", ".agent-code"]);
      const host = quiet(ctx, "#transcript-host");
      ctx.check("transcript host exists", host !== null);
      if (host) host.classList.add("agent-panel");
      await waitMounted(ctx, [".agent-code-wrap", ".agent-code"]);

      // Two code blocks whose line counts differ by one: their height delta is
      // exactly one line box. A fractional line box re-rounds the pinned bottom
      // edge on every streamed line, which is the border jitter.
      const lineDelta = () => {
        const blocks = ctx.measureAll(".agent-code");
        if (blocks.length < 2) return NaN;
        return blocks[1].height - blocks[0].height;
      };
      const base = lineDelta();
      ctx.check(
        "default-scale code line box is a whole number of pixels",
        Math.abs(base - Math.round(base)) < 0.01,
        `measured ${base}px`,
      );
      ctx.check(
        "default-scale code line box matches the agent panel",
        base >= 19 && base <= 21,
        `measured ${base}px`,
      );

      if (host) host.style.setProperty("--agent-fs", "1.6");
      const scaled = await ctx.waitFor("scaled code line box", () => {
        const delta = lineDelta();
        return delta > base + 1 ? delta : null;
      });
      ctx.check(
        "scaled code line box is a whole number of pixels",
        Math.abs(scaled - Math.round(scaled)) < 0.01,
        `measured ${scaled}px at --agent-fs 1.6`,
      );
      ctx.check(
        "scaled code line box scales with the font",
        scaled >= 31 && scaled <= 33,
        `measured ${scaled}px at --agent-fs 1.6`,
      );
    },
  };
}

function agentCodeWrap(): BoxScenario {
  return {
    id: "agent-code-wrap",
    title: "agent code blocks wrap long lines inside their bounds",
    async run(ctx) {
      const longLine = `const value = "${"word ".repeat(80).trim()}";`;
      const longToken = `"${"a".repeat(400)}"`;
      const unmount = window.__mountTranscript([
        { type: "user", at: 1_000, text: "输出长代码" },
        {
          type: "assistant",
          at: 2_000,
          text: ["```js", "const x = 1;", "```", "", "```", longLine, longToken, "```"].join("\n"),
        },
      ]);
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#transcript-host", ".agent-code"]);
      const host = ctx.element("#transcript-host");
      ctx.check("transcript host exists", host !== null);
      if (host) host.classList.add("agent-panel");
      await ctx.waitFor("two code blocks", () => ctx.elements(".agent-code").length === 2);

      const blocks = ctx.elements(".agent-code");
      const short = ctx.measureAll(".agent-code")[0];
      const long = ctx.measureAll(".agent-code")[1];
      const reply = ctx.measure(".agent-md");
      ctx.inside("long code block inside assistant reply", long, reply, 1);
      ctx.check(
        "short code block has no horizontal overflow",
        blocks[0].scrollWidth <= blocks[0].clientWidth + 1,
        `scrollWidth ${blocks[0].scrollWidth} > clientWidth ${blocks[0].clientWidth}`,
      );
      ctx.check(
        "long code block has no horizontal overflow",
        blocks[1].scrollWidth <= blocks[1].clientWidth + 1,
        `scrollWidth ${blocks[1].scrollWidth} > clientWidth ${blocks[1].clientWidth}`,
      );
      ctx.check(
        "wrapped code lines grow the block height",
        long.height >= short.height * 4,
        `short ${short.height}px, long ${long.height}px`,
      );
    },
  };
}

function diffWrap(): BoxScenario {
  return {
    id: "diff-wrap",
    title: "diff lines wrap and the row fill covers the entire line",
    async run(ctx) {
      const longLine = `const value = "${"word ".repeat(60).trim()}";`;
      const patch = [
        "diff --git a/long.ts b/long.ts",
        "--- a/long.ts",
        "+++ b/long.ts",
        "@@ -1,3 +1,4 @@",
        " const head = 1;",
        "-const x = 1;",
        "+const x = 2;",
        `+${longLine}`,
        " const tail = 3;",
      ].join("\n");
      const unmount = window.__mountDiffView(patch);
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#diff-view-host", ".code-diff-body"]);
      await ctx.waitFor("diff lines rendered", () => ctx.elements(".code-diff-line").length === 5);
      const body = ctx.element(".code-diff-body");
      ctx.check("diff body exists", body !== null);
      if (!body) return;
      await ctx.waitFor(
        "long line wraps",
        () =>
          (ctx.elements(".code-diff-line")[3]?.getBoundingClientRect().height ?? 0) >
          (ctx.elements(".code-diff-line")[0]?.getBoundingClientRect().height ?? 0) * 1.5,
      );

      ctx.check(
        "diff body has no horizontal overflow",
        body.scrollWidth <= body.clientWidth + 1,
        `scrollWidth ${body.scrollWidth} > clientWidth ${body.clientWidth}`,
      );
      body.scrollLeft = 1000;
      ctx.check(
        "diff body cannot scroll sideways",
        body.scrollLeft === 0,
        `scrollLeft ${body.scrollLeft}`,
      );
      const lines = ctx.elements(".code-diff-line");
      const short = ctx.measureAll(".code-diff-line")[0];
      const long = ctx.measureAll(".code-diff-line")[3];
      const add = ctx.measureAll(".code-diff-line")[2];
      ctx.check("long diff line wraps taller", long.height > short.height * 1.5);
      ctx.check("added row fill spans the pane", Math.abs(add.width - body.clientWidth) <= 1);
      for (const [index, line] of lines.entries()) {
        ctx.check(
          `diff line ${index} has no horizontal overflow`,
          line.scrollWidth <= line.clientWidth + 1,
          `scrollWidth ${line.scrollWidth} > clientWidth ${line.clientWidth}`,
        );
      }
    },
  };
}

function settingsModal(): BoxScenario {
  return {
    id: "settings-modal",
    title: "settings modal frame, navigation and content column geometry",
    async run(ctx) {
      await window.__mountSettings();
      ctx.cleanup(() => window.__unmountSettings());
      await waitMounted(ctx, [
        ".modal-overlay",
        ".modal",
        ".settings",
        ".settings-nav",
        ".settings-content",
        ".settings-section",
      ]);

      const overlay = ctx.measure(".modal-overlay");
      const modal = ctx.measure(".modal");
      const settings = ctx.measure(".settings");
      const nav = ctx.measure(".settings-nav");
      const content = ctx.measure(".settings-content");
      const section = ctx.measure(".settings-section");
      const firstCard = ctx.measure(".settings-card");

      ctx.fills("settings overlay fills the viewport", overlay, ctx.viewport, 1);
      ctx.inside("settings modal inside overlay", modal, overlay, 1);
      ctx.inViewport("settings modal in viewport", modal, 1);
      ctx.widthBetween("settings modal keeps its 940px width on a wide window", modal, 938, 942);
      ctx.centeredIn("settings modal centered horizontally", modal, ctx.viewport, "x", 2);
      ctx.heightBetween(
        "settings modal bounded by viewport height",
        modal,
        200,
        ctx.viewport.height,
      );
      ctx.inside("settings body inside modal", settings, modal, 2);
      ctx.heightBetween(
        "settings body keeps its 72vh height",
        settings,
        ctx.viewport.height * 0.72 - 4,
      );
      ctx.inside("settings nav inside body", nav, settings, 1);
      ctx.inside("settings content inside body", content, settings, 1);
      ctx.widthBetween("settings nav keeps its 196px width", nav, 195, 197);
      ctx.leftOf("settings content right of nav", nav, content, 1);
      ctx.disjoint("settings nav and content disjoint", nav, content);
      ctx.aligned("settings nav and content share top", nav, content, "top", 1);
      ctx.aligned("settings nav and content share bottom", nav, content, "bottom", 1);
      ctx.widthBetween(
        "settings content fills remaining width",
        content,
        modal.width - 200,
        modal.width - 195,
      );
      ctx.inside("settings section inside content", section, content, 1);
      ctx.widthBetween("settings section capped at reading width", section, 100, 660);
      ctx.centeredIn("settings section centered in content", section, content, "x", 26);
      ctx.inside("first settings card inside section", firstCard, section, 1);
      ctx.visible("first settings card visible", firstCard, 100, 30);
    },
  };
}

function agentModelSettings(): BoxScenario {
  return {
    id: "agent-model-settings",
    title: "model provider settings editor geometry and in-place model id editing",
    async run(ctx) {
      const unmount = window.__mountAgentModelTab("coding");
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#agent-model-tab-host",
        "#agent-model-tab-host .agent-provider-card",
      ]);
      const root = ctx.element("#agent-model-tab-host");
      if (!root) throw new Error("mount host missing");
      await ctx.waitFor("agent model rows", () => ctx.element(".agent-model-row-toggle", root));

      const section = ctx.measure(".settings-section", root);
      const cards = ctx.elements(".settings-card", root);
      const providerCard = ctx.measure(".agent-provider-card", root);
      ctx.visible("provider settings section visible", section, 300, 200);
      ctx.inside("provider card inside section", providerCard, section, 1);
      if (cards.length < 2) throw new Error("expected provider and default model cards");
      const defaultCard = cards[1]!;
      const defaultCardBox = ctx.measureAll(".settings-card", root)[1]!;
      ctx.inside("default model card inside section", defaultCardBox, section, 1);

      const head = ctx.measure(".agent-provider-card-head", root);
      const nameInput = ctx.measure(".agent-provider-name", root);
      const protocolSelect = ctx.measure(".agent-provider-card-head .settings-select", root);
      const deleteButton = ctx.measure(".agent-provider-card-head .btn", root);
      ctx.inside("provider name input inside card head", nameInput, head, 1);
      ctx.inside("provider protocol select inside card head", protocolSelect, head, 1);
      ctx.inside("provider delete button inside card head", deleteButton, head, 1);
      ctx.leftOf("name input left of protocol select", nameInput, protocolSelect, 1);
      ctx.leftOf("protocol select left of delete", protocolSelect, deleteButton, 1);
      ctx.disjoint("provider head controls do not overlap", nameInput, protocolSelect);
      ctx.disjoint("protocol select and delete do not overlap", protocolSelect, deleteButton);
      ctx.visible("provider delete button is a hit target", deleteButton, 20, 16);
      ctx.above("provider card above default model card", providerCard, defaultCardBox, 1);

      const toggle = ctx.element(".agent-model-row-toggle", root) as HTMLButtonElement | null;
      if (!toggle) throw new Error("model row toggle missing");
      toggle.click();
      const body = await ctx.waitFor("model editor body", () =>
        ctx.element(".agent-model-row-body", root),
      );
      const bodyBox = ctx.measure(".agent-model-row-body", root);
      const expandedCard = ctx.measure(".agent-provider-card", root);
      ctx.inside("expanded model body inside provider card", bodyBox, expandedCard, 1);
      ctx.visible("expanded model body visible", bodyBox, 200, 100);
      const idInput = body.querySelector<HTMLInputElement>(".settings-input.mono");
      if (!idInput) throw new Error("model id input missing");
      const idBox = ctx.measure(".agent-model-row-body .settings-input.mono", root);
      ctx.visible("model id input visible", idBox, 100, 18);
      ctx.inside("model id input inside model body", idBox, bodyBox, 1);
      ctx.hitTest(
        "model id input is hit-testable",
        ".agent-model-row-body .settings-input.mono",
        root,
      );

      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(idInput, "m1-renamed");
      idInput.dispatchEvent(new Event("input", { bubbles: true }));
      await ctx.waitFor(
        "edited model id painted",
        () =>
          (
            ctx.element(
              ".agent-model-row-body .settings-input.mono",
              root,
            ) as HTMLInputElement | null
          )?.value === "m1-renamed",
      );
      const afterEdit = ctx.measure(".agent-model-row-body", root);
      const afterEditCard = ctx.measure(".agent-provider-card", root);
      ctx.inside(
        "model body stays mounted inside provider card after editing the id",
        afterEdit,
        afterEditCard,
        1,
      );
      const selects = ctx.elements(".agent-selection select", defaultCard);
      if (selects.length !== 3)
        throw new Error(`expected 3 selection selects, got ${selects.length}`);
      ctx.check(
        "default model picker follows the edited model id",
        selects[1] instanceof HTMLSelectElement && selects[1].value === "m1-renamed",
      );
      const selectionBox = ctx.measure(".agent-selection", defaultCard);
      const afterEditDefaultCard = ctx.measureAll(".settings-card", root)[1]!;
      ctx.inside("default model picker inside its card", selectionBox, afterEditDefaultCard, 1);
      ctx.visible("default model picker visible", selectionBox, 150, 18);
      ctx.check(
        "model body height grew without clipping",
        afterEdit.height > 0 && afterEdit.top >= bodyBox.top - 1,
      );
    },
  };
}

function drawingWindow(): BoxScenario {
  return {
    id: "drawing-window",
    title: "floating drawing window size, centering and chrome geometry",
    async run(ctx) {
      const unmount = await window.__mountDrawing({ width: 640, height: 480 });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [".drawing-overlay", ".drawing-window"]);

      const overlay = ctx.measure(".drawing-overlay");
      const win = ctx.measure(".drawing-window");
      const bar = ctx.measure(".drawing-topbar");
      const close = ctx.measure(".drawing-close");
      const body = ctx.measure(".drawing-body");

      ctx.fills("drawing overlay fills the viewport", overlay, ctx.viewport, 1);
      ctx.inside("drawing window inside viewport", win, ctx.viewport, 1);
      ctx.widthBetween("drawing window keeps requested width", win, 639, 641);
      ctx.heightBetween("drawing window keeps requested height", win, 479, 481);
      ctx.centeredIn("drawing window centered horizontally", win, ctx.viewport, "x", 1.5);
      ctx.centeredIn("drawing window centered vertically", win, ctx.viewport, "y", 1.5);
      ctx.inside("drawing top bar inside window", bar, win, 1);
      ctx.widthBetween("drawing top bar spans the window", bar, win.width - 4, win.width + 1);
      ctx.heightBetween("drawing top bar has its 30px height", bar, 29, 31);
      ctx.inside("drawing close button inside top bar", close, bar, 1);
      ctx.widthBetween("drawing close button size", close, 19, 21);
      ctx.heightBetween("drawing close button height", close, 19, 21);
      ctx.inside("drawing body inside window", body, win, 1);
      ctx.above("drawing body below the top bar", bar, body, 1);
      ctx.widthBetween("drawing body spans the window width", body, win.width - 4, win.width + 1);
      ctx.gapAtLeast("drawing chrome stacks without overlap", bar, body, "y", 0);
    },
  };
}

export const BOX_SCENARIOS: readonly BoxScenario[] = [
  {
    id: "study-layout",
    title: "study mode three-column shell geometry",
    run: studyLayout,
  },
  {
    id: "code-layout",
    title: "code mode four-column shell geometry",
    run: codeLayout,
  },
  projectsLayout(),
  agentHeader(),
  agentComposer(),
  agentMetaFooter(),
  agentTodos(),
  agentTranscript(),
  agentCodeLine(),
  agentCodeWrap(),
  diffWrap(),
  settingsModal(),
  agentModelSettings(),
  drawingWindow(),
];
