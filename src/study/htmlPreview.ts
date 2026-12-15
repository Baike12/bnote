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
import { collectCursorFacts } from "@/lib/pointerShape";

/** Sentinel used by both sides of the preview channel (HtmlPreview and the pointer owner listen for it). */
export const PREVIEW_HEIGHT_FLAG = "__bnotePreview";

function previewScript(token: string): string {
  // JSON literal first, then escape `<` so a token can never close the inline
  // script element early (`</script>` inside a JSON string is still markup to
  // the HTML parser). Tokens are self-generated, this is defense in depth.
  const json = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
  const flag = json(PREVIEW_HEIGHT_FLAG);
  const collect = collectCursorFacts.toString().replace(/<\/script/gi, "<\\/script");
  return [
    "<script>(function(){",
    `var f=${flag},t=${json(token)};`,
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
    'window.addEventListener("pointermove",function(e){px=e.clientX;py=e.clientY;cursor()},{passive:true});',
    'window.addEventListener("pointerdown",function(e){px=e.clientX;py=e.clientY;cursor()},{passive:true});',
    'window.addEventListener("pointerup",cursor,{passive:true});',
    'window.addEventListener("scroll",cursor,{capture:true,passive:true});',
    'window.addEventListener("resize",cursor,{passive:true});',
    "})();<\/script>",
  ].join("");
}

export function wrapPreviewDocument(code: string, token: string): string {
  return `${code}\n${previewScript(token)}`;
}
