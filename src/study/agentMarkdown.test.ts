import { describe, expect, it } from "vitest";
import { renderAgentMarkdown, renderInline, renderMath, splitAgentMarkdown } from "./agentMarkdown";

describe("renderInline", () => {
  it("HTML is always escaped, with no pass-through outside the rules", () => {
    expect(renderInline("<script>alert(1)</script>")).not.toContain("<script");
    expect(renderInline('<img src=x onerror="a">')).not.toContain("<img");
  });

  it("the streaming memo returns the same HTML and a caller's resolver never poisons it", () => {
    // A streamed reply re-renders its completed lines on every delta; the memo
    // must be transparent (same text in, same HTML out) and must not reuse a
    // resolver's output for the default rendering.
    const src = "**粗** 与 $x^2$ 和 ![图](ref/a.png)";
    const first = renderInline(src);
    expect(first).toContain("katex");
    expect(renderInline(src)).toBe(first);
    expect(
      renderInline(src, { image: (ref, alt) => `<img data-src="${ref}" data-alt="${alt}">` }),
    ).toContain("data-src");
    expect(renderInline(src)).toBe(first);
  });

  it("block math keeps the display and inline renderings apart", () => {
    expect(renderMath("a+b", true)).toContain("katex-display");
    expect(renderMath("a+b", false)).not.toContain("katex-display");
    expect(renderMath("a+b", false)).toBe(renderMath("a+b", false));
  });

  it("inline code is kept verbatim and does not take part in the other rules", () => {
    expect(renderInline("写 `**a**` 看字面量")).toContain("<code>**a**</code>");
  });

  it("bold, italic, strikethrough and links", () => {
    expect(renderInline("**重点**")).toContain("<strong>重点</strong>");
    expect(renderInline("a *斜* b")).toContain("<em>斜</em>");
    expect(renderInline("~~删~~")).toContain("<del>删</del>");
    expect(renderInline("[文档](https://x.y)")).toContain(
      '<a href="https://x.y" target="_blank" rel="noopener">文档</a>',
    );
  });

  it("a bare HTML path in prose becomes a link the code pane can open", () => {
    // The shape agents print ("文件仍是 reports/….html"): the path is the
    // page's address, so the click handler — not the browser — resolves it.
    const html = renderInline("报告在 reports/ando-size.html。");
    expect(html).toContain('data-bnote-file="reports/ando-size.html"');
    expect(html).toContain('href="#"');
    expect(html).toContain(">reports/ando-size.html</a>");
    // Ordinary prose and non-HTML paths are untouched.
    expect(renderInline("见 reports/a.md")).not.toContain("<a");
    expect(renderInline("版本 1.2.3")).not.toContain("<a");
  });

  it("inline math goes through katex, and the \\(…\\) delimiters are supported too", () => {
    // Stable features of the katex output: a fraction -> .mfrac, a superscript -> .msupsub
    expect(renderInline("$\\frac{a}{b}$")).toContain("mfrac");
    expect(renderInline("\\(x^2\\)")).toContain("msupsub");
  });

  it("a < inside math is restored within katex and emitted escaped (without breaking the HTML structure)", () => {
    const html = renderInline("$a<b$");
    expect(html).toContain("katex");
    expect(html).toContain("&lt;"); // katex has processed the original <
  });

  it("only a paired $ is a formula, a lone dollar sign stays literal", () => {
    expect(renderInline("价格 $5 和 $6")).not.toContain("katex");
    expect(renderInline("价格 $5 和 $6")).toContain("$5 和 $6");
  });
});

