import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { pythonTypeRole } from "./python";

/**
 * The code palette is VSCode's "Dark+ / Light+" — the default theme of the most
 * widely used editor — read from the sheet's variables (:root dark,
 * [data-theme="light"] override) so the highlight follows the theme switch
 * without reconfiguring. One hue per semantic role: keyword blue, control
 * keyword magenta, function yellow, type/class teal, variable and parameter
 * light blue, constant cyan, string salmon, number pale green, comment green.
 * Identifiers are colored on purpose: a parameter, a module name and a field
 * must be legible as names, and a type must not borrow the variable's color.
 * Operators, punctuation and prose keep the body color, as Dark+ renders them.
 *
 * Rules run from general to specific: a function *definition* is tagged both
 * `definition(function(variableName))` and its ancestors, and the last matching
 * rule wins, so the function rules must come last.
 *
 * Lives outside markdown.ts because the agent panel and the code-mode markdown
 * preview reuse it for read-only code blocks (`lib/codeHighlight.ts`); pulling
 * the markdown editor extensions in there would bundle them for no reason.
 *
 * Markdown inline text styling (strong / emphasis / strikethrough) is NOT here:
 * a tag paints the parser's whole node, and lezer pairs the `_` of LaTeX
 * subscripts inside formulas into one bogus Emphasis spanning the prose
 * between them — no decoration-side filter can undo that. Those marks are
 * drawn by `emphasisMarksExtension` (math-aware) instead, identically in live
 * preview and raw mode.
 */
export const bnoteHighlightStyle = HighlightStyle.define([
  { tag: t.link, color: "var(--link, #79a9ec)" },
  { tag: t.url, color: "var(--tok-comment, #6a9955)" },
  { tag: t.monospace, color: "var(--tok-number, #d19a66)" },

  // Every identifier that is not a function or a type: locals, parameters,
  // fields and member access, keys (YAML / JSON / TOML, object literals) and
  // labels. Colored uniformly — Dark+ gives variables and properties one hue,
  // and the type roles below are what keeps an annotation from looking local.
  { tag: t.variableName, color: "var(--tok-var, #9cdcfe)" },
  { tag: t.propertyName, color: "var(--tok-property, #9cdcfe)" },
  { tag: t.definition(t.propertyName), color: "var(--tok-property, #9cdcfe)" },
  { tag: t.labelName, color: "var(--tok-var, #9cdcfe)" },

  // Python's annotation role (see ./python): it is inherited into the whole
  // `: T` region, so it sits after the identifiers (every name inside the
  // annotation becomes a type) and before the literal / keyword / punctuation
  // roles, which must win over it for `None`, strings and the separators. A
  // style defined further down wins a class tie in the generated CSS.
  { tag: pythonTypeRole, color: "var(--tok-type, #4ec9b0)" },

  // Embedded code — plain roles.
  { tag: t.comment, color: "var(--tok-comment, #6a9955)" },
  { tag: t.keyword, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.controlKeyword, color: "var(--tok-control, #c586c0)" },
  { tag: t.moduleKeyword, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.operatorKeyword, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.definitionKeyword, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.modifier, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.string, color: "var(--tok-string, #ce9178)" },
  { tag: t.special(t.string), color: "var(--tok-string, #ce9178)" },
  { tag: t.escape, color: "var(--tok-escape, #d7ba7d)" },
  { tag: t.regexp, color: "var(--tok-regexp, #d16969)" },
  { tag: t.number, color: "var(--tok-num, #b5cea8)" },
  // Dark+ paints the truthy/literal keywords (`true`, `None`, `this`) with
  // the keyword blue rather than a separate constant color.
  { tag: t.bool, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.null, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.atom, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.self, color: "var(--tok-keyword, #569cd6)" },
  { tag: t.constant(t.variableName), color: "var(--tok-const, #4fc1ff)" },
  { tag: t.standard(t.variableName), color: "var(--tok-const, #4fc1ff)" },
  { tag: t.typeName, color: "var(--tok-type, #4ec9b0)" },
  { tag: t.className, color: "var(--tok-type, #4ec9b0)" },
  { tag: t.namespace, color: "var(--tok-type, #4ec9b0)" },
  { tag: t.tagName, color: "var(--tok-type, #4ec9b0)" },
  { tag: t.invalid, color: "var(--tok-invalid, #f44747)" },

  // Names that are functions: a declaration, a call, a macro, a decorator.
  { tag: t.function(t.variableName), color: "var(--tok-func, #dcdcaa)" },
  { tag: t.function(t.propertyName), color: "var(--tok-func, #dcdcaa)" },
  { tag: t.macroName, color: "var(--tok-func, #dcdcaa)" },
  { tag: t.annotation, color: "var(--tok-func, #dcdcaa)" },

  // Operators and punctuation are body-colored in Dark+. They are listed at
  // the end so they also beat the inherited annotation role above (`x: int`
  // keeps a normal colon, `A | B` a normal bar).
  { tag: t.operator, color: "var(--text)" },
  { tag: t.punctuation, color: "var(--text)" },
]);
