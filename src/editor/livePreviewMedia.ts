import { Decoration } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { documentPath } from "./docPath";
import { useAppStore } from "@/state/appStore";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ImageWidget } from "./widgets";
import { drawingStem, isDrawingFileName } from "@/lib/excalidrawFile";
import type { DecorationSink, Interval, WikiLinkEntry } from "./livePreview";

/** Image file extensions: they decide whether `![[…]]` is an image embed or a plain wikilink. */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico|tiff?|heic)$/i;

/** The directory part (the last path segment removed); null when there is no directory. */
function dirOf(path: string | null): string | null {
  if (!path) return null;
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : null;
}

/** Decodes escapes such as `%20` (a reference written by hand in a note may be escaped). */
function decodeRef(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Absolute path -> a URL of the Tauri asset protocol; outside Tauri (the
 *  harness) the path is returned unchanged, so the decoration itself can still
 *  be built in the browser (the image just fails to load). */
function assetSrc(absPath: string): string {
  const normalized = absPath.replace(/\/{2,}/g, "/");
  try {
    return convertFileSrc(normalized);
  } catch {
    return normalized;
  }
}

/** Finds a media file in the vault by file name (Obsidian's attachment
 *  references carry only the file name). With several same-named files the
 *  shortest path wins, matching Obsidian's "shortest path" rule. */
function findAssetByName(name: string): string | null {
  let best: string | null = null;
  for (const rel of useAppStore.getState().flatAssets) {
    if (rel !== name && !rel.endsWith(`/${name}`)) continue;
    if (best === null || rel.length < best.length) best = rel;
  }
  return best;
}

/**
 * The candidate URLs of one image reference, in the order they are tried.
 *
 * Several different resolution conventions coexist in the same vault, and
 * **none of them can be decided in advance** (checking whether a file exists
 * is asynchronous IPC while the decorations are built synchronously), so the
 * candidates are handed to the widget as a list: on a load failure it tries
 * the next one.
 *
 * 1. Relative to the directory of the note — the standard markdown form and
 *    also what the PDF converter writes (`assets/<stem>/p1-fig1.svg` next to
 *    `<stem>.md`);
 * 2. Relative to the vault root — Obsidian's convention for `![](…)`;
 * 3. By file name across the whole vault — `![[Pasted image 1.png]]` and
 *    Obsidian's "shortest path" references.
 */
function imageCandidates(raw: string, state: EditorState): string[] {
  const ref = raw.trim();
  if (!ref) return [];
  if (/^(https?:|data:|blob:)/i.test(ref)) return [ref];
  if (/^asset:/i.test(ref)) return [ref];

  const out: string[] = [];
  const add = (abs: string | null) => {
    if (!abs) return;
    const url = assetSrc(abs);
    if (url && !out.includes(url)) out.push(url);
  };
  const { vaultPath } = useAppStore.getState();
  const decoded = decodeRef(ref);
  if (decoded.startsWith("/")) {
    // It may be an absolute path, or Obsidian's vault-root form — try both.
    add(decoded);
    if (vaultPath) add(`${vaultPath}${decoded}`);
    return out;
  }
  const docDir = dirOf(documentPath(state));
  if (docDir) add(`${docDir}/${decoded}`);
  if (vaultPath) add(`${vaultPath}/${decoded}`);
  // The whole-vault lookup applies to bare file names only: a reference that
  // carries a path must not be shadowed by "some file with the same name".
  if (vaultPath && !decoded.includes("/")) {
    const hit = findAssetByName(decoded);
    if (hit) add(`${vaultPath}/${hit}`);
  }
  return out;
}

/** The alt text of `![alt](url)` (between the first and the second LinkMark). */
function imageAlt(node: SyntaxNode, state: EditorState): string {
  const marks: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "LinkMark") marks.push(child);
    if (marks.length === 2) break;
  }
  if (marks.length < 2 || marks[1].from <= marks[0].to) return "";
  return state.sliceDoc(marks[0].to, marks[1].from);
}

export function decorateImage(
  node: SyntaxNode,
  state: EditorState,
  out: DecorationSink,
  claim: (from: number, to: number) => boolean,
) {
  let urlNode: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "URL") urlNode = child;
  }
  if (!urlNode) return;
  const raw = state.sliceDoc(urlNode.from, urlNode.to).replace(/\s+"[^"]*"$/, "");
  const srcs = imageCandidates(raw, state);
  if (srcs.length === 0) return;
  if (!claim(node.from, node.to)) return;
  out.inline.push(
    Decoration.replace({ widget: new ImageWidget(srcs, imageAlt(node, state), raw) }).range(
      node.from,
      node.to,
    ),
  );
}