describe("renderAgentMarkdown", () => {
  it("heading levels", () => {
    expect(renderAgentMarkdown("## 小节")).toContain("<h2>小节</h2>");
    expect(renderAgentMarkdown("### 深")).toContain("<h3>深</h3>");
  });

  it("a single newline inside a paragraph renders as <br> (line breaks in chat are intentional)", () => {
    expect(renderAgentMarkdown("第一行\n第二行")).toBe("<p>第一行<br>第二行</p>");
  });

  it("unordered and ordered lists with two levels of nesting", () => {
    const ul = renderAgentMarkdown("- a\n- b\n  - b1\n- c");
    expect(ul).toContain("<ul>");
    expect(ul).toContain("<li>a</li>");
    expect(ul).toContain("<li>b<ul><li>b1</li></ul></li>");
    const ol = renderAgentMarkdown("1. 先\n2. 后");
    expect(ol).toContain("<ol>");
    expect(ol).toContain("<li>后</li>");
  });

  it("list items support the inline rules", () => {
    expect(renderAgentMarkdown("- **重点**项")).toContain("<li><strong>重点</strong>项</li>");
  });

  it("an ordered list separated by blank lines is one list with continuous numbering (regression: it used to split into separate <ol> blocks each starting at 1, showing 1. 1. 1. 1. on screen)", () => {
    // The typical output of a model: every item is written as "1.", with a blank line between the items.
    const html = renderAgentMarkdown("1. 甲\n\n1. 乙\n\n1. 丙\n\n1. 丁");
    expect(html.match(/<ol/g)).toHaveLength(1);
    expect(html).toBe('<ol class="is-loose"><li>甲</li><li>乙</li><li>丙</li><li>丁</li></ol>');
    // The same holds for explicit numbering: the consecutive numbers are incremented by the browser, the 2./3. in the source do not open another list
    expect(renderAgentMarkdown("1. 甲\n\n2. 乙\n\n3. 丙").match(/<ol/g)).toHaveLength(1);
  });

  it("an unordered list separated by blank lines belongs to one <ul>", () => {
    expect(renderAgentMarkdown("- 甲\n\n- 乙")).toBe(
      '<ul class="is-loose"><li>甲</li><li>乙</li></ul>',
    );
  });

  it("a tight list carries no is-loose (no blank lines between the items means no extra spacing)", () => {
    expect(renderAgentMarkdown("- 甲\n- 乙")).toBe("<ul><li>甲</li><li>乙</li></ul>");
  });

  it("the start number comes from the first item (a list really starting at 3. also starts at 3 on screen)", () => {
    expect(renderAgentMarkdown("3. 丙\n4. 丁")).toBe('<ol start="3"><li>丙</li><li>丁</li></ol>');
    // A list starting at 1. carries no start (it would repeat the browser's default numbering)
    expect(renderAgentMarkdown("1. 甲")).toBe("<ol><li>甲</li></ol>");
  });

  it("a different marker type after a blank line starts another list", () => {
    expect(renderAgentMarkdown("1. 有序\n\n- 无序")).toBe(
      "<ol><li>有序</li></ol><ul><li>无序</li></ul>",
    );
  });

  it("the continuation paragraph of a loose list item (indented) still belongs to that item", () => {
    expect(renderAgentMarkdown("1. 第一段\n\n   第二段")).toBe(
      '<ol class="is-loose"><li>第一段<br>第二段</li></ol>',
    );
  });

  it("a plain paragraph after a list is not swallowed into the last item", () => {
    expect(renderAgentMarkdown("- 甲\n\n这是一段正文。")).toBe(
      "<ul><li>甲</li></ul><p>这是一段正文。</p>",
    );
  });

  it("a fenced code block is escaped as a whole and carries the language class name", () => {
    const html = renderAgentMarkdown('```ts\nconst a = "<b>";\n```');
    expect(html).toContain('<pre class="agent-code language-ts"><code>');
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
  });

  it("an unclosed fenced code block runs to the end of the document", () => {
    const html = renderAgentMarkdown("```\nabc");
    expect(html).toContain("abc");
  });

  it("block math with $$…$$ and \\[…\\], which may span lines", () => {
    const block = renderAgentMarkdown("$$\n\\int_0^1 x\\,dx\n$$");
    expect(block).toContain("katex-display");
    expect(block).toContain("∫");
    expect(block).not.toContain("<p>");
    const bracket = renderAgentMarkdown("\\[\nE = mc^2\n\\]");
    expect(bracket).toContain("katex-display");
    expect(bracket).toContain("msupsub");
  });

  it("block math inside a list item goes through KaTeX (regression: the model indents the $$ block under a list item, and it used to leak out verbatim)", () => {
    // The shape reported by the user: a multi-line $$…$$ block in the continuation line of an ordered list item
    const html = renderAgentMarkdown(
      "1. 全局 Softmax 分母\n   $$\n   s_p=\\sum_{j\\in C_p}e^{x_j-x_{\\max}}\n   $$\n   再 all-reduce。",
    );
    expect(html).toContain("<ol>");
    expect(html).toContain("katex-display");
    expect(html).toContain("∑");
    expect(html).not.toContain("$$");
    // The \[…\] block is supported the same way
    const bracket = renderAgentMarkdown("- 要点\n  \\[\n  E = mc^2\n  \\]");
    expect(bracket).toContain("katex-display");
    // The text lines around the math block are still rendered inline and separated by <br>
    const mixed = renderAgentMarkdown("- 文本行\n  $$\n  x^2\n  $$\n  **尾行**");
    expect(mixed).toContain("<strong>尾行</strong>");
    expect(mixed.indexOf("katex-display")).toBeGreaterThan(-1);
  });

  it("a blockquote recursively renders the markdown inside it", () => {
    const html = renderAgentMarkdown("> 引用 **重点**");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<strong>重点</strong>");
  });

  it("a horizontal rule", () => {
    expect(renderAgentMarkdown("---")).toContain("<hr>");
  });

  it("tables: header + rows, with cells using the inline rules", () => {
    const html = renderAgentMarkdown("| 概念 | 区别 |\n| --- | --- |\n| **A** | 快 |\n| B | 慢 |");
    expect(html).toContain("<table><thead>");
    expect(html).toContain("<th>概念</th>");
    expect(html).toContain("<td><strong>A</strong></td>");
    expect(html).toContain("<td>慢</td>");
  });

  it("a table cell's escaped pipe is content, not a column separator (regression: `$D_{\\mathrm{KL}}(P\\|Q)$` in a header was cut in half, showed raw `$…` and grew an extra column)", () => {
    const html = renderAgentMarkdown(
      "| | $D_{\\mathrm{KL}}(P\\|Q)$ forward | $D_{\\mathrm{KL}}(P\\|Q)$ reverse |\n" +
        "| --- | --- | --- |\n" +
        "| 罚什么 | $P > 0, Q \\approx 0$ 重罚 | $Q > 0, P \\approx 0$ 重罚 |",
    );
    expect(html.match(/<th>/g)).toHaveLength(3);
    expect(html.match(/<td>/g)).toHaveLength(3);
    // KaTeX turns the LaTeX `\|` into the double bar of the KL notation.
    expect(html).toContain("∥");
    expect(html).not.toContain("$D_");
    expect(html).toContain(" forward");
  });

  it("outside math an escaped pipe renders as a literal pipe and still joins no columns", () => {
    const html = renderAgentMarkdown("| a \\| b | c |\n| --- | --- |\n| 1 | 2 |");
    expect(html.match(/<th>/g)).toHaveLength(2);
    expect(html).toContain("<th>a | b</th>");
    expect(renderInline("a \\| b")).toBe("a | b");
  });

  it("a row whose last cell ends with an escaped pipe keeps that pipe as content", () => {
    const html = renderAgentMarkdown("| a | b \\| c |\n| --- | --- |\n| 1 | 2 |");
    expect(html.match(/<th>/g)).toHaveLength(2);
    expect(html).toContain("<th>b | c</th>");
  });

  it("a pipe inside inline math is content, not a column separator (regression: `$|o_i|$` written unescaped in a header split into three cells, left stray `$` glyphs and shifted every body row out of line)", () => {
    // The shape from the reported reply: five columns, the third one written as `$|o_i|$`.
    const html = renderAgentMarkdown(
      "| $i$ | 答案 $o_i$（模型生成） | $|o_i|$ | 打分 $r_i$ | 打分理由 |\n" +
        "|---|---|---|---|---|\n" +
        "| 1 | `5+3=8。答案是 8` | 8 | **1.0** | 结果对、格式对 |\n" +
        "| 2 | `一共有 9 个` | 5 | **0.0** | 结果错 |",
    );
    expect(html.match(/<th>/g)).toHaveLength(5);
    expect(html.match(/<td>/g)).toHaveLength(10);
    expect(html).toContain('<th><span class="katex">');
    expect(html).not.toContain(">$<");
    expect(html).not.toContain("$|");
    expect(renderInline("$|o_i|$")).not.toContain("$");
  });

  it("a pipe inside an inline code span is content too, so the cell keeps the code the renderer shows verbatim", () => {
    const html = renderAgentMarkdown("| `a|b` | c |\n| --- | --- |\n| 1 | 2 |");
    expect(html.match(/<th>/g)).toHaveLength(2);
    expect(html).toContain("<th><code>a|b</code></th>");
  });

  it("a mixed document is emitted block by block in order", () => {
    const html = renderAgentMarkdown("## 结论\n\n先说答案:是的。\n\n- 要点一\n- 要点二");
    expect(html.indexOf("<h2>")).toBe(0);
    expect(html).toContain("<p>先说答案:是的。</p>");
    expect(html).toContain("<ul>");
  });
});

