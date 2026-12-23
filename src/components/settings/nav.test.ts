import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentMode } from "@/lib/tauri";
import type { AppMode } from "@/state/settings";
import { BASE_NAV_GROUPS, agentNavGroup, navGroups } from "./nav";

const ALL_MODES: AppMode[] = ["notes", "study", "code", "projects", "invest"];

function idsOf(group: { items: { id: string }[] }): string[] {
  return group.items.map((item) => item.id);
}

function allIds(mode: AppMode): string[] {
  return navGroups(mode, "coding").flatMap(idsOf);
}

/**
 * The Agent pages are not cosmetic variants of one form: each mode's pages
 * have to match the files that mode reads (invest's skills are per-instrument
 * bundles, so it has no MCP or skills page; only coding has the raw
 * settings.json page).
 */
describe("the agent navigation follows the mode", () => {
  const ids = (mode: AgentMode) => agentNavGroup(mode).items.map((item) => item.id);

  it("gives coding the full surface", () => {
    expect(ids("coding")).toEqual([
      "agent-model",
      "agent-mcp",
      "agent-skills",
      "agent-instructions",
      "agent-computer-use",
      "agent-advanced",
    ]);
    expect(agentNavGroup("coding").label).toBe("Agent · 编码");
  });

  it("gives creative the same surface without the raw settings page", () => {
    expect(ids("creative")).toEqual([
      "agent-model",
      "agent-mcp",
      "agent-skills",
      "agent-instructions",
      "agent-computer-use",
    ]);
    expect(agentNavGroup("creative").label).toBe("Agent · 创作");
  });

  it("gives study the shared surface without the raw settings page", () => {
    expect(ids("study")).toEqual([
      "agent-model",
      "agent-mcp",
      "agent-skills",
      "agent-instructions",
      "agent-computer-use",
    ]);
    expect(agentNavGroup("study").label).toBe("Agent · 学习");
  });

  it("gives invest no MCP page (its tool set registers no server) but keeps its skills", () => {
    expect(ids("invest")).toEqual([
      "agent-model",
      "agent-skills",
      "agent-instructions",
      "agent-computer-use",
    ]);
    expect(agentNavGroup("invest").label).toBe("Agent · 投资");
  });

  it("keeps the shared groups in front of the agent group", () => {
    const groups = navGroups("code", "coding");
    expect(groups.map((group) => group.label)).toEqual([
      "常规",
      "代码",
      "输入与命令",
      "Agent · 编码",
    ]);
  });
});

/**
 * A workspace mode's settings page exists only while that mode is on: opening
 * the settings in code mode must list the code pane's page, study mode the
 * translation page, notes mode the note editor's pages. The reading page is
 * shared: the assistant column of every three-column workspace pages by the
 * same read shade, so its setting is reachable in every mode.
 */
describe("the navigation follows the workspace mode", () => {
  it("lists the code pane's page only in code mode", () => {
    for (const mode of ALL_MODES) {
      expect(allIds(mode).includes("code"), mode).toBe(mode === "code");
    }
  });

  it("lists the reading page in every mode", () => {
    for (const mode of ALL_MODES) {
      expect(allIds(mode).includes("reading"), mode).toBe(true);
    }
  });

  it("lists the translation page only in study mode", () => {
    for (const mode of ALL_MODES) {
      expect(allIds(mode).includes("translate"), mode).toBe(mode === "study");
    }
  });

  it("lists the note pages only in notes mode", () => {
    for (const mode of ALL_MODES) {
      const ids = allIds(mode);
      for (const id of ["editor", "daily", "templates"]) {
        expect(ids.includes(id), `${mode} / ${id}`).toBe(mode === "notes");
      }
    }
  });

  it("gives the modes without settings of their own only the shared groups and the agent", () => {
    for (const mode of ["projects", "invest"] as AppMode[]) {
      expect(navGroups(mode, "coding").map((group) => group.label)).toEqual([
        "常规",
        "输入与命令",
        "Agent · 编码",
      ]);
    }
  });

  it("puts the mode's own page between the shared groups", () => {
    expect(navGroups("notes", "coding").map((group) => group.label)).toEqual([
      "常规",
      "笔记",
      "输入与命令",
      "Agent · 编码",
    ]);
    expect(navGroups("study", "study").map((group) => group.label)).toEqual([
      "常规",
      "学习",
      "输入与命令",
      "Agent · 学习",
    ]);
  });
});

/**
 * Every section is reachable from the sidebar and the sidebar never shows the
 * same page twice. A missing id means a settings page nobody can open; a
 * duplicate means two nav entries fight over one tab.
 */
describe("the navigation lists every section exactly once", () => {
  it("covers every declared tab across the five modes", () => {
    const all = new Set(ALL_MODES.flatMap((mode) => allIds(mode)));
    expect([...all].sort()).toEqual(
      [
        "agent-advanced",
        "agent-computer-use",
        "agent-instructions",
        "agent-mcp",
        "agent-model",
        "agent-skills",
        "code",
        "daily",
        "editor",
        "focus",
        "general",
        "hotkeys",
        "ime",
        "quickadd",
        "reading",
        "remote",
        "snippets",
        "templates",
        "translate",
        "vim",
      ].sort(),
    );
  });

  it("never repeats an id inside one mode", () => {
    for (const mode of ALL_MODES) {
      const ids = allIds(mode);
      expect(ids, mode).toHaveLength(new Set(ids).size);
    }
  });

  it("keeps the shared groups identical in every mode", () => {
    for (const mode of ALL_MODES) {
      for (const group of BASE_NAV_GROUPS) {
        expect(navGroups(mode, "coding"), mode).toContainEqual(group);
      }
    }
  });

  it("is pure, so building the menu twice does not grow the shared groups", () => {
    expect(navGroups("code", "coding")).toEqual(navGroups("code", "coding"));
    expect(BASE_NAV_GROUPS).toHaveLength(2);
  });
});

/**
 * The nav is the single list of sections; the modal renders each one by id. A
 * section with no branch renders an empty page, and a branch with no nav entry
 * is dead. Both directions are checked against the source, the same way the
 * settings-row layout gate reads the stylesheet.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const modalSource = readFileSync(resolve(root, "src/components/SettingsModal.tsx"), "utf8");
const listed = new Set(ALL_MODES.flatMap((mode) => allIds(mode)));
const rendered = new Set([...modalSource.matchAll(/tab === "([^"]+)"/g)].map((match) => match[1]));

describe("the navigation and the rendered pages agree", () => {
  it("renders a page for every listed section", () => {
    expect([...listed].filter((id) => !rendered.has(id))).toEqual([]);
  });

  it("renders no page the navigation cannot reach", () => {
    expect([...rendered].filter((id) => !listed.has(id))).toEqual([]);
  });
});
