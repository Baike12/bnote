import { describe, expect, it } from "vitest";

import {
  applySuggestion,
  buildSkillPrompt,
  commandDisplay,
  insertSlashCommand,
  parseSuggestTrigger,
} from "./suggest";

describe("parseSuggestTrigger", () => {
  it("a leading / triggers skill", () => {
    expect(parseSuggestTrigger("/", 1)).toEqual({ kind: "skill", start: 0, query: "" });
    expect(parseSuggestTrigger("/html", 5)).toEqual({ kind: "skill", start: 0, query: "html" });
  });

  it("a / at line start triggers skill, a path slash after whitespace mid-line does not", () => {
    // Chat convention: slash commands only live at the start of a line; /data/2026 is an absolute path and must not be swallowed.
    const text = "用这个排版 ";
    expect(parseSuggestTrigger(text + "/", text.length + 1)).toBeNull();
    expect(parseSuggestTrigger("read /data/2026", 15)).toBeNull();
    expect(parseSuggestTrigger("https://example.com", 19)).toBeNull();
    expect(parseSuggestTrigger("\n/html", 6)).toEqual({ kind: "skill", start: 1, query: "html" });
  });

  it("@ triggers file anywhere, the query runs up to the cursor", () => {
    expect(parseSuggestTrigger("@", 1)).toEqual({ kind: "file", start: 0, query: "" });
    const text = "参考 @notes/dai";
    expect(parseSuggestTrigger(text, text.length)).toEqual({
      kind: "file",
      start: 3,
      query: "notes/dai",
    });
  });

  it("a space before the cursor triggers nothing", () => {
    expect(parseSuggestTrigger("hello ", 6)).toBeNull();
    expect(parseSuggestTrigger("", 0)).toBeNull();
  });

  it("a / after a newline still triggers (on the new line)", () => {
    const text = "第一行\n/";
    expect(parseSuggestTrigger(text, text.length)).toEqual({ kind: "skill", start: 4, query: "" });
  });

  it("a caret outside the text triggers nothing", () => {
    // The textarea can hand over a caret that no longer matches the text (a
    // programmatic value write), and slicing past the end would be meaningless.
    expect(parseSuggestTrigger("/html", -1)).toBeNull();
    expect(parseSuggestTrigger("/html", 6)).toBeNull();
  });

  it("a trigger that starts after a space but before the caret is the whole word", () => {
    // The word starts at whitespace, so only the text after it can be a trigger.
    expect(parseSuggestTrigger("看 @a.md", 7)).toEqual({ kind: "file", start: 2, query: "a.md" });
  });
});

describe("applySuggestion", () => {
  it("the / trigger is replaced by the full skill name and the caret moves after it", () => {
    const result = applySuggestion("/htm", { kind: "skill", start: 0, query: "htm" }, "/html-blog");
    expect(result.text).toBe("/html-blog ");
    expect(result.caret).toBe(11);
  });

  it("the @ trigger is replaced by the full path, keeping the surrounding context", () => {
    const text = "参考 @notes/dai 继续写";
    const result = applySuggestion(
      text,
      { kind: "file", start: 3, query: "notes/dai" },
      "@notes/daily/2026-10-29.md",
    );
    expect(result.text).toBe("参考 @notes/daily/2026-10-29.md  继续写");
    expect(result.caret).toBe(30);
  });

  it("a mid-text replacement touches only the trigger itself", () => {
    const text = "先读 @a.md 再写";
    const result = applySuggestion(text, { kind: "file", start: 3, query: "a.md" }, "@b.md");
    expect(result.text).toBe("先读 @b.md  再写");
  });
});

describe("insertSlashCommand (the shortcut that types a /)", () => {
  it("an empty box gets the slash at the caret, and the picker opens", () => {
    const result = insertSlashCommand("", 0, 0);
    expect(result.text).toBe("/");
    expect(result.caret).toBe(1);
    expect(parseSuggestTrigger(result.text, result.caret)).toEqual({
      kind: "skill",
      start: 0,
      query: "",
    });
  });

  it("a caret at the start of a line stays on that line", () => {
    const result = insertSlashCommand("第一行\n", 4, 4);
    expect(result.text).toBe("第一行\n/");
    expect(parseSuggestTrigger(result.text, result.caret)).toEqual({
      kind: "skill",
      start: 4,
      query: "",
    });
  });

  it("a caret in the middle of a paragraph opens a fresh line, because a slash there opens nothing", () => {
    const text = "帮我总结一下";
    const result = insertSlashCommand(text, text.length, text.length);
    expect(result.text).toBe(`${text}\n/`);
    // The point of the newline: the same caret with a bare slash would not trigger.
    expect(parseSuggestTrigger(`${text}/`, text.length + 1)).toBeNull();
    expect(parseSuggestTrigger(result.text, result.caret)).toEqual({
      kind: "skill",
      start: text.length + 1,
      query: "",
    });
  });

  it("a selection is replaced, as typing over it would be", () => {
    const result = insertSlashCommand("旧文本", 0, 3);
    expect(result.text).toBe("/");
    expect(result.caret).toBe(1);
  });

  it("a caret outside the text is clamped instead of slicing past the end", () => {
    expect(insertSlashCommand("/html", 99, 99)).toEqual({ text: "/html\n/", caret: 7 });
    // A negative caret reads as "insert at the very start", like typing there.
    expect(insertSlashCommand("/html", -5, -1)).toEqual({ text: "//html", caret: 1 });
  });
});

describe("buildSkillPrompt", () => {
  it("carries the command metadata and the body the backend rendered", () => {
    // The `$ARGUMENTS` substitution is the backend's (agent_read_skill), so
    // the client only frames the body it receives.
    const prompt = buildSkillPrompt(
      "# Skill: html-blog\n\n把 a.md 排版成博客",
      "html-blog",
      "a.md",
    );
    expect(prompt).toContain("<command-message>html-blog</command-message>");
    expect(prompt).toContain("<command-name>/html-blog</command-name>");
    expect(prompt).toContain("<command-args>a.md</command-args>");
    expect(prompt).toContain("把 a.md 排版成博客");
  });

  it("omits the args tag when no arguments were given", () => {
    const prompt = buildSkillPrompt("总结仓库", "simplify", "");
    expect(prompt).not.toContain("<command-args>");
    expect(prompt).toContain("总结仓库");
  });
});

describe("commandDisplay (the transcript bubble of a skill prompt)", () => {
  it("turns an expanded skill prompt back into the command the user typed", () => {
    const prompt = buildSkillPrompt("# Skill: html-explainer\n正文", "html-explainer", "解释项目");
    expect(commandDisplay(prompt)).toBe("/html-explainer 解释项目");
  });

  it("keeps a bare command when the send had no arguments", () => {
    const prompt = buildSkillPrompt("总结仓库", "simplify", "");
    expect(commandDisplay(prompt)).toBe("/simplify");
  });

  it("leaves ordinary messages untouched", () => {
    expect(commandDisplay("普通消息")).toBe("普通消息");
    expect(commandDisplay("<command-name>/only</command-name>")).toBe(
      "<command-name>/only</command-name>",
    );
  });
});