describe("splitAgentMarkdown", () => {
  it("a closed top-level html fence becomes a verbatim preview block", () => {
    const code = "<p>hi</p><script>1+1</script>";
    const blocks = splitAgentMarkdown(`前文\n\n\`\`\`html\n${code}\n\`\`\`\n\n后文`);
    expect(blocks).toEqual([
      { kind: "markdown", html: expect.stringContaining("前文") },
      { kind: "html", code },
      { kind: "markdown", html: expect.stringContaining("后文") },
    ]);
  });

  it("renderAgentMarkdown keeps emitting html fences as code blocks", () => {
    const html = renderAgentMarkdown("```html\n<p>hi</p>\n```");
    expect(html).toContain("agent-code");
    expect(html).toContain("&lt;p&gt;");
    expect(html).not.toContain("<p>hi</p>");
  });

  it("htm is the same language; case does not matter", () => {
    for (const lang of ["HTML", "htm", "Html"]) {
      const blocks = splitAgentMarkdown("```" + lang + "\n<p>x</p>\n```");
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toEqual({ kind: "html", code: "<p>x</p>" });
    }
  });

  it("an unclosed html fence (streaming tail) stays a code block", () => {
    const blocks = splitAgentMarkdown("```html\n<p>x</p>");
    expect(blocks).toEqual([{ kind: "code", lang: "html", code: "<p>x</p>" }]);
  });

  it("an html fence nested in a list stays a plain code block", () => {
    const src = "- 要点\n  ```html\n  <p>x</p>\n  ```";
    const blocks = splitAgentMarkdown(src);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("markdown");
    expect(blocks[0].kind === "markdown" && blocks[0].html).toContain("<li>");
  });

  it("a closed top-level mermaid fence becomes a verbatim diagram block", () => {
    const code = "flowchart TB\n  A[启动] --> B[执行]";
    const blocks = splitAgentMarkdown(`前文\n\n\`\`\`mermaid\n${code}\n\`\`\`\n\n后文`);
    expect(blocks).toEqual([
      { kind: "markdown", html: expect.stringContaining("前文") },
      { kind: "mermaid", code },
      { kind: "markdown", html: expect.stringContaining("后文") },
    ]);
  });

  it("the mermaid language tag is case-insensitive", () => {
    for (const lang of ["Mermaid", "MERMAID"]) {
      expect(splitAgentMarkdown("```" + lang + "\nA-->B\n```")).toEqual([
        { kind: "mermaid", code: "A-->B" },
      ]);
    }
  });

  it("an unclosed mermaid fence (streaming tail) stays a code block", () => {
    const blocks = splitAgentMarkdown("```mermaid\nflowchart TB\n  A-->B");
    expect(blocks).toEqual([{ kind: "code", lang: "mermaid", code: "flowchart TB\n  A-->B" }]);
  });

  it("a mermaid fence nested in a list stays plain text inside the item", () => {
    const blocks = splitAgentMarkdown("- 要点\n  ```mermaid\n  A-->B\n  ```");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("markdown");
    expect(blocks[0].kind === "markdown" && blocks[0].html).toContain("<li>");
  });

  it("renderAgentMarkdown keeps emitting mermaid fences as code blocks", () => {
    const html = renderAgentMarkdown("```mermaid\nA-->B\n```");
    expect(html).toContain('<pre class="agent-code language-mermaid"><code>');
    expect(html).toContain("A--&gt;B");
  });

  it("empty input yields no blocks", () => {
    expect(splitAgentMarkdown("")).toEqual([]);
  });
});

