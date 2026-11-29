import {
  acceptCompletion,
  autocompletion,
  type Completion,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

/**
 * The completion popup, aligned with VSCode's suggest widget.
 *
 * Everything visible comes from VSCode's defaults, read from the editor in
 * this machine (the color registry defaults plus the dark_plus / light_plus
 * themes) and carried in the `--sug-*` variables of tokens.css:
 *
 * - surface `editorWidget.background` (`#252526` / `#F3F3F3`), border
 *   `editorWidget.border` (the editor foreground at 20%), radius
 *   `cornerRadius.large` (8px), shadow `widget.shadow` (black at 36% / 16%);
 * - selected row `list.activeSelectionBackground` with white text, and the
 *   matched characters of the label bold + `list.highlightForeground`
 *   (`#2AAAFF` / `#0066BF`) instead of CodeMirror's underline;
 * - the detail on the right of the row in 85% type (VSCode's
 *   `details-label`), the LSP `labelDetails` signature / qualifier after the
 *   label at 60% / 40% opacity (`signature-label` / `qualifier-label`);
 * - the kind icon painted with the theme's `symbolIcon.*` colors: functions
 *   and methods purple, classes and enums orange, variables and fields light
 *   blue, everything else the editor foreground — and white on the selected
 *   row (`list.activeSelectionIconForeground`). The glyphs themselves stay
 *   CodeMirror's own icon set (it draws them as `:after` content), which is
 *   why only the color + size are restyled here;
 * - the documentation pane as VSCode's details widget: the LSP `detail` as a
 *   dimmed header line, plain documentation below it, both on the widget
 *   surface.
 *
 * Two deviations from VSCode, both deliberate:
 * - the documentation stays plain text (pre-wrap). VSCode renders markdown,
 *   but bnote has no markdown renderer inside a CodeMirror tooltip, and
 *   injecting raw LSP markdown into the page is an injection surface — the
 *   same rule the hover tooltip follows;
 * - the VSCode rule "the row's detail is hidden while the docs pane is open"
 *   is applied per item at mapping time (`withDetail`) rather than by a
 *   widget-wide class, because CodeMirror shows or hides the info pane per
 *   selected option.
 */

/** The extra fields bnote gives a completion: the LSP documentation split. */
export interface SuggestCompletion extends Completion {
  /** The documentation as plain text — the body of the docs pane. */
  docs?: string;
  /** The LSP `detail` when the docs pane shows it, instead of the row. */
  docHeader?: string;
  /** LSP `labelDetails.detail` — the signature shown right after the label. */
  signature?: string;
  /** LSP `labelDetails.description` — the qualifier (module / package). */
  qualifier?: string;
}

/**
 * LSP documentation → a completion. The `detail` goes to the docs header and
 * leaves the row when the item has documentation; without documentation the
 * row keeps it on the right (VSCode's placement rule).
 */
export function withDetail(
  completion: SuggestCompletion,
  detail: string | undefined,
  docs: string | undefined,
): SuggestCompletion {
  if (docs) {
    const out: SuggestCompletion = { ...completion, docs, info: suggestDocs };
    if (detail) out.docHeader = detail;
    return out;
  }
  return detail ? { ...completion, detail } : completion;
}

/**
 * The docs pane: VSCode's details widget — the detail as a dimmed header, the
 * documentation below it. Text nodes only (see the module comment): a
 * language server's markdown never becomes markup here.
 */
export function suggestDocs(completion: Completion): { dom: HTMLElement } {
  const c = completion as SuggestCompletion;
  const dom = document.createElement("div");
  dom.className = "cm-suggest-docs";
  if (c.docHeader) {
    const header = document.createElement("div");
    header.className = "cm-suggest-docs-type";
    header.textContent = c.docHeader;
    header.title = c.docHeader;
    dom.appendChild(header);
  } else {
    dom.classList.add("no-type");
  }
  const body = document.createElement("div");
  body.className = "cm-suggest-docs-body";
  body.textContent = c.docs ?? "";
  dom.appendChild(body);
  if (c.docHeader && c.docs) dom.classList.add("detail-and-doc");
  return { dom };
}

/**
 * `labelDetails` in the row, right after the label. A fragment (not an
 * element) so the two spans sit inline in the row's flex line.
 */
function labelDetailsNode(completion: Completion): Node | null {
  const c = completion as SuggestCompletion;
  if (!c.signature && !c.qualifier) return null;
  const frag = document.createDocumentFragment();
  if (c.signature) {
    const span = document.createElement("span");
    span.className = "cm-suggest-signature";
    span.textContent = c.signature;
    frag.appendChild(span);
  }
  if (c.qualifier) {
    const span = document.createElement("span");
    span.className = "cm-suggest-qualifier";
    span.textContent = c.qualifier;
    frag.appendChild(span);
  }
  return frag;
}

/**
 * The tooltip rules. Every color is a `--sug-*` variable (the theme switch is
 * the app's `data-theme`, not CodeMirror's light/dark facet), so the popup
 * follows the app theme without reconfiguring; the test locks that discipline.
 */
export const suggestThemeSpec: Record<string, Record<string, string>> = {
  ".cm-tooltip.cm-tooltip-autocomplete": {
    background: "var(--sug-bg)",
    border: "1px solid var(--sug-border)",
    borderRadius: "8px",
    boxShadow: "0 2px 8px var(--sug-shadow)",
    overflow: "hidden",
    padding: "0",
    color: "var(--sug-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--code-font)",
    fontSize: "var(--code-font-size)",
    width: "430px",
    maxWidth: "min(430px, 92vw)",
    maxHeight: "240px",
    height: "auto",
    padding: "2px 0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    boxSizing: "border-box",
    padding: "0 10px 0 2px",
    lineHeight: "1.55",
    color: "var(--sug-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    background: "var(--sug-sel-bg)",
    color: "var(--sug-sel-fg)",
  },

  // The kind icon: CodeMirror's glyph set, VSCode's size and colors.
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon": {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "22px",
    padding: "0",
    marginRight: "4px",
    boxSizing: "border-box",
    fontSize: "15px",
    lineHeight: "1",
    opacity: "1",
    color: "var(--sug-fg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-function, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-method, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-constructor":
    {
      color: "var(--sug-icon-func)",
    },
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-class, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-enum":
    {
      color: "var(--sug-icon-class)",
    },
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-interface, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-field, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-variable, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-property":
    {
      color: "var(--sug-icon-var)",
    },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionIcon": {
    color: "var(--sug-sel-icon)",
  },

  // The label takes the row's free width; the detail sits at its end.
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionLabel": {
    flex: "1 1 auto",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionMatchedText": {
    textDecoration: "none",
    fontWeight: "700",
    color: "var(--sug-match)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected] .cm-completionMatchedText": {
    color: "var(--sug-match-sel)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionDetail": {
    marginLeft: "1.1em",
    fontStyle: "normal",
    fontSize: "85%",
    overflow: "hidden",
    textOverflow: "ellipsis",
    color: "inherit",
  },
  ".cm-suggest-signature": {
    opacity: "0.6",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-suggest-qualifier": {
    marginLeft: "12px",
    fontSize: "85%",
    opacity: "0.4",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },

  // The docs pane: its own bordered widget, exactly like VSCode's details.
  ".cm-tooltip.cm-completionInfo": {
    background: "var(--sug-bg)",
    border: "1px solid var(--sug-border)",
    borderRadius: "8px",
    boxShadow: "0 2px 8px var(--sug-shadow)",
    padding: "0",
    overflow: "hidden",
    color: "var(--sug-fg)",
    fontFamily: "var(--code-font)",
    fontSize: "var(--code-font-size)",
    whiteSpace: "normal",
  },
  ".cm-suggest-docs-type": {
    padding: "4px 5px",
    marginRight: "24px",
    opacity: "0.7",
    whiteSpace: "pre",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-suggest-docs.detail-and-doc .cm-suggest-docs-type": {
    paddingBottom: "12px",
  },
  ".cm-suggest-docs-body": {
    padding: "4px 5px",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
};

/** Created once: `EditorView.theme` mints a class name per call, and a second instance would ship the same rules twice. */
export const suggestTheme = EditorView.theme(suggestThemeSpec);

/**
 * The completion extension every editor uses: the LSP source(s), the
 * VSCode-aligned widget and its keys. `icons` stays on (CodeMirror draws the
 * kind glyph per `type`, the theme colors it); the labelDetails renderer adds
 * the signature and the qualifier VSCode shows after the label.
 *
 * Tab accepts the selected suggestion, as in VSCode — and only then:
 * `acceptCompletion` declines when no completion is open, so the key falls
 * through to the editor's indentation, a snippet's field, or vim. It has to
 * be `Prec.high` to beat the default-priority `indentWithTab` binding; the
 * vim engine learns the key is taken from `defaultPrevented`, so it does not
 * also indent.
 */
export function suggestCompletion(config: { override: CompletionSource[] }): Extension {
  return [
    autocompletion({
      override: config.override,
      activateOnTyping: true,
      addToOptions: [{ position: 60, render: labelDetailsNode }],
    }),
    suggestTheme,
    Prec.high(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  ];
}
