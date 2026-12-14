/**
 * The markdown renderer of the agent panel.
 *
 * A pure function that escapes everything first and then lets the rules
 * through one by one: the model output goes straight into innerHTML, so every
 * character that no rule recognizes has to stay literal. Supported: headings
 * / ordered and unordered lists (nested) / quotes / horizontal rules /
 * tables / fenced code blocks / inline code / bold, italic and strikethrough /
 * links, plus KaTeX math ($…$, $$…$$, \(…\), \[…\]).
 *
 * No markdown dependency is pulled in — the answers are usually short
 * structured text, and the behavior of this implementation is locked down
 * entirely by agentMarkdown.test.ts.
 */
import katex from "katex";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

export function renderMath(tex: string, display: boolean): string {
  const key = `${display ? "d" : "i"}\u0000${tex}`;
  const cached = mathCache.get(key);
  if (cached !== undefined) {
    // MRU: the formulas a stream re-renders are the ones near the tail, and
    // the eviction must take the oldest, not the one in front of the reader.
    mathCache.delete(key);
    mathCache.set(key, cached);
    return cached;
  }
  let html: string;
  try {
    html = katex.renderToString(unescapeHtml(tex), {
      displayMode: display,
      throwOnError: false,
      output: "html",
    });
  } catch {
    html = `<code>${escapeHtml(tex)}</code>`;
  }
  if (mathCache.size >= MATH_CACHE_MAX) {
    const oldest = mathCache.keys().next().value;
    if (oldest !== undefined) mathCache.delete(oldest);
  }
  mathCache.set(key, html);
  return html;
}

/**
 * KaTeX is pure per (tex, display) but far too expensive to rerun for the
 * same formula. A streaming reply re-renders its markdown on every delta, and
 * without this memo every formula in the answer went back through KaTeX each
 * time — the block that makes a long reply stutter.
 */
const MATH_CACHE_MAX = 512;
const mathCache = new Map<string, string>();

/**
 * Renderer options.
 *
 * `image` resolves one `![alt](ref)` reference to an `<img>` element — the
 * caller owns URL resolution and attribute escaping, because only it knows
 * which base directory (the vault, the code project) the document lives in.
 * Without it the reference stays literal.
 *
 * `htmlPreview` and `mermaid` (both default true) are the agent panel's
 * behavior: a closed `html` fence renders as a live preview and a `mermaid`
 * fence as a diagram. They are separate switches because the callers differ:
 * the code-mode file preview renders diagrams like the agent panel, but keeps
 * an `html` fence as source — a README is not a place to execute markup.
 * Turning both off leaves every fence a highlighted code block.
 */
export interface MarkdownOptions {
  image?: (ref: string, alt: string) => string | null;
  htmlPreview?: boolean;
  mermaid?: boolean;
}

// ---------------------------------------------------------------------------
// Inline rules
// ---------------------------------------------------------------------------

/**
 * The inline content islands of a single line: a code span and the two math
 * forms. These are the patterns `renderInline` renders and the row splitter
 * must therefore treat as content — one definition, so the two cannot
 * disagree about a character that belongs inside KaTeX or a `<code>`.
 */