describe("splitAgentMarkdown: fenced code", () => {
  it("a plain closed fence becomes its own code block for the highlighter", () => {
    const blocks = splitAgentMarkdown('前文\n\n```ts\nconst a = "<b>";\n```\n\n后文');
    expect(blocks).toEqual([
      { kind: "markdown", html: expect.stringContaining("前文") },
      { kind: "code", lang: "ts", code: 'const a = "<b>";' },
      { kind: "markdown", html: expect.stringContaining("后文") },
    ]);
  });

  it("a fence without a language is still a code block", () => {
    expect(splitAgentMarkdown("```\nabc\n```")).toEqual([{ kind: "code", lang: "", code: "abc" }]);
  });

  it("the info string is the whole rest of the line; its first word is the language", () => {
    // The reported shape: a `ignore-check` marker after the language used to
    // reject the opening line, leak the body into a paragraph and turn the
    // closing fence into an empty block.
    const src = '```ts ignore-check\nctx.on("x", (p) => p);\n```';
    expect(splitAgentMarkdown(src)).toEqual([
      { kind: "code", lang: "ts", code: 'ctx.on("x", (p) => p);' },
    ]);
    const html = renderAgentMarkdown(src);
    expect(html).toBe(
      '<pre class="agent-code language-ts"><code>ctx.on(&quot;x&quot;, (p) =&gt; p);</code></pre>',
    );
    expect(html).not.toContain("ignore-check");
  });

  it("a preview fence's extra words do not stop the preview", () => {
    expect(splitAgentMarkdown("```html ignore-check\n<p>x</p>\n```")).toEqual([
      { kind: "html", code: "<p>x</p>" },
    ]);
  });

  it("the language token is the first run of class-name characters", () => {
    expect(splitAgentMarkdown("```c++\nint a;\n```")).toEqual([
      { kind: "code", lang: "c++", code: "int a;" },
    ]);
    expect(splitAgentMarkdown("```ts,foo\nx\n```")).toEqual([
      { kind: "code", lang: "ts", code: "x" },
    ]);
  });

  it("a longer fence may contain a shorter one", () => {
    expect(splitAgentMarkdown("````md\n```\ninner\n```\n````")).toEqual([
      { kind: "code", lang: "md", code: "```\ninner\n```" },
    ]);
  });

  it("tilde fences close only with tildes of at least the same length", () => {
    expect(splitAgentMarkdown("~~~ts\nconst a = 1;\n~~~")).toEqual([
      { kind: "code", lang: "ts", code: "const a = 1;" },
    ]);
    expect(splitAgentMarkdown("~~~\na\n```\nb\n~~~")).toEqual([
      { kind: "code", lang: "", code: "a\n```\nb" },
    ]);
  });

  it("a backtick fence whose info string holds a backtick is inline code, not a fence", () => {
    // CommonMark's rule, and the line must still advance as a paragraph.
    const html = renderAgentMarkdown("```a`b\nx");
    expect(html).toContain("<p>");
    expect(html).toContain("x</p>");
  });

  it("html fences stay source with htmlPreview: false while mermaid still diagrams", () => {
    const src = "```html\n<p>x</p>\n```\n\n```mermaid\nA-->B\n```";
    expect(splitAgentMarkdown(src, { htmlPreview: false })).toEqual([
      { kind: "code", lang: "html", code: "<p>x</p>" },
      { kind: "mermaid", code: "A-->B" },
    ]);
  });

  it("mermaid fences stay source with mermaid: false while html still previews", () => {
    const src = "```html\n<p>x</p>\n```\n\n```mermaid\nA-->B\n```";
    expect(splitAgentMarkdown(src, { mermaid: false })).toEqual([
      { kind: "html", code: "<p>x</p>" },
      { kind: "code", lang: "mermaid", code: "A-->B" },
    ]);
  });

  it("both flags off keeps every fence a code block", () => {
    const src = "```html\n<p>x</p>\n```\n\n```mermaid\nA-->B\n```";
    expect(splitAgentMarkdown(src, { htmlPreview: false, mermaid: false })).toEqual([
      { kind: "code", lang: "html", code: "<p>x</p>" },
      { kind: "code", lang: "mermaid", code: "A-->B" },
    ]);
  });

  it("renderAgentMarkdown still renders every code block as escaped <pre>", () => {
    const html = renderAgentMarkdown('```ts\nconst a = "<b>";\n```');
    expect(html).toContain('<pre class="agent-code language-ts"><code>');
    expect(html).toContain("&lt;b&gt;");
  });
});