/**
 * The preview image candidates of a drawing embed: the drawing file is
 * located by name in the asset list, and the preview PNG is the `.png` with
 * the same stem in the same directory (the canvas exports it automatically on
 * every save). When the asset list holds no drawing file, or the PNG has not
 * been exported yet, the candidates fall back to "find a same-named png
 * across the vault" — the widget renders nothing for an empty candidate
 * list, so the source stays visible and nothing is swallowed.
 */
function drawingEmbedCandidates(target: string): { srcs: string[]; path: string | null } {
  const { vaultPath } = useAppStore.getState();
  if (!vaultPath) return { srcs: [], path: null };
  const srcs: string[] = [];
  const add = (abs: string) => {
    const url = assetSrc(abs);
    if (url && !srcs.includes(url)) srcs.push(url);
  };
  const rel = findAssetByName(target);
  const stem = drawingStem(target);
  if (rel) {
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : null;
    add(`${vaultPath}/${dir ? `${dir}/` : ""}${stem}.png`);
  }
  const pngRel = findAssetByName(`${stem}.png`);
  if (pngRel) add(`${vaultPath}/${pngRel}`);
  return { srcs, path: rel ? `${vaultPath}/${rel}` : null };
}

export function decorateLink(node: SyntaxNode, out: DecorationSink) {
  const marks: SyntaxNode[] = [];
  let url: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "LinkMark") marks.push(child);
    else if (child.name === "URL") url = child;
  }
  if (marks.length >= 2 && url) {
    // label = text between the first two marks: "[label](url)"
    const labelFrom = marks[0].to;
    const labelTo = marks[1].from;
    if (labelTo > labelFrom) {
      out.inline.push(Decoration.mark({ class: "md-link" }).range(labelFrom, labelTo));
    }
    out.inline.push(Decoration.mark({ class: "md-url" }).range(url.from, url.to));
  }
}

export function decorateWikiLinks(
  state: EditorState,
  visibleFrom: number,
  visibleTo: number,
  exclude: Interval[],
  active: (from: number, to: number) => boolean,
  claim: (from: number, to: number) => boolean,
  out: DecorationSink,
  wikiLinks: WikiLinkEntry[],
) {
  if (!state.sliceDoc(visibleFrom, visibleTo).includes("[[")) return;
  const doc = state.doc;
  const re = /\[\[([^\[\]\n]+?)\]\]/g;
  let pos = visibleFrom;
  while (pos <= visibleTo) {
    const line = doc.lineAt(pos);
    const lineText = doc.sliceString(line.from, line.to);
    if (lineText.includes("[[") && !active(line.from, line.to)) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(lineText))) {
        const from = line.from + m.index;
        const to = from + m[0].length;
        if (exclude.some((r) => from < r.to && to > r.from)) continue;

        const raw = m[1];
        const pipe = raw.indexOf("|");
        const target = (pipe === -1 ? raw : raw.slice(0, pipe)).split("#")[0].trim();
        const alias = pipe === -1 ? null : raw.slice(pipe + 1);
        if (!target) continue;

        // `![[x.png]]` is an embed, not a link: the whole span (including the
        // leading `!`) renders as an image.
        const embedFrom = m.index > 0 && lineText[m.index - 1] === "!" ? from - 1 : -1;
        if (embedFrom >= 0 && IMAGE_EXT_RE.test(target)) {
          const srcs = imageCandidates(target, state);
          if (srcs.length > 0 && claim(embedFrom, to)) {
            out.inline.push(
              Decoration.replace({
                widget: new ImageWidget(srcs, target, target),
              }).range(embedFrom, to),
            );
            continue;
          }
        }

        // `![[x.excalidraw]]` drawing embed: render the automatically exported
        // preview PNG next to it; clicking it returns to the canvas to edit.
        // The `.excalidraw.md` of older vaults is recognized as well.
        if (embedFrom >= 0 && isDrawingFileName(target)) {
          const { srcs, path } = drawingEmbedCandidates(target);
          if (srcs.length > 0 && claim(embedFrom, to)) {
            out.inline.push(
              Decoration.replace({
                widget: new ImageWidget(srcs, target, target, path ?? undefined),
              }).range(embedFrom, to),
            );
            continue;
          }
        }

        if (!claim(from, from + 2) || !claim(to - 2, to)) continue;

        if (alias !== null) {
          const aliasStart = from + 2 + pipe + 1;
          if (aliasStart > from + 2 && claim(from + 2, aliasStart)) {
            out.inline.push(Decoration.replace({}).range(from + 2, aliasStart));
          }
          out.inline.push(Decoration.mark({ class: "md-wikilink" }).range(aliasStart, to - 2));
        } else {
          out.inline.push(Decoration.mark({ class: "md-wikilink" }).range(from + 2, to - 2));
        }
        out.inline.push(Decoration.replace({}).range(from, from + 2));
        out.inline.push(Decoration.replace({}).range(to - 2, to));
        wikiLinks.push({ from, to, target });
      }
    }
    if (line.to >= visibleTo || line.to >= doc.length) break;
    pos = line.to + 1;
  }
}
