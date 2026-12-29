/**
 * The document handed to an agent HTML preview iframe.
 *
 * The framed page may not read the parent (sandbox without allow-same-origin),
 * so it reports its own height back over postMessage; the token ties each
 * message to the one iframe that sent it, because several previews can be on
 * screen at once. The script is appended after the code verbatim: the parser
 * keeps executing a script placed after </html>.
 *
 * The height is the **body's own box**, never `documentElement.scrollHeight`:
 * that value is floored by the viewport, and this frame's viewport is the
 * height the report itself sets — the two feed back, so a document that was
 * once measured tall (the reply streamed while the column was narrow) would
 * stay tall after the content reflowed shorter, leaving a blank band under
 * it that no later report can remove. A normal body is content-sized, so its
 * box is the document height; its margins sit outside the box and are added
 * back. A document that sizes its own body against the viewport
 * (`height: 100%`, `min-height: 100vh`) is viewport-shaped by definition and
 * keeps whatever height the frame gives it.
 *
 * The same channel carries the pointer's shape: the framed document owns the
 * cursor while the pointer is inside it, so it reports the facts at the pointer
 * and the app resolves them with the one resolver (`lib/pointerShape`). The
 * collector is embedded as source text because a framed document cannot import
 * the app's modules.
 *
 * Pure string work, locked by htmlPreview.test.ts.
 */
import { eventKeyName, parseBinding } from "@/commands/keys";
import { collectCursorFacts } from "@/lib/pointerShape";
import cursorHighlight from "@/assets/cursors/pdf-highlight.png?inline";
import { previewHighlightRuntime } from "./previewHighlightRuntime";
import { locateQuote, textPointAt } from "@/study/webAnnotations";
import { mergeLineRects } from "@/study/pdfAnnotations";

/** Sentinel used by both sides of the preview channel (HtmlPreview and the pointer owner listen for it). */
export const PREVIEW_HEIGHT_FLAG = "__bnotePreview";