const INLINE_CODE_RE = /`([^`\n]+)`/g;
/** Both delimiters hug a non-space, so a lone dollar sign as in "price $5 and $6" is not a formula. */
const INLINE_MATH_RE = /\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g;
const INLINE_PAREN_MATH_RE = /\\\(([^]+?)\\\)/g;

/** Sticky twins of the island patterns: they answer "does an island start exactly here". */
const INLINE_ISLANDS_AT = [INLINE_CODE_RE, INLINE_MATH_RE, INLINE_PAREN_MATH_RE].map(
  (re) => new RegExp(re.source, "y"),
);

/**
 * The end of the inline island starting at `at`, or `at` when none starts
 * there. A pipe inside an island is content, not a column separator: models
 * write `$|o_i|$` in a table header without escaping the bar (GFM's `\|`
 * escape cannot be used there, because LaTeX reads it as the `‖` command).
 */
function inlineIslandEnd(src: string, at: number): number {
  for (const re of INLINE_ISLANDS_AT) {
    re.lastIndex = at;
    if (re.test(src)) return re.lastIndex;
  }
  return at;
}

/** Inline rendering: escape first, then let code / math / bold-italic-strike / links through in turn. */
function renderInlineUncached(src: string, options: MarkdownOptions = {}): string {
  const stash: string[] = [];
  const keep = (html: string) => `\x00${stash.push(html) - 1}\x00`;

  let out = escapeHtml(src);
  // Inline code is handled first: the code content is kept verbatim and takes no part in the later rules.
  out = out.replace(INLINE_CODE_RE, (_, code: string) => keep(`<code>${code}</code>`));
  // Inline math: protected by a placeholder, katex needs the raw text without HTML escaping.
  out = out.replace(INLINE_MATH_RE, (_, tex: string) => keep(renderMath(tex, false)));
  out = out.replace(INLINE_PAREN_MATH_RE, (_, tex: string) => keep(renderMath(tex, false)));
  // A table cell escapes a pipe as `\|` (GFM). The row splitter kept that
  // escape in the cell so the math rules above still hand KaTeX the LaTeX
  // command `\|` (‖); everywhere else the backslash is just the escape, and
  // the pipe is literal — stashed so the emphasis rules cannot read it.
  out = out.replace(/\\\|/g, () => keep("|"));
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  // Images run before links: `![alt](src)` would otherwise match the link
  // rule and lose its leading `!`. Without a resolver (agent replies) a
  // remote image still renders (`ref` and `alt` are already escaped);
  // a relative one stays literal, because only the caller knows the base
  // directory and a broken <img> is worse than the text.
  out = out.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (whole, alt: string, ref: string) => {
    const remote = /^(https?:|data:)/i.test(ref) ? `<img src="${ref}" alt="${alt}">` : null;
    const html = options.image?.(unescapeHtml(ref), unescapeHtml(alt)) ?? remote;
    return html ? keep(html) : whole;
  });
  out = out.replace(
    /\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>',
  );
  // A bare path to an HTML document (`reports/x.html`), the shape agents use
  // to name the page they just wrote. The path stays relative: only the code
  // pane knows the project root, so the click handler resolves it. href="#"
  // keeps a missed handler from navigating the app out of itself.
  out = out.replace(
    /(^|[\s])((?:\.{1,2}\/)?[\w@.\-/]+\.[hH][tT][mM][lL])(?=$|[\s)）,，。;；:：.,!?])/g,
    (_whole, lead: string, path: string) =>
      `${lead}<a href="#" data-bnote-file="${path}" title="${path}">${path}</a>`,
  );
  out = out.replace(/\x00(\d+)\x00/g, (_, i: string) => stash[Number(i)]);
  return out;
}

/**
 * The inline result is pure per source text when the caller brings no `image`
 * resolver of its own, and a streamed reply re-renders every completed line on
 * each delta. The memo (bounded, MRU) keeps those lines from walking the rule
 * chain again — only the line that is still growing misses. A caller with its
 * own resolver (the code-mode file preview) maps refs to its own base
 * directory, so its output is never cached.
 */
const INLINE_CACHE_MAX = 512;
const inlineCache = new Map<string, string>();

export function renderInline(src: string, options: MarkdownOptions = {}): string {
  if (options.image !== undefined) return renderInlineUncached(src, options);
  const cached = inlineCache.get(src);
  if (cached !== undefined) {
    inlineCache.delete(src);
    inlineCache.set(src, cached);
    return cached;
  }
  const html = renderInlineUncached(src, options);
  if (inlineCache.size >= INLINE_CACHE_MAX) {
    const oldest = inlineCache.keys().next().value;
    if (oldest !== undefined) inlineCache.delete(oldest);
  }
  inlineCache.set(src, html);
  return html;
}

// ---------------------------------------------------------------------------
// Block rules
// ---------------------------------------------------------------------------

/** A fence line's marker: three or more backticks or tildes, at most three spaces of indent. */
const FENCE_START_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
/** The language token of an info string. Everything after the first word is ignored. */
const FENCE_LANG_RE = /^[A-Za-z0-9_+#.-]+/;

interface Fence {
  /** The marker character: a backtick or a tilde. */
  char: string;
  /** How many of them the opening fence wrote; the closing one may not be shorter. */
  length: number;
  /** The first word of the info string, already restricted to class-safe characters. */
  lang: string;
}

/**
 * The fence a line opens, or null.
 *
 * The whole rest of the line is the info string (CommonMark's rule) and its
 * first word is the language, so ` ```ts ignore-check ` is a ts block: a
 * stricter single-token regex used to reject the line outright, after which
 * its body leaked into a paragraph and the closing fence opened an empty
 * block. A backtick fence cannot carry a backtick in its info string — that
 * line is inline code, not a fence.
 */
function parseFence(line: string): Fence | null {
  const match = FENCE_START_RE.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = match[2].trim();
  if (marker[0] === "`" && info.includes("`")) return null;
  return {
    char: marker[0],
    length: marker.length,
    lang: FENCE_LANG_RE.exec(info)?.[0] ?? "",
  };
}

