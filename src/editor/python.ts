import { LanguageDescription, LanguageSupport } from "@codemirror/language";
import { Tag, styleTags, tags as t } from "@lezer/highlight";

/**
 * Python with the roles the generated grammar cannot express.
 *
 * @lezer/python tags **every** identifier `variableName`: a type annotation, a
 * parameter, an imported name and a module all reach the HighlightStyle with
 * the same tag, so no theme can give a type its own color (the `typeName` rules
 * of a palette never match Python source). The parser accepts extra
 * `styleTags` props at configure time, and one inherit rule re-tags the region
 * the grammar left flat:
 *
 * `TypeDef/...` marks the `: T` / `-> T` annotation node — and every child,
 * whatever the type expression's own nesting (`dict[str, int]`, `int | None`,
 * `Callable[[int], str]`) — with a tag of its own. A custom tag is needed
 * instead of `t.typeName`: the rule inherits into the whole annotation, so
 * keywords (`None`), strings and punctuation must be able to keep their own
 * class, which the highlight style orders after this one. The colon is given
 * punctuation explicitly; it is otherwise an unstyled node and would inherit
 * the type color along with the arrow.
 *
 * A rule added *for an existing node name* cannot win: the library appends
 * new-configure rules after the grammar's own chain, and the grammar already
 * ends the chain with a context-free `variableName`, which matches first. That
 * is why the rule styles the `TypeDef` container rather than `VariableName`.
 *
 * Imported names stay variables: the grammar knows an alias, not whether the
 * imported name is a type, a function or a module.
 */
export const pythonTypeRole = Tag.define("pythonType");

const pythonRoles = styleTags({
  "TypeDef/...": pythonTypeRole,
  '":"': t.punctuation,
});

/**
 * Python for both the code editor and every rendered code fence.
 *
 * The stock `python()` support is kept (completion, bracket closing, indent
 * data); only the language object — its parser's style tags — is replaced.
 * `configure` keeps the language data facet, so the support extensions still
 * apply to the configured language.
 */
export const pythonLanguageDescription = LanguageDescription.of({
  name: "Python",
  alias: ["python", "py"],
  extensions: ["py", "pyi"],
  load: async () => {
    const { python, pythonLanguage } = await import("@codemirror/lang-python");
    const support = python();
    return new LanguageSupport(pythonLanguage.configure({ props: [pythonRoles] }), support.support);
  },
});
