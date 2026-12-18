import { describe, expect, it } from "vitest";

import { buildSuggestItems, BUILTIN_COMMANDS, type SuggestItem } from "./AgentSuggest";
import type { SkillInfo } from "@/lib/tauri";

function skill(name: string, description = `${name} 的说明`): SkillInfo {
  return {
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    source: "home",
    root: "/skills",
    userInvocable: true,
    disableModelInvocation: false,
    disabled: false,
    argumentHint: "",
    argumentNames: [],
  };
}

function input(partial: {
  trigger?: { kind: "skill" | "file"; query: string } | null;
  skills?: SkillInfo[];
  projectFiles?: string[] | null;
  flatFiles?: string[];
  dirs?: string[];
}) {
  return {
    trigger: partial.trigger ?? null,
    skills: partial.skills ?? [],
    flatFiles: partial.flatFiles ?? [],
    dirs: partial.dirs ?? [],
    recentFiles: [],
    vaultPath: null,
    currentFile: null,
    projectFiles: partial.projectFiles ?? null,
  };
}

const names = (items: SuggestItem[]) => items.map((i) => i.title);

describe("buildSuggestItems: / commands and skills", () => {
  it("an empty query lists every skill after the built-ins, no cap", () => {
    const skills = Array.from({ length: 20 }, (_, i) => skill(`skill-${i}`));
    const items = buildSuggestItems(input({ trigger: { kind: "skill", query: "" }, skills }));
    expect(items).toHaveLength(BUILTIN_COMMANDS.length + 20);
    expect(names(items).slice(0, 4)).toEqual(["/compact", "/clear", "/goal", "/help"]);
    expect(names(items)).toContain("/skill-19");
  });

  it("the query filters by name and description, prefix matches first", () => {
    const skills = [skill("reformat"), skill("compact-code", "让代码更紧凑"), skill("uncode")];
    const items = buildSuggestItems(input({ trigger: { kind: "skill", query: "co" }, skills }));
    expect(names(items)).toEqual(["/compact", "/compact-code", "/uncode"]);
  });

  it("an exact name wins over an earlier prefix", () => {
    const items = buildSuggestItems(
      input({ trigger: { kind: "skill", query: "help" }, skills: [skill("helper")] }),
    );
    expect(names(items)[0]).toBe("/help");
  });

  it("initials and typos still find the skill, not only substrings", () => {
    const skills = [skill("bnote-performance"), skill("unrelated")];
    expect(
      names(buildSuggestItems(input({ trigger: { kind: "skill", query: "bp" }, skills }))),
    ).toContain("/bnote-performance");
    expect(
      names(buildSuggestItems(input({ trigger: { kind: "skill", query: "prfm" }, skills }))),
    ).toContain("/bnote-performance");
  });

  it("a name match outranks a description-only match", () => {
    const skills = [skill("zzz", "缓存 cache 说明"), skill("cache-warm", "缓存预热")];
    const items = buildSuggestItems(input({ trigger: { kind: "skill", query: "cache" }, skills }));
    expect(names(items)[0]).toBe("/cache-warm");
    expect(names(items)).toContain("/zzz");
  });

  it("a model-only skill (user-invocable: false) is not offered to the user", () => {
    const modelOnly = { ...skill("internal"), userInvocable: false };
    const items = buildSuggestItems(
      input({ trigger: { kind: "skill", query: "" }, skills: [modelOnly, skill("public")] }),
    );
    expect(names(items)).toContain("/public");
    expect(names(items)).not.toContain("/internal");
  });
});