/** A closing fence: the opening character, at least as long, and nothing but whitespace after it. */
function closesFence(line: string, open: Fence): boolean {
  const match = FENCE_START_RE.exec(line);
  return (
    match !== null &&
    match[1][0] === open.char &&
    match[1].length >= open.length &&
    !match[2].trim()
  );
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_RE = /^\s{0,3}>/;
const ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** The nesting level of a list: one level per 2 spaces (or 1 tab). */
const LIST_INDENT = 2;
const MAX_LIST_DEPTH = 6;

function isTableSeparator(line: string): boolean {
  return (
    /^\s*\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*:?-+:?[ \t]*\|?\s*$/.test(line) && line.includes("-")
  );
}

/** Whether the character at `at` is escaped by an odd run of backslashes. */
function isEscapedAt(src: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && src[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * Split a table row on its column separators.
 *
 * A pipe is a separator only where the inline renderer would show it as
 * literal text. Two escapes from that: GFM's `\|` (which the cell keeps, so
 * `renderInline` can restore it — inside math KaTeX reads the LaTeX `‖`
 * command instead), and the inline islands themselves. Models routinely
 * write `$|o_i|$` in a table header without escaping the bars; splitting
 * there cut the formula into stray `$` cells and gave the header more cells
 * than the body, so the browser shifted every row's columns out of line.
 */
function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  // The trailing delimiter is a separator only when its pipe is unescaped.
  if (row.endsWith("|") && !isEscapedAt(row, row.length - 1)) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let i = 0;
  while (i < row.length) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cell += "\\|";
      i += 2;
      continue;
    }
    const islandEnd = inlineIslandEnd(row, i);
    if (islandEnd > i) {
      cell += row.slice(i, islandEnd);
      i = islandEnd;
      continue;
    }
    if (row[i] === "|") {
      cells.push(cell.trim());
      cell = "";
      i += 1;
      continue;
    }
    cell += row[i];
    i += 1;
  }
  cells.push(cell.trim());
  return cells;
}

