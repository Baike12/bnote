/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";

import { skillToken } from "./skillChip";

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
