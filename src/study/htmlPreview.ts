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
 * Pure string work, locked by htmlPreview.test.ts.
 */

/** Sentinel used by both sides of the height channel (HtmlPreview listens for it). */
export const PREVIEW_HEIGHT_FLAG = "__bnotePreview";

function heightScript(token: string): string {
  // JSON literal first, then escape `<` so a token can never close the inline
  // script element early (`</script>` inside a JSON string is still markup to
  // the HTML parser). Tokens are self-generated, this is defense in depth.
  const json = (value: string) => JSON.stringify(value).replace(/</g, "\\u003c");
  const flag = json(PREVIEW_HEIGHT_FLAG);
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
    "})();<\/script>",
  ].join("");
}

export function wrapPreviewDocument(code: string, token: string): string {
  return `${code}\n${heightScript(token)}`;
}