function renderTable(header: string[], rows: string[][], options: MarkdownOptions): string {
  const th = header.map((c) => `<th>${renderInline(c, options)}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c, options)}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

interface ListItem {
  indent: number;
  ordered: boolean;
  /** The number in the marker (ordered list); `<ol start>` takes the one of the first item. */
  number: number;
  text: string[];
  children: ListItem[];
}

/**
 * Whether the list continues after a blank line: the next non-empty line is
 * a marker of the **same kind** (switching between ordered and unordered
 * means another list), or an indented continuation of the previous item.
 */
function listContinues(lines: string[], from: number, ordered: boolean): boolean {
  let i = from;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return false;
  const m = ITEM_RE.exec(lines[i]);
  if (m) return /\d/.test(m[2]) === ordered;
  return /^\s{2,}\S/.test(lines[i]);
}

/** Collect the list items starting at `start` (including the indented continuation lines), build the tree by the indentation and render it as HTML. */
function renderList(lines: string[], start: number, options: MarkdownOptions): [string, number] {
  const items: ListItem[] = [];
  /** A blank line between the items = a loose list: the items keep paragraph-level spacing between them. */
  let loose = false;
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // A loose list: a blank line between the items is still the same list (a loose list in CommonMark).
      // Without this rule the model's common "1. …/blank line/1. …" becomes a run of <ol> that each start at 1,
      // and the screen shows 1. 1. 1. 1.
      if (items.length === 0 || !listContinues(lines, i + 1, items[0].ordered)) break;
      loose = true;
      i += 1;
      continue;
    }
    const m = ITEM_RE.exec(line);
    if (m) {
      const ordered = /\d/.test(m[2]);
      // The marker switched between ordered and unordered: that is another list, the outer level starts over.
      if (items.length > 0 && ordered !== items[0].ordered) break;
      items.push({
        indent: Math.floor(m[1].replace(/\t/g, "  ").length / LIST_INDENT),
        ordered,
        number: ordered ? parseInt(m[2], 10) : 0,
        text: [m[3]],
        children: [],
      });
      i += 1;
      continue;
    }
    // An indented continuation line belongs to the previous list item (a non-list line after a blank line ends the list).
    if (items.length && /^\s{2,}\S/.test(line)) {
      items[items.length - 1].text.push(line.trim());
      i += 1;
      continue;
    }
    break;
  }
  // The tree is hung by the indentation depth: stack[i] = the last node of the
  // i-th level, and every level below `stack.length` is filled (an item hangs
  // under `stack[depth - 1]`). Two rules keep that invariant:
  // - the first item defines the list's base indentation, so a list that starts
  //   indented (the common hanging-indent list under "实现:") keeps its items at
  //   level 0 instead of hanging off level 0, which does not exist;
  // - a jump deeper than the levels built so far clamps to the deepest existing
  //   level (this mini implementation does not chase perfect nesting).
  // Without the clamp, `stack[stack.length - 1]` could be a hole and reading
  // `.children` threw during render — which unmounted the whole app, because an
  // agent reply renders inside React with no error boundary above it.
  const root: ListItem[] = [];
  const stack: ListItem[] = [];
  const baseIndent = items[0]?.indent ?? 0;
  for (const item of items) {
    const depth = Math.min(Math.max(item.indent - baseIndent, 0), MAX_LIST_DEPTH, stack.length);
    stack.length = depth;
    if (depth === 0) {
      root.push(item);
    } else {
      stack[depth - 1].children.push(item);
    }
    stack[depth] = item;
  }

  function renderItems(list: ListItem[]): string {
    const ordered = list[0]?.ordered ?? false;
    const tag = ordered ? "ol" : "ul";
    // The start number comes from the marker of the first item (models often write every item as "1.": the auto-increment then gives
    // exactly 1/2/3/4; a list that really starts at "3." still lines up).
    const startAttr = ordered && list[0].number > 1 ? ` start="${list[0].number}"` : "";
    // Every item of a loose list is a separate paragraph in the source; once they are merged into one list, the spacing keeps that
    // boundary (root level only: the looseness of a nested list does not deserve a second bookkeeping).
    const looseAttr = list === root && loose ? ' class="is-loose"' : "";
    const inner = list
      .map((item) => {
        const body = renderTextLines(item.text, options);
        const nested = item.children.length > 0 ? renderItems(item.children) : "";
        return `<li>${body}${nested}</li>`;
      })
      .join("");
    return `<${tag}${startAttr}${looseAttr}>${inner}</${tag}>`;
  }
  return [renderItems(root), i];
}

/**
 * Whether a line starts a block. The fence test is `parseFence` itself, not a
 * second regex: a line this returns true for must be consumed by the block
 * loop, or `renderParagraph` would stop on its first line, emit an empty `<p>`
 * and never advance.
 */
function startsBlock(line: string): boolean {
  return (
    parseFence(line) !== null ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    ITEM_RE.test(line) ||
    /^\s*\$\$/.test(line)
  );
}

/** A paragraph: consecutive non-empty lines are merged (a single newline is intentional in a chat and is rendered as <br>). */
function renderParagraph(
  lines: string[],
  start: number,
  options: MarkdownOptions,
): [string, number] {
  const buf: string[] = [];
  let i = start;
  while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) {
    buf.push(lines[i].trim());
    i += 1;
  }
  return [`<p>${buf.map((line) => renderInline(line, options)).join("<br>")}</p>`, i];
}

/** A math block $$…$$ or \[…\]: collected up to the closing delimiter (or the end of the text). */
function collectMath(
  lines: string[],
  start: number,
  openRe: RegExp,
  closeToken: string,
): [string, number] {
  const body = lines[start].replace(openRe, "");
  const firstClose = body.indexOf(closeToken);
  if (firstClose >= 0) {
    return [renderMath(body.slice(0, firstClose), true), start + 1];
  }
  const buf = [body];
  let i = start + 1;
  while (i < lines.length && !lines[i].includes(closeToken)) {
    buf.push(lines[i]);
    i += 1;
  }
  if (i < lines.length) {
    buf.push(lines[i].slice(0, lines[i].indexOf(closeToken)));
    i += 1;
  }
  return [renderMath(buf.join("\n"), true), i];
}

/**
 * A group of rich text lines (the content of a list item): text lines mixed
 * with block math. Models often indent a $$…$$ block under a list item, and
 * with renderInline alone the whole display formula leaks out verbatim — so
 * the block math delimiters are scanned first, the math part goes into KaTeX
 * and the remaining text lines are rendered inline and joined with <br>.
 */
function renderTextLines(lines: string[], options: MarkdownOptions): string {
  const parts: string[] = [];
  let buf: string[] = [];
  let i = 0;
  const flush = () => {
    if (buf.length) {
      parts.push(buf.map((line) => renderInline(line, options)).join("<br>"));
      buf = [];
    }
  };
  while (i < lines.length) {
    if (/^\s*\$\$/.test(lines[i])) {
      flush();
      const [html, next] = collectMath(lines, i, /^\s*\$\$/, "$$");
      parts.push(html);
      i = next;
      continue;
    }
    if (/^\s*\\\[/.test(lines[i])) {
      flush();
      const [html, next] = collectMath(lines, i, /^\s*\\\[/, "\\]");
      parts.push(html);
      i = next;
      continue;
    }
    buf.push(lines[i]);
    i += 1;
  }
  flush();
  return parts.join("<br>");
}

/** One block of an agent reply: rendered markdown, an html code block the
 *  panel renders as a live preview (the code travels verbatim so the React
 *  component can own the iframe, its toggle and its height messages), a
 *  mermaid fence the panel renders as a diagram (verbatim for the same
 *  reason: the React component owns parsing, theming and the viewer), or one
 *  plain fenced code block — the panel highlights it with the code editor's
 *  own parsers and palette, which need React, not an HTML string. */
export type AgentBlock =
  | { kind: "markdown"; html: string }
  | { kind: "html"; code: string }
  | { kind: "mermaid"; code: string }
  | { kind: "code"; code: string; lang: string };

/** A fenced code block rendered like every other language's block. */
function renderCodeBlock(code: string, lang: string): string {
  const cls = lang ? ` agent-code language-${escapeHtml(lang)}` : " agent-code";
  return `<pre class="${cls.trim()}"><code>${escapeHtml(code)}</code></pre>`;
}

/** The panel previews html fences live; `htm` is the same language. */
function isHtmlLanguage(lang: string): boolean {
  const name = lang.toLowerCase();
  return name === "html" || name === "htm";
}

/** Mermaid fences render as diagrams in the panel (a closed fence only). */
function isMermaidLanguage(lang: string): boolean {
  return lang.toLowerCase() === "mermaid";
}

/**
 * Splits a reply at top level, keeping closed `html` fences whole as preview
 * blocks. Only top-level fences split: a fence nested in a list or quote is
 * consumed by the recursive rendering and stays a plain code block, exactly
 * as before.
 *
 * A top-level fence that is neither a preview nor a diagram becomes a `code`
 * block of its own (closed or still streaming), so the panel can highlight it
 * with the same parser the code editor uses.
 */
export function splitAgentMarkdown(src: string, options: MarkdownOptions = {}): AgentBlock[] {
  if (!src) return [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: AgentBlock[] = [];
  let out: string[] = [];
  const flush = () => {
    if (out.length) {
      blocks.push({ kind: "markdown", html: out.join("") });
      out = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = parseFence(line);
    if (fence) {
      const lang = fence.lang;
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !closesFence(lines[i], fence)) {
        code.push(lines[i]);
        i += 1;
      }
      // No closing fence means the reply is still streaming (or malformed):
      // render code, never a half-preview.
      const closed = i < lines.length;
      if (closed) i += 1; // the closing fence (or the end of the text)
      if (closed && options.htmlPreview !== false && isHtmlLanguage(lang) && code.length > 0) {
        flush();
        blocks.push({ kind: "html", code: code.join("\n") });
        continue;
      }
      if (closed && options.mermaid !== false && isMermaidLanguage(lang) && code.length > 0) {
        flush();
        blocks.push({ kind: "mermaid", code: code.join("\n") });
        continue;
      }
      flush();
      blocks.push({ kind: "code", lang, code: code.join("\n") });
      continue;
    }
    if (/^\s*\$\$/.test(line)) {
      const [html, next] = collectMath(lines, i, /^\s*\$\$/, "$$");
      out.push(html);
      i = next;
      continue;
    }
    if (/^\s*\\\[/.test(line)) {
      const [html, next] = collectMath(lines, i, /^\s*\\\[/, "\\]");
      out.push(html);
      i = next;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2], options)}</h${level}>`);
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        buf.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${renderAgentMarkdown(buf.join("\n"), options)}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push(renderTable(header, rows, options));
      continue;
    }
    if (ITEM_RE.test(line)) {
      const [html, next] = renderList(lines, i, options);
      out.push(html);
      i = next;
      continue;
    }
    const [html, next] = renderParagraph(lines, i, options);
    out.push(html);
    i = next;
  }
  flush();
  return blocks;
}

export function renderAgentMarkdown(src: string, options: MarkdownOptions = {}): string {
  return splitAgentMarkdown(src, options)
    .map((block) => {
      if (block.kind === "markdown") return block.html;
      if (block.kind === "code") return renderCodeBlock(block.code, block.lang);
      return renderCodeBlock(block.code, block.kind);
    })
    .join("");
}
