import { describe, expect, it } from "vitest";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { pythonTypeRole, pythonLanguageDescription } from "./python";
import { bnoteHighlightStyle } from "./highlightStyle";

/**
 * The Python roles the generated grammar cannot express.
 *
 * @lezer/python tags every identifier `variableName`, so without the extra
 * style rule a theme cannot tell an annotation from a parameter — the defect
 * these tests lock: types keep the variable color no matter the palette.
 */

/** [(text, classes)] of one snippet, highlighted by the real configured language. */
async function spans(code: string): Promise<[string, string][]> {
  const support = await pythonLanguageDescription.load();
  const highlighter = tagHighlighter([
    { tag: pythonTypeRole, class: "type" },
    { tag: t.variableName, class: "var" },
    { tag: t.keyword, class: "kw" },
    { tag: t.punctuation, class: "punct" },
  ]);
  const out: [string, string][] = [];
  highlightTree(support.language.parser.parse(code), highlighter, (from, to, classes) => {
    out.push([code.slice(from, to), classes]);
  });
  return out;
}

describe("the configured Python language", () => {
  it("gives every identifier inside an annotation the type role, at any nesting depth", async () => {
    const code = [
      "def run(q: Tensor, m: dict[str, list[int]] | None) -> Callable[[int], str]:",
      "    return q",
    ].join("\n");
    const out = await spans(code);
    for (const name of ["Tensor", "dict", "str", "list", "int", "Callable"]) {
      const hits = out.filter(([text]) => text === name);
      expect(hits.length, `${name} must be highlighted`).toBeGreaterThan(0);
      for (const [, classes] of hits) expect(classes).toContain("type");
    }
  });

  it("keeps parameters and locals in the variable role", async () => {
    const out = await spans("def run(q: Tensor) -> Tensor:\n    return q\n");
    const hits = out.filter(([text]) => text === "q");
    expect(hits.length).toBeGreaterThan(0);
    for (const [, classes] of hits) expect(classes).not.toContain("type");
    for (const [, classes] of hits) expect(classes).toContain("var");
  });

  it("gives the annotation's colon the punctuation role, so the palette can keep it neutral", async () => {
    // Without the explicit `":"` rule the node is unstyled and wears the
    // inherited type class alone — a teal colon in every annotation.
    const out = await spans("x: Tensor = y\n");
    expect(out.find(([text]) => text === ":")?.[1]).toContain("punct");
  });
});

describe("the annotation role in the shared palette", () => {
  it("wins over the variable color but loses to keywords and punctuation", () => {
    const rules = bnoteHighlightStyle.module?.getRules() ?? "";
    const at = (tag: Parameters<typeof bnoteHighlightStyle.style>[0][number]) => {
      const cls = bnoteHighlightStyle.style([tag]);
      expect(cls, "the tag must have a style").toBeTruthy();
      const index = rules.indexOf(`.${cls}`);
      expect(index, `the ${cls} rule must be in the module`).toBeGreaterThan(-1);
      return index;
    };
    // The CSS module emits rules in declaration order, and a later rule wins a
    // class tie — the inherited annotation class ties with the identifier and
    // keyword classes on the same span.
    expect(at(pythonTypeRole)).toBeGreaterThan(at(t.variableName));
    expect(at(pythonTypeRole)).toBeLessThan(at(t.keyword));
    expect(at(pythonTypeRole)).toBeLessThan(at(t.punctuation));
  });
});