describe("renderInline: images", () => {
  it("without a resolver a relative reference stays literal, a remote one renders", () => {
    expect(renderInline("![图](a.png)")).toBe("![图](a.png)");
    expect(renderAgentMarkdown("![x](https://a/b.png)")).toContain(
      '<img src="https://a/b.png" alt="x">',
    );
  });

  it("with a resolver the img element is kept verbatim", () => {
    const html = renderAgentMarkdown("前文 ![图](../img/a.png)", {
      image: (ref, alt) => `<img src="asset://${ref}" alt="${alt}">`,
    });
    expect(html).toContain('<img src="asset://../img/a.png" alt="图">');
    expect(html).not.toContain("!&#x5B;");
    expect(html).not.toContain("![");
  });

  it("a resolver that declines leaves the markdown text alone", () => {
    const html = renderAgentMarkdown("![图](a.png)", { image: () => null });
    expect(html).toContain("![图](a.png)");
  });

  it("a link that follows an image keeps both", () => {
    const html = renderAgentMarkdown("![i](a.png) 与 [链接](https://x.y)", {
      image: () => '<img src="u">',
    });
    expect(html).toContain('<img src="u">');
    expect(html).toContain('<a href="https://x.y" target="_blank" rel="noopener">链接</a>');
  });
});

describe("renderAgentMarkdown: list indentation that skips a level", () => {
  /**
   * The tree builder keeps `stack[i]` = the last node of level i and trims the
   * stack to the new item's depth. A list whose FIRST item is already indented
   * (a hanging-indent list under "实现:") leaves levels 0..d-1 as holes, and the
   * next item read `stack[length - 1]` → undefined.children → TypeError during
   * render. With no error boundary above the agent panel, React unmounts the
   * whole app and the window goes blank.
   */
  it("an indented list (all items at level 1) renders instead of throwing", () => {
    const html = renderAgentMarkdown("实现:\n  - 改 A\n  - 改 B");
    expect(html).toContain("<li>改 A</li>");
    expect(html).toContain("<li>改 B</li>");
  });

  it("a 4-space nested list under a 2-space list keeps both children", () => {
    const html = renderAgentMarkdown("- 修改 A\n    - 细节 1\n    - 细节 2");
    expect(html).toContain("<li>修改 A");
    expect(html).toContain("细节 1");
    expect(html).toContain("细节 2");
  });

  it("a quote whose list is indented renders instead of throwing", () => {
    const html = renderAgentMarkdown(">   - A\n>   - B");
    expect(html).toContain("A");
    expect(html).toContain("B");
  });
});