function previewScript(token: string, keys: string[]): string {
  // JSON literal first, then escape `<` so a token can never close the inline
  // script element early (`</script>` inside a JSON string is still markup to
  // the HTML parser). Tokens are self-generated, this is defense in depth.
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");
  const source = (fn: (...args: never[]) => unknown) =>
    fn.toString().replace(/<\/script/gi, "<\\/script");
  const flag = json(PREVIEW_HEIGHT_FLAG);
  const collect = source(collectCursorFacts);
  const parse = source(parseBinding);
  const keyName = source(eventKeyName);
  return [
    "<script>(function(){",
    `var f=${flag},t=${json(token)};`,
    `var keys=${json(keys)};`,
    "function contentHeight(){",
    "var b=document.body;",
    "if(!b)return document.documentElement.scrollHeight;",
    "var cs=getComputedStyle(b);",
    "var h=b.getBoundingClientRect().height",
    "+(parseFloat(cs.marginTop)||0)+(parseFloat(cs.marginBottom)||0);",
    "return Math.max(h,b.scrollHeight)",
    "}",
    "function send(){var h=Math.round(contentHeight());",
    'if(h>0)parent.postMessage({[f]:t,height:h},"*")}',
    "function watch(){send();",
    "if(window.ResizeObserver){new ResizeObserver(send).observe(document.body)}",
    'window.addEventListener("load",send);setTimeout(send,300)}',
    'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",watch)}else{watch()}',
    `var collect=(${collect});`,
    "var px=-1,py=-1;",
    "function cursor(){",
    "if(px<0)return;",
    "var facts=collect(window,px,py);",
    'if(facts)parent.postMessage({[f]:t,cursorFacts:facts},"*")}',
    // A framed document is a separate event tree: a click inside it never
    // reaches the panel's pointerdown listener, so the frame reports the user
    // acting here and the main window claims its key region.
    "function activate(){",
    'parent.postMessage({[f]:t,focus:true},"*")}',
    'window.addEventListener("focus",activate);',
    'window.addEventListener("pointermove",function(e){px=e.clientX;py=e.clientY;cursor()},{passive:true});',
    'window.addEventListener("pointerdown",function(e){px=e.clientX;py=e.clientY;cursor();activate()},{passive:true});',
    'window.addEventListener("pointerup",cursor,{passive:true});',
    'window.addEventListener("scroll",cursor,{capture:true,passive:true});',
    'window.addEventListener("resize",cursor,{passive:true});',
    // Key forwarding: the main window pushes the bindings of its agent region
    // (and the global layer) so a chord pressed over the preview still runs the
    // same command as one pressed in the panel. The binding parser and key
    // normalization are the command layer's own functions, serialized in, so
    // the match can never drift from `commands/keys.ts`.
    `var parse=(${parse}),keyName=(${keyName});`,
    "var IS_MAC=/Mac|iPhone|iPad/.test(navigator.platform||navigator.userAgent);",
    "function matches(e,b){",
    "var p=parse(b),k=p.key;",
    "if(!k)return false;",
    "var m=p.mods;",
    'if((m.indexOf("Mod")>=0)!==(IS_MAC?e.metaKey:e.ctrlKey))return false;',
    'if((m.indexOf("Shift")>=0)!==e.shiftKey)return false;',
    'if((m.indexOf("Alt")>=0)!==e.altKey)return false;',
    'if((m.indexOf("Ctrl")>=0)!==(IS_MAC&&e.ctrlKey))return false;',
    'if((m.indexOf("Meta")>=0)!==(!IS_MAC&&e.metaKey))return false;',
    "return keyName(e)===k",
    "}",
    "function editable(el){",
    "if(!el||el.nodeType!==1)return false;",
    "if(el.isContentEditable)return true;",
    "return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)",
    "}",
    'var PLAIN=["PageUp","PageDown","Home","End","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Enter","-","="];',
    'var FORM=["Mod-a","Mod-c","Mod-x","Mod-v","Mod-z","Mod-Shift-z"];',
    'window.addEventListener("keydown",function(e){',
    "if(e.defaultPrevented||e.isComposing)return;",
    "var hit=null;",
    "for(var i=0;i<keys.length;i++){if(matches(e,keys[i])){hit=keys[i];break}}",
    "if(!hit)return;",
    'var el=e.target,tag=el&&el.nodeType===1?el.tagName:"";',
    // Same routing rules as the main window's capture dispatcher: a plain
    // navigation key and a text control's editing chords stay with the page.
    "if(editable(el)){",
    "if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&PLAIN.indexOf(keyName(e))>=0)return;",
    'if((tag==="INPUT"||tag==="TEXTAREA")&&FORM.indexOf(hit)>=0)return;',
    "}",
    "e.preventDefault();e.stopPropagation();",
    'parent.postMessage({[f]:t,key:hit},"*")',
    "},true);",
    'window.addEventListener("message",function(e){',
    "if(e.source!==parent)return;",
    'var d=e.data;if(!d||typeof d!=="object"||d[f]!==t)return;',
    'if(Array.isArray(d.keys)){var next=[];for(var i=0;i<d.keys.length;i++){var k=d.keys[i];if(typeof k==="string"&&k)next.push(k)}keys=next}',
    "});",
    // The highlight runtime of this document: the frame owns the selection and
    // the marks, the panel owns the stored list (see agent/htmlPreviewHighlight).
    `var hl=(${source(previewHighlightRuntime)});`,
    `hl({flag:f,token:t,locateQuote:${source(locateQuote)},textPointAt:${source(textPointAt)},mergeLineRects:${source(mergeLineRects)},cursorHighlight:${json(cursorHighlight)}});`,
    "})();<\/script>",
  ].join("");
}

export function wrapPreviewDocument(code: string, token: string, keys: string[]): string {
  return `${code}\n${previewScript(token, keys)}`;
}
