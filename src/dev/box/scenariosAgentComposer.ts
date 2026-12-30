import "@/commands/builtin";
import type { BoxScenario } from "./runner";
import { quiet, waitMounted } from "./scenariosHelpers";

export function agentComposer(): BoxScenario {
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

export function agentSkillHint(): BoxScenario {
  return {
    id: "agent-skill-hint",
    title: "skill argument hint ghost text sits after the pill inside the composer",
    async run(ctx) {
      const unmount = window.__mountAgentComposer({
        text: "/structured-explainer ",
        skills: [
          {
            name: "structured-explainer",
            argumentHint: "",
            argumentNames: ["目标", "格式"],
          },
        ],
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
      await ctx.waitFor("skill hint rendered", () => ctx.element(".agent-skill-hint"));

      const content = ctx.measure(".agent-input .cm-content");
      const chip = ctx.measure(".agent-skill-chip");
      const hint = ctx.measure(".agent-skill-hint");

      ctx.visible("skill hint visible", hint, 20, 10);
      ctx.inside("skill hint inside composer content", hint, content, 2);
      ctx.leftOf("skill hint follows the chip", chip, hint);
      ctx.gapAtLeast("space between chip and hint", chip, hint, "x", 2);
      ctx.heightBetween("hint stays on the input line", hint, 8, 30);
    },
  };
}

export function agentTodos(): BoxScenario {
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

export function agentTranscript(): BoxScenario {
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

export function agentToolSearchSilent(): BoxScenario {
  return {
    id: "agent-toolsearch-silent",
    title: "ToolSearch meta-call is absorbed while the MCP call it enabled stays visible",
    async run(ctx) {
      const unmount = window.__mountAgentTranscript({
        width: 520,
        busy: true,
        rows: [
          {
            kind: "tool",
            id: "t1",
            name: "ToolSearch",
            input: { query: "select:mcp__browseros__tabs" },
            output: '<functions><function>{"name":"mcp__browseros__tabs"}</function></functions>',
            ok: true,
          },
          {
            kind: "tool",
            id: "t2",
            name: "mcp__browseros__tabs",
            input: {},
            output: "[]",
            ok: true,
          },
        ],
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#agent-transcript-host",
        ".agent-scroll",
        ".agent-turn-work",
        ".agent-tool",
      ]);
      const cards = ctx.measureAll(".agent-tool");
      ctx.check(
        "ToolSearch is not drawn as a tool card",
        cards.length === 1,
        `got ${cards.length}`,
      );
      const text = document.querySelector("#agent-transcript-host")?.textContent ?? "";
      ctx.check(
        "no ToolSearch label leaks into the transcript",
        !text.includes("ToolSearch"),
        text.slice(0, 200),
      );
      const card = ctx.measure(".agent-tool");
      const work = ctx.measure(".agent-turn-work");
      ctx.inside("MCP tool card inside the work section", card, work, 2);
      ctx.visible("MCP tool card visible", card, 100, 12);
      const kind = ctx.element(".agent-tool-kind");
      ctx.check(
        "the visible card is the MCP call",
        kind?.textContent === "已调用 MCP",
        kind?.textContent ?? "",
      );
    },
  };
}

/**
 * A file tool row shows the absolute path it touched: the resolved path sits
 * right after the file name on the same line, wraps inside the row instead of
 * overflowing the panel, and keeps the chip's name line leading it.
 */
export function agentToolAbsolutePath(): BoxScenario {
  const root = "/Users/baike3/CodeRepo/h20-gpu";
  return {
    id: "agent-tool-absolute-path",
    title: "file tool rows show the resolved absolute path after the file name",
    async run(ctx) {
      const unmount = window.__mountAgentTranscript({
        width: 520,
        busy: true,
        fileRoot: root,
        rows: [
          {
            kind: "tool",
            id: "w1",
            name: "Write",
            input: {
              file_path: "docs/references/style-contract.md",
              content: "a\nb\n",
            },
            output: "wrote style-contract.md",
            ok: true,
          },
        ],
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#agent-transcript-host",
        ".agent-tool",
        ".agent-file-name",
        ".agent-file-path",
      ]);
      const expected = `${root}/docs/references/style-contract.md`;
      const name = ctx.element(".agent-file-name");
      const path = ctx.element(".agent-file-path");
      ctx.check("the chip keeps the bare file name", name?.textContent === "style-contract.md");
      ctx.check(
        "the row shows the resolved absolute path",
        path?.textContent === expected,
        path?.textContent ?? "",
      );
      const summary = ctx.measure(".agent-tool summary");
      const head = ctx.measure(".agent-file-head");
      const pathBox = ctx.measure(".agent-file-path");
      const tool = ctx.measure(".agent-tool");
      ctx.visible("absolute path visible", pathBox, 80, 8);
      ctx.inside("absolute path inside the tool row", pathBox, tool, 1);
      ctx.inside("absolute path stays inside the summary", pathBox, summary, 1);
      ctx.leftOf("absolute path sits after the file name", head, pathBox, 0);
      ctx.check(
        "file name and absolute path share one line",
        pathBox.top < head.bottom - 2 && pathBox.bottom > head.top + 2,
        `name ${head.top.toFixed(1)}–${head.bottom.toFixed(1)}, path ${pathBox.top.toFixed(1)}–${pathBox.bottom.toFixed(1)}`,
      );
      ctx.widthBetween("absolute path stays within the panel", pathBox, 80, 520);
      ctx.check(
        "the full path is readable text, not ellipsized",
        (path?.textContent ?? "").endsWith("style-contract.md") &&
          (path?.textContent ?? "").startsWith("/Users/"),
      );
    },
  };
}

/**
 * The read shade of the assistant column shares the study readers' page step:
 * the past content above the boundary takes 1 - step of the column height, and
 * changing the 阅读 setting moves the boundary without remounting the panel.
 */
export function agentReadShade(): BoxScenario {
  return {
    id: "agent-read-shade",
    title: "agent read shade height follows the shared page step",
    async run(ctx) {
      const store = window.__store.getState();
      const previous = store.settings.studyPageStep;
      ctx.cleanup(() => window.__store.getState().patchSettings({ studyPageStep: previous }));
      store.patchSettings({ studyPageStep: 0.5 });
      const unmount = window.__mountAgentTranscript({
        width: 520,
        rows: [{ kind: "text", text: "读阴影的高度由阅读设置决定。" }],
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        "#agent-transcript-host",
        ".agent-transcript-wrap",
        ".agent-read-guide",
        ".agent-read-shade",
      ]);

      const wrap = ctx.measure(".agent-transcript-wrap");
      const heightFor = (step: number) => wrap.height * (1 - step);
      const shade = ctx.measure(".agent-read-shade");
      ctx.inside("read shade inside the transcript column", shade, wrap, 1);
      ctx.widthBetween("read shade spans the column width", shade, wrap.width - 1, wrap.width);
      ctx.aligned("read shade hangs from the column top", shade, wrap, "top", 1);
      ctx.heightBetween(
        "default 50% step leaves a half-height shade",
        shade,
        heightFor(0.5) - 2,
        heightFor(0.5) + 2,
      );

      const shadeHeight = () => {
        const el = ctx.element(".agent-read-shade");
        return el === null ? null : el.getBoundingClientRect().height;
      };
      window.__store.getState().patchSettings({ studyPageStep: 0.3 });
      await ctx.waitFor(
        "shade follows a 30% step (70% of the column)",
        () => Math.abs((shadeHeight() ?? -1) - heightFor(0.3)) <= 2,
      );
      window.__store.getState().patchSettings({ studyPageStep: 0.8 });
      await ctx.waitFor(
        "shade follows an 80% step (20% of the column)",
        () => Math.abs((shadeHeight() ?? -1) - heightFor(0.8)) <= 2,
      );
      ctx.inside(
        "read shade stays inside the column after the change",
        ctx.measure(".agent-read-shade"),
        wrap,
        1,
      );
    },
  };
}

/**
 * The skill pill's text shares the baseline of the text typed after it: the
 * 2026-12-28 screenshot showed the pill's name riding a few pixels above the
 * following text (its old bottom padding lifted it off the baseline). The
 * glyph boxes of both runs are the browser's own Range rects, so the check
 * fails on any padding/vertical-align change that moves one off the other.
 */
/**
 * The global highlight shortcut (⌘Esc) in the study three-column layout while
 * the notes column owns the keyboard: the visible web reader takes the
 * switch instead of the key being swallowed, and a second press leaves it.
 */
export function studyNotesHighlightShortcut(): BoxScenario {
  return {
    id: "study-notes-highlight-shortcut",
    title: "⌘Esc targets whichever study column holds the middle, from the notes keyboard region",
    async run(ctx) {
      window.__installGlobalKeys();
      const store = window.__store.getState();
      const previousLock = store.settings.notesPositionLocked;
      const previousTranslate = store.settings.studyTranslate;
      const previousContent = store.studyContent;
      const previousColumns = store.mainColumns;
      ctx.cleanup(() => {
        window.__store.getState().patchSettings({
          notesPositionLocked: previousLock,
          studyTranslate: previousTranslate,
        });
        window.__store.getState().setStudyContent(previousContent);
        window.__store.setState({ mainColumns: previousColumns });
      });
      window.__store.getState().patchSettings({
        notesPositionLocked: true,
        studyTranslate: { enabled: true },
      });
      // Another scenario may have left the Agent column in the middle.
      window.__store.setState({
        mainColumns: { ...previousColumns, study: "content" },
      });
      const unmount = window.__mountStudyLayout();
      ctx.cleanup(unmount);
      await waitMounted(ctx, [".study-layout", ".study-right .editor-pane", ".content-pane"]);
      window.__store.getState().setStudyContent({
        kind: "url",
        url: "https://example.com/",
        title: "e",
      });
      await ctx.waitFor("web toolbar", () => ctx.element(".content-pane .pdf-tool-btn"));

      const notes = ctx.element(".study-right .editor-pane");
      if (!notes) throw new Error("notes column not found");
      // The notes column owns the keyboard (the user typed there last).
      notes.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      const press = () => {
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        notes.dispatchEvent(event);
        return event;
      };
      const highlightOn = () =>
        Array.from(document.querySelectorAll(".content-pane .pdf-tool-btn")).some(
          (button) =>
            button.classList.contains("active") && (button.textContent ?? "").includes("高亮"),
        );

      const on = press();
      ctx.check("the shortcut is consumed in the notes region", on.defaultPrevented);
      await ctx.waitFor("the web highlight button turns on", highlightOn);
      ctx.check(
        "the Agent panel stays out of highlight mode",
        !ctx.element(".agent-transcript-wrap")?.classList.contains("is-highlighting"),
      );

      const off = press();
      ctx.check("the second press is consumed as well", off.defaultPrevented);
      await ctx.waitFor("the web highlight button turns off", () => !highlightOn());

      // Clicking the Agent panel puts it in the middle; the shortcut now
      // targets its prose instead of the side reader.
      const panel = ctx.element(".agent-panel");
      if (!panel) throw new Error("agent panel not found");
      panel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await ctx.waitFor("the Agent panel is the middle column", () =>
        ctx.element(".study-layout")?.classList.contains("agent-focused"),
      );
      const agentOn = () =>
        ctx.element(".agent-transcript-wrap")?.classList.contains("is-highlighting") ?? false;
      const agentPress = press();
      ctx.check(
        "the shortcut is consumed with the Agent panel in the middle",
        agentPress.defaultPrevented,
      );
      await ctx.waitFor("the Agent highlight tool turns on", agentOn);
      ctx.check("the side web reader stays out of highlight mode", !highlightOn());
      const agentOff = press();
      ctx.check("the second Agent press is consumed as well", agentOff.defaultPrevented);
      await ctx.waitFor("the Agent highlight tool turns off", () => !agentOn());
    },
  };
}

export function agentSkillChipAlign(): BoxScenario {
  return {
    id: "agent-skill-chip-align",
    title: "skill pill text shares the baseline of the following typed text",
    async run(ctx) {
      const unmount = window.__mountAgentComposer({
        text: "/html-explainer 后续文本",
        skills: ["html-explainer"],
        width: 560,
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#agent-composer-host", ".agent-skill-chip"]);
      await ctx.waitFor(
        "composer prompt ready",
        () => quiet(ctx, "#agent-composer-host")?.dataset.ready === "1",
      );
      const chip = ctx.element(".agent-skill-chip");
      const line = ctx.element(".agent-input .cm-line");
      if (!chip || !line) throw new Error("skill chip or input line not found");
      const glyphBox = (range: Range) => {
        const r = range.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, height: r.height, left: r.left, right: r.right };
      };
      const chipRange = document.createRange();
      chipRange.selectNodeContents(chip);
      const chipText = glyphBox(chipRange);
      let following: ReturnType<typeof glyphBox> | null = null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = node.textContent ?? "";
        const at = text.indexOf("后续文本");
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 4);
        following = glyphBox(range);
      }
      if (!following) throw new Error("following text not found in the input line");
      ctx.visible("skill chip visible", ctx.measure(".agent-skill-chip"), 40, 14);
      ctx.check(
        "the pill text sits on the following text's baseline",
        Math.abs(chipText.top - following.top) <= 0.5 &&
          Math.abs(chipText.bottom - following.bottom) <= 0.5,
        `pill ${chipText.top}..${chipText.bottom}, text ${following.top}..${following.bottom}`,
      );
      ctx.check(
        "the following text stays right of the pill",
        following.left >= chipText.right,
        `following left ${following.left}, pill right ${chipText.right}`,
      );
      const chipBox = ctx.measure(".agent-skill-chip");
      const lineBox = ctx.measure(".agent-input .cm-line");
      ctx.inside("skill pill sits inside the input line", chipBox, lineBox, 0.5);
      ctx.heightBetween("the pill does not grow the input line", lineBox, 20, 24);
    },
  };
}

/** The client box of a text range over `quote` in the rendered prose (null when the text is not there). */
function quoteBox(
  quote: string,
): { left: number; top: number; right: number; bottom: number } | null {
  for (const block of document.querySelectorAll(".agent-md-text")) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      const at = (text.nodeValue ?? "").indexOf(quote);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + quote.length);
      const rect = range.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    }
  }
  return null;
}

/**
 * The highlight tool in the agent panel: a mark covers exactly the quoted
 * prose (the same box as the quote's own text range), the mark layer never
 * intercepts the pointer, and the prose carries the heavier I-beam while the
 * tool is on.
 */
export function agentHighlightMarks(): BoxScenario {
  const quote = "可以被高亮";
  const body = `第一段文字，${quote}的正文，见[链接](https://example.com)。\n\n第二段保持原样，确认标记只覆盖引用的文字。`;
  return {
    id: "agent-highlight-marks",
    title: "the highlight tool marks the quoted prose and switches the cursor",
    async run(ctx) {
      const unmount = window.__mountAgentTranscript({
        width: 520,
        rows: [{ kind: "text", text: body }],
        highlights: [{ quote }],
        highlightTool: true,
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#agent-transcript-host", ".agent-md-text", ".agent-hl-mark"]);

      const mark = ctx.measure(".agent-hl-mark");
      const prose = ctx.measure(".agent-md-text");
      const md = ctx.measure(".agent-md");
      ctx.visible("mark visible", mark, 20, 8);
      ctx.inside("mark inside the prose block", mark, prose, 1);
      ctx.inside("mark inside the message", mark, md, 1);

      const quoteRange = quoteBox(quote);
      if (!quoteRange) throw new Error("the quoted text is not in the prose");
      ctx.check(
        "mark starts where the quoted text starts",
        Math.abs(mark.left - quoteRange.left) <= 2,
        `mark ${mark.left.toFixed(1)}, quote ${quoteRange.left.toFixed(1)}`,
      );
      ctx.check(
        "mark ends where the quoted text ends",
        Math.abs(mark.right - quoteRange.right) <= 2,
        `mark ${mark.right.toFixed(1)}, quote ${quoteRange.right.toFixed(1)}`,
      );
      ctx.check(
        "mark covers the quoted line",
        Math.abs(mark.top - quoteRange.top) <= 3 && Math.abs(mark.bottom - quoteRange.bottom) <= 3,
        `mark ${mark.top.toFixed(1)}–${mark.bottom.toFixed(1)}, quote ${quoteRange.top.toFixed(1)}–${quoteRange.bottom.toFixed(1)}`,
      );

      // The mark layer is decoration: clicks and selections belong to the text.
      ctx.check(
        "mark layer ignores the pointer",
        ctx.computed(".agent-hl-layer", "pointer-events") === "none" &&
          ctx.computed(".agent-hl-mark", "pointer-events") === "none",
      );
      ctx.check(
        "mark blends like a highlighter",
        ctx.computed(".agent-hl-mark", "mix-blend-mode") === "multiply",
      );
      // The tool's heavier I-beam is the shared PDF highlight cursor, and it
      // covers the whole reading area: the scroller, the prose that inherits
      // it, and the gaps between rows.
      const cursor = ctx.computed(".agent-scroll", "cursor");
      ctx.check(
        "the reading area shows the highlight cursor while the tool is on",
        cursor.includes("pdf-highlight") && cursor.includes("12 12") && cursor.endsWith("text"),
        cursor,
      );
      ctx.check(
        "the prose inherits the highlight cursor",
        ctx.computed(".agent-md-text", "cursor") === cursor,
        ctx.computed(".agent-md-text", "cursor"),
      );
      // A link inside the prose keeps its own hand.
      ctx.check(
        "links inside the prose keep their pointer",
        ctx.computed(".agent-md-text a", "cursor") === "pointer",
        ctx.computed(".agent-md-text a", "cursor"),
      );
    },
  };
}

/** The header button that switches the highlight tool, with its active state. */
export function agentHighlightToggle(): BoxScenario {
  return {
    id: "agent-highlight-toggle",
    title: "the header highlight button shows its active state and reports a click",
    async run(ctx) {
      const unmount = window.__mountAgentHeader({
        convs: [{ key: "main", label: "主会话", parent: null, basedOn: "" }],
        activeKey: "main",
        width: 420,
        highlightTool: true,
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#agent-header-host", ".agent-header", "[data-agent-highlight]"]);
      const button = ctx.measure("[data-agent-highlight]");
      const header = ctx.measure(".agent-header");
      ctx.visible("highlight button visible", button, 20, 20);
      ctx.inside("highlight button inside the header", button, header, 1);
      const el = ctx.element("[data-agent-highlight]");
      ctx.check("the active tool is marked", el?.classList.contains("is-active") === true);
      ctx.check(
        "the button reports its pressed state",
        el?.getAttribute("aria-pressed") === "true",
      );
      // The click leaves the pointer on the button: the button itself has to
      // show the tool's cursor, or nothing changes until the mouse moves.
      const cursor = ctx.computed("[data-agent-highlight]", "cursor");
      ctx.check(
        "the active button shows the highlight cursor",
        cursor.includes("pdf-highlight") && cursor.endsWith("text"),
        cursor,
      );
      el?.click();
      ctx.check(
        "a click toggles the tool",
        (quiet(ctx, "#agent-header-host")?.dataset.lastAction ?? "") === "highlight",
      );
    },
  };
}

/**
 * The global highlight shortcut (⌘Esc) in the real panel: while the Agent
 * region owns the keyboard, pressing it turns the tool on (the transcript
 * shows the highlight cursor) and a second press turns it off again.
 */
export function agentHighlightShortcut(): BoxScenario {
  return {
    id: "agent-highlight-shortcut",
    title: "⌘Esc toggles the highlight tool and its cursor in the focused Agent panel",
    async run(ctx) {
      window.__installGlobalKeys();
      const unmount = window.__mountStudyLayout();
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        ".study-layout",
        ".study-left .agent-panel",
        ".agent-transcript-wrap",
        ".agent-scroll",
        "[data-agent-highlight]",
      ]);
      const panel = ctx.element(".study-left .agent-panel");
      if (!panel) throw new Error("agent panel not found");
      const send = (key: string, metaKey: boolean) => {
        const event = new KeyboardEvent("keydown", {
          key,
          metaKey,
          bubbles: true,
          cancelable: true,
        });
        panel.dispatchEvent(event);
        return event;
      };
      // Clicking the panel puts the Agent column in the middle (the shortcut
      // targets the middle column); the pointer down claims the Agent region.
      panel.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      panel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await ctx.waitFor("the Agent panel is the middle column", () =>
        ctx.element(".study-layout")?.classList.contains("agent-focused"),
      );

      const on = send("Escape", true);
      ctx.check("the shortcut is consumed", on.defaultPrevented, "⌘Esc was not handled");
      await ctx.waitFor("highlight mode on", () =>
        ctx.element(".agent-transcript-wrap")?.classList.contains("is-highlighting"),
      );
      const cursor = ctx.computed(".agent-scroll", "cursor");
      ctx.check(
        "the Agent transcript shows the highlight cursor",
        cursor.includes("pdf-highlight") && cursor.endsWith("text"),
        cursor,
      );
      ctx.check(
        "the header highlight button reports the tool on",
        ctx.element("[data-agent-highlight]")?.getAttribute("aria-pressed") === "true",
      );

      // Plain Esc is not the switch: the tool has to stay on until ⌘Esc again.
      send("Escape", false);
      await new Promise((resolve) => setTimeout(resolve, 60));
      ctx.check(
        "a plain Escape does not leave the highlight tool",
        ctx.element(".agent-transcript-wrap")?.classList.contains("is-highlighting") === true,
      );

      send("Escape", true);
      await ctx.waitFor(
        "highlight mode off",
        () => !ctx.element(".agent-transcript-wrap")?.classList.contains("is-highlighting"),
      );
      const cursorOff = ctx.computed(".agent-scroll", "cursor");
      ctx.check("the highlight cursor is gone", !cursorOff.includes("pdf-highlight"), cursorOff);
      ctx.check(
        "the header highlight button reports the tool off",
        ctx.element("[data-agent-highlight]")?.getAttribute("aria-pressed") === "false",
      );
    },
  };
}