describe("buildSuggestItems: @ file references", () => {
  it("an empty query on a project lists the top level first (shallow paths)", () => {
    const files = ["a/b/c/deep.py", "zz.py", "b/mid.py", "aa.py"];
    const items = buildSuggestItems(
      input({ trigger: { kind: "file", query: "" }, projectFiles: files }),
    );
    // The title is the bare path (the popup shows it without the trigger).
    expect(names(items)).toEqual(["aa.py", "zz.py", "b/mid.py", "a/b/c/deep.py"]);
  });

  it("a coding session with no index yet yields no candidates (never the vault)", () => {
    // [] is "coding, nothing loaded"; null means "not coding" and reads the vault.
    const items = buildSuggestItems(
      input({ trigger: { kind: "file", query: "" }, projectFiles: [], flatFiles: ["笔记.md"] }),
    );
    expect(items).toEqual([]);
  });

  it("outside code mode the vault notes are the candidates", () => {
    const items = buildSuggestItems(
      input({
        trigger: { kind: "file", query: "笔" },
        projectFiles: null,
        flatFiles: ["笔记.md", "日记/今天.md"],
      }),
    );
    expect(names(items)).toContain("笔记.md");
  });
});

/**
 * A folder is a reference too: `@src/` attaches its one-level listing, so the
 * completion list must offer it next to the files, inserted with the trailing
 * slash that marks a directory. The failure this locks: the index only ever
 * carried files, so a folder could not be picked at all.
 */
describe("buildSuggestItems: @ folder references", () => {
  const files = ["src/lib.ts", "src/sub/x.ts", "a.md"];
  const dirs = ["src", "src/sub"];

  it("an empty query lists the root folders before the files", () => {
    const items = buildSuggestItems(
      input({ trigger: { kind: "file", query: "" }, projectFiles: files, dirs }),
    );
    expect(names(items)).toEqual(["src/", "a.md", "src/lib.ts", "src/sub/x.ts"]);
  });

  it("hidden root folders complete, after the visible ones", () => {
    const items = buildSuggestItems(
      input({
        trigger: { kind: "file", query: "" },
        projectFiles: [".agents/skills/bnote-deploy/SKILL.md", "a.md", "src/x.ts"],
        dirs: [".agents", ".agents/skills", "src"],
      }),
    );
    // Empty query = the root's folders first; the hidden root folder follows
    // the visible one instead of leading the list.
    expect(names(items)).toEqual([
      "src/",
      ".agents/",
      "a.md",
      "src/x.ts",
      ".agents/skills/bnote-deploy/SKILL.md",
    ]);
  });

  it("typing a hidden folder's name finds it", () => {
    const items = buildSuggestItems(
      input({
        trigger: { kind: "file", query: "skills" },
        projectFiles: [".agents/skills/bnote-deploy/SKILL.md"],
        dirs: [".agents", ".agents/skills"],
      }),
    );
    const folder = items.find((item) => item.title === ".agents/skills/");
    expect(folder?.insert).toBe("@.agents/skills/");
  });

  it("a typed query ranks the folder itself first and its children behind it", () => {
    const items = buildSuggestItems(
      input({ trigger: { kind: "file", query: "src" }, projectFiles: files, dirs }),
    );
    expect(names(items)[0]).toBe("src/");
    expect(names(items)).toContain("src/lib.ts");
    expect(names(items)).toContain("src/sub/");
  });

  it("picking a folder inserts the path with a trailing slash, a file without one", () => {
    const items = buildSuggestItems(
      input({ trigger: { kind: "file", query: "src" }, projectFiles: files, dirs }),
    );
    expect(items[0].insert).toBe("@src/");
    expect(items[1].insert).toBe("@src/lib.ts");
  });

  it("quotes a path with whitespace so the mention stays one token", () => {
    const items = buildSuggestItems(
      input({
        trigger: { kind: "file", query: "笔记" },
        projectFiles: null,
        flatFiles: ["我的 笔记/a.md"],
        dirs: ["我的 笔记"],
      }),
    );
    expect(items[0].insert).toBe('@"我的 笔记/"');
    expect(items[0].title).toBe("我的 笔记/");
  });

  it("vault folders are offered like project folders", () => {
    const items = buildSuggestItems(
      input({
        trigger: { kind: "file", query: "日" },
        projectFiles: null,
        flatFiles: ["笔记.md", "日记/今天.md"],
        dirs: ["日记"],
      }),
    );
    expect(names(items)[0]).toBe("日记/");
    expect(items[0].insert).toBe("@日记/");
  });
});
