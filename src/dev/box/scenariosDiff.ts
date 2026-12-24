import type { BoxScenario } from "./runner";
import { waitMounted } from "./scenariosHelpers";

export function diffWrap(): BoxScenario {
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

/** A minimal unified patch whose lines are the given complete content lines. */
function makePatch(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${lines.length} +1,${lines.length} @@`,
    ...lines,
  ].join("\n");
}

/**
 * The virtualized diff pane over a patch far taller than the viewport: only a
 * window of rows is mounted, the sticky file header stays pinned, scrolling
 * mounts the right rows (including the final line), and narrowing the pane
 * re-wraps the visible long line without horizontal overflow or overlap.
 */
export function diffVirtualized(): BoxScenario {
  return {
    id: "diff-virtualized",
    title: "diff pane mounts only the rows around the viewport and reflows on resize",
    async run(ctx) {
      const lines: string[] = [];
      for (let i = 0; i < 1500; i += 1) {
        const text =
          i % 10 === 0
            ? ` const very_long_identifier_${i} = "${"word ".repeat(30).trim()}";`
            : ` const value_${i} = ${i};`;
        lines.push(`${i % 3 === 0 ? "-" : "+"}${text}`);
      }
      const unmount = window.__mountDiffView(makePatch("huge.ts", lines));
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#diff-view-host", ".code-diff-body", ".code-diff-list"]);
      await ctx.waitFor("a bounded window of lines is mounted", () => {
        const count = ctx.elements(".code-diff-line").length;
        return count > 10 && count < 120;
      });

      const body = ctx.element(".code-diff-body") as HTMLDivElement;
      const host = ctx.element("#diff-view-host") as HTMLDivElement;
      const list = ctx.element(".code-diff-list") as HTMLDivElement;
      const rendered = ctx.elements(".code-diff-line").length;
      ctx.check(
        "a 1500-line patch mounts only its visible window",
        rendered < 120,
        `${rendered} lines mounted`,
      );
      ctx.check(
        "the virtual spacer carries the whole patch height",
        Number.parseFloat(list.style.height) > 20_000,
        `list height ${list.style.height}`,
      );
      ctx.check(
        "the pane stays a small DOM tree",
        document.querySelectorAll("#diff-view-host *").length < 900,
        `${document.querySelectorAll("#diff-view-host *").length} nodes`,
      );

      const lineHeightOf = (needle: string): number => {
        const el = ctx
          .elements(".code-diff-line")
          .find((node) => node.textContent?.includes(needle));
        return el ? el.getBoundingClientRect().height : 0;
      };
      await ctx.waitFor(
        "the long first line wraps taller than a short line",
        () => lineHeightOf("very_long_identifier_0") > lineHeightOf("value_1 = 1") * 1.5,
      );
      const longAtWide = lineHeightOf("very_long_identifier_0");

      const scrollTo = (top: number) => {
        body.scrollTop = top;
        body.dispatchEvent(new Event("scroll"));
      };
      scrollTo(10_000);
      await ctx.waitFor(
        "scrolling to the middle mounts rows from the middle",
        () =>
          ctx.elements(".code-diff-line").length > 0 &&
          !ctx
            .elements(".code-diff-line")
            .some((node) => node.textContent?.includes("very_long_identifier_0 ")),
      );
      await ctx.waitFor(
        "the sticky header of the scrolled patch is mounted",
        () => ctx.element(".code-change-head") !== null,
      );
      const bodyBox = ctx.measure(".code-diff-body");
      const headBox = ctx.measure(".code-change-head");
      ctx.aligned("file header pins to the top of the scrollport", headBox, bodyBox, "top", 1);
      ctx.heightBetween("pinned file header keeps its 28px row", headBox, 27, 29);
      const bodyRows = ctx.elements(".code-change-body > *");
      ctx.check(
        "the scrolled window stays bounded",
        bodyRows.length > 0 && bodyRows.length < 120,
        `${bodyRows.length} rows mounted`,
      );
      const boxes = bodyRows.map((row) => row.getBoundingClientRect());
      const overlapping = boxes.slice(1).filter((box, i) => box.top < boxes[i].bottom - 1);
      ctx.check("virtual rows stack without overlap", overlapping.length === 0);

      scrollTo(body.scrollHeight);
      await ctx.waitFor("dragging to the bottom reaches the last line", () =>
        ctx
          .elements(".code-diff-line")
          .some((node) => node.textContent?.includes("value_1499 = 1499")),
      );
      ctx.check(
        "the bottom scroll lands at the end of the content",
        Math.abs(body.scrollTop - (body.scrollHeight - body.clientHeight)) <= 2,
        `scrollTop ${body.scrollTop} vs max ${body.scrollHeight - body.clientHeight}`,
      );

      scrollTo(0);
      await ctx.waitFor("scrolling back to the top mounts the first lines again", () =>
        ctx
          .elements(".code-diff-line")
          .some((node) => node.textContent?.includes("very_long_identifier_0 ")),
      );
      await ctx.waitFor(
        "the long line has its wide height restored",
        () => Math.abs(lineHeightOf("very_long_identifier_0") - longAtWide) <= 1,
      );
      host.style.width = "300px";
      await ctx.waitFor(
        "narrowing the pane re-wraps the visible long line",
        () => lineHeightOf("very_long_identifier_0") > longAtWide * 1.3,
      );
      const narrowBody = ctx.measure(".code-diff-body");
      ctx.check(
        "narrowing never introduces horizontal overflow",
        body.scrollWidth <= body.clientWidth + 1,
        `scrollWidth ${body.scrollWidth} > clientWidth ${body.clientWidth}`,
      );
      const firstLine = ctx.elements(".code-diff-line")[0];
      if (firstLine) {
        ctx.check(
          "wrapped diff rows fill the narrowed pane",
          Math.abs(firstLine.getBoundingClientRect().width - narrowBody.width) <= 1,
          `${firstLine.getBoundingClientRect().width} vs ${narrowBody.width}`,
        );
      }
      await ctx.waitFor("rows settle disjoint after the width re-wrap", () => {
        const boxes = ctx
          .elements(".code-change-body > *")
          .map((row) => row.getBoundingClientRect());
        return boxes.slice(1).every((box, i) => box.top >= boxes[i].bottom - 1);
      });
    },
  };
}

/**
 * Several changed files: groups outside the viewport are unmounted, the file
 * header sticks to its own patch, folding/unfolding keeps the virtual layout
 * consistent, and the tree's target request scrolls an unmounted file to the top.
 */
export function diffGroups(): BoxScenario {
  return {
    id: "diff-groups",
    title: "multi-file diff virtualizes groups, pins headers and jumps to a file",
    async run(ctx) {
      const small = (prefix: string) =>
        makePatch(
          `${prefix}.ts`,
          Array.from({ length: 4 }, (_, i) => ` const ${prefix}_line_${i} = ${i};`),
        );
      const unmount = window.__mountDiffViewFiles([
        { path: "a.ts", patch: small("a") },
        {
          path: "b.ts",
          patch: makePatch(
            "b.ts",
            Array.from({ length: 400 }, (_, i) => `+ const b_line_${i} = ${i};`),
          ),
        },
        {
          path: "c.ts",
          patch: makePatch(
            "c.ts",
            Array.from({ length: 300 }, (_, i) => `+ const c_line_${i} = ${i};`),
          ),
        },
      ]);
      ctx.cleanup(unmount);
      await waitMounted(ctx, ["#diff-view-host", ".code-diff-body", ".code-diff-list"]);
      await ctx.waitFor("the first group's rows are mounted", () =>
        ctx.elements(".code-diff-line").some((node) => node.textContent?.includes("a_line_0")),
      );

      ctx.check(
        "a far group below the viewport is not mounted",
        ctx.element('.code-change[data-diff-path="c.ts"]') === null,
      );
      const initialRows = ctx.elements(".code-change-body > *").length;
      ctx.check(
        "the mounted rows stay bounded across groups",
        initialRows < 140,
        `${initialRows} rows`,
      );

      const body = ctx.element(".code-diff-body") as HTMLDivElement;
      const scrollTo = (top: number) => {
        body.scrollTop = top;
        body.dispatchEvent(new Event("scroll"));
      };
      // Deep inside b.ts: a.ts leaves the DOM and b.ts's header pins to the top.
      scrollTo(4000);
      await ctx.waitFor(
        "a far group above the viewport unmounts",
        () => ctx.element('.code-change[data-diff-path="a.ts"]') === null,
      );
      await ctx.waitFor(
        "the b.ts group mounts with its header",
        () => ctx.element('.code-change[data-diff-path="b.ts"] .code-change-head') !== null,
      );
      const bodyBox = ctx.measure(".code-diff-body");
      const bHead = ctx.measure('.code-change[data-diff-path="b.ts"] .code-change-head');
      ctx.aligned("b.ts header pins to the scrollport top", bHead, bodyBox, "top", 1);
      ctx.check(
        "b.ts rows are on screen under its pinned header",
        ctx.elements(".code-diff-line").some((node) => node.textContent?.includes("b_line_")),
      );

      // Fold and unfold b.ts from its header button.
      const heightBefore = Number.parseFloat(
        (ctx.element(".code-diff-list") as HTMLDivElement).style.height,
      );
      (
        ctx.element('.code-change[data-diff-path="b.ts"] .code-change-head') as HTMLButtonElement
      ).click();
      await ctx.waitFor("folding the huge group collapses its rows", () =>
        ctx.elements(".code-change-body > *").every((row) => !row.textContent?.includes("b_line_")),
      );
      const heightFolded = Number.parseFloat(
        (ctx.element(".code-diff-list") as HTMLDivElement).style.height,
      );
      ctx.check(
        "folding a group shrinks the virtual list",
        heightFolded < heightBefore - 5000,
        `${heightBefore} -> ${heightFolded}`,
      );
      // Naming b.ts in the tree unfolds it and pins its header back at the top.
      window.__codeStore.getState().setDiffFile("b.ts");
      await ctx.waitFor("unfolding mounts the group's visible rows again", () =>
        ctx.elements(".code-diff-line").some((node) => node.textContent?.includes("b_line_")),
      );
      await ctx.waitFor("the unfolded group's header pins to the scrollport top", () => {
        const head = ctx.element('.code-change[data-diff-path="b.ts"] .code-change-head');
        if (!head) return false;
        return Math.abs(head.getBoundingClientRect().top - body.getBoundingClientRect().top) <= 1.5;
      });

      // The tree's target request jumps to the unmounted c.ts group.
      window.__codeStore.getState().setDiffFile("c.ts");
      await ctx.waitFor("the requested file scrolls into view with its rows", () =>
        ctx.elements(".code-diff-line").some((node) => node.textContent?.includes("c_line_0")),
      );
      await ctx.waitFor("the requested file's header pins to the scrollport top", () => {
        const head = ctx.element('.code-change[data-diff-path="c.ts"] .code-change-head');
        if (!head) return false;
        const headTop = head.getBoundingClientRect().top;
        const scrollTop = body.getBoundingClientRect().top;
        return Math.abs(headTop - scrollTop) <= 1.5;
      });
      ctx.check(
        "jumping far away unmounts the start of the intermediate group",
        !ctx.elements(".code-diff-line").some((node) => node.textContent?.includes("b_line_0 = 0")),
      );
      ctx.check(
        "only the overscan group near the jump target stays mounted",
        ctx.elements(".code-change").length <= 2,
        `${ctx.elements(".code-change").length} groups mounted`,
      );
    },
  };
}
