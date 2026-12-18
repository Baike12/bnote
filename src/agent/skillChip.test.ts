/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";

import { parseSkillArguments, skillArgumentHint, skillToken, type SkillHint } from "./skillChip";

/** The pill's rule: only the prompt's first word, only a name the user can pick. */
const names = new Set(["structured-explainer", "html-blog"]);

describe("skillToken", () => {
  it("reads the leading /name of a prompt", () => {
    expect(skillToken("/structured-explainer", names)).toEqual({
      name: "structured-explainer",
      from: 0,
      to: 21,
    });
    expect(skillToken("/html-blog 把 a.md 排版", names)).toEqual({
      name: "html-blog",
      from: 0,
      to: 10,
    });
  });

  it("accepts a line break as the boundary, as a send does", () => {
    expect(skillToken("/structured-explainer\n解释", names)?.name).toBe("structured-explainer");
  });

  it("rejects a name that is not one of the mode's skills", () => {
    expect(skillToken("/unknown 指令", names)).toBeNull();
    expect(skillToken("/data/2026", names)).toBeNull();
  });

  it("rejects a longer word that merely starts with a skill name", () => {
    expect(skillToken("/structured-explainerx", names)).toBeNull();
  });

  it("only reads the prompt's first word, never a mention later in the sentence", () => {
    expect(skillToken("看看 /structured-explainer", names)).toBeNull();
  });
});

describe("parseSkillArguments (CC's shell-quote split)", () => {
  it("splits on whitespace and drops empties", () => {
    expect(parseSkillArguments("")).toEqual([]);
    expect(parseSkillArguments("   ")).toEqual([]);
    expect(parseSkillArguments("a  b\tc")).toEqual(["a", "b", "c"]);
  });

  it("keeps quoted runs as one argument", () => {
    expect(parseSkillArguments('posts/a.md "my blog"')).toEqual(["posts/a.md", "my blog"]);
    expect(parseSkillArguments("'a b' c")).toEqual(["a b", "c"]);
  });

  it("escapes the next character outside single quotes", () => {
    expect(parseSkillArguments("a\\ b c")).toEqual(["a b", "c"]);
    expect(parseSkillArguments('"a\\"b"')).toEqual(['a"b']);
  });

  it("treats unquoted shell operators as separators", () => {
    expect(parseSkillArguments("a | b; c")).toEqual(["a", "b", "c"]);
  });

  it("falls back to the whitespace split on an unbalanced quote", () => {
    expect(parseSkillArguments('"hello world')).toEqual(['"hello', "world"]);
  });
});

describe("skillArgumentHint (CC's dim hint after the command)", () => {
  const staticHint: SkillHint = { name: "html-blog", argumentHint: "<路径> [格式]" };
  const positional: SkillHint = {
    name: "html-blog",
    argumentHint: "",
    argumentNames: ["目标", "格式"],
  };

  it("shows the static hint only on the first trailing space", () => {
    expect(skillArgumentHint("/html-blog ", staticHint)).toBe("<路径> [格式]");
    expect(skillArgumentHint("/html-blog", staticHint)).toBeNull();
    expect(skillArgumentHint("/html-blog a.md", staticHint)).toBeNull();
    expect(skillArgumentHint("/html-blog a.md ", staticHint)).toBeNull();
  });

  it("walks the remaining placeholders as arguments are typed", () => {
    expect(skillArgumentHint("/html-blog ", positional)).toBe("[目标] [格式]");
    expect(skillArgumentHint("/html-blog a.md ", positional)).toBe("[格式]");
    expect(skillArgumentHint("/html-blog a.md b ", positional)).toBeNull();
    // A quoted argument counts once.
    expect(skillArgumentHint('/html-blog "a b" ', positional)).toBe("[格式]");
  });

  it("prefers the static hint on the first space when both are declared", () => {
    const both: SkillHint = {
      name: "html-blog",
      argumentHint: "[目标] [格式]",
      argumentNames: ["目标", "格式"],
    };
    expect(skillArgumentHint("/html-blog ", both)).toBe("[目标] [格式]");
    expect(skillArgumentHint("/html-blog a.md ", both)).toBe("[格式]");
  });

  it("ignores prompts that are not this skill's command", () => {
    expect(skillArgumentHint("看看 /html-blog ", staticHint)).toBeNull();
    expect(skillArgumentHint("/other ", staticHint)).toBeNull();
    expect(skillArgumentHint("/html-blogx ", staticHint)).toBeNull();
  });
});
