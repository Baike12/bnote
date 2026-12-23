import type { AgentMode } from "@/lib/tauri";
import type { AppMode } from "@/state/settings";

/** The settings sections: the navigation groups below are the only place they are listed. */
export type Tab =
  | "general"
  | "editor"
  | "reading"
  | "code"
  | "focus"
  | "daily"
  | "templates"
  | "hotkeys"
  | "vim"
  | "snippets"
  | "ime"
  | "quickadd"
  | "translate"
  | "remote"
  | "agent-model"
  | "agent-mcp"
  | "agent-skills"
  | "agent-instructions"
  | "agent-computer-use"
  | "agent-advanced";

export interface NavItem {
  id: Tab;
  label: string;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/**
 * The groups every mode sees.
 *
 * 常规 is the application itself (vault, theme, the read shade and its page
 * turn, focus, remote access) and 输入与命令 is the input layer shared by the
 * whole app (keybindings, vim, snippets, IME, quick add). Neither belongs to
 * one workspace, so they stay in every mode's sidebar: the assistant column
 * pages by the same read shade the study content does, so its setting must be
 * reachable from those modes too.
 */
export const BASE_NAV_GROUPS: NavGroup[] = [
  {
    label: "常规",
    items: [
      { id: "general", label: "通用" },
      { id: "reading", label: "阅读" },
      { id: "focus", label: "专注" },
      { id: "remote", label: "远程访问" },
    ],
  },
  {
    label: "输入与命令",
    items: [
      { id: "hotkeys", label: "快捷键" },
      { id: "vim", label: "Vim" },
      { id: "snippets", label: "公式片段" },
      { id: "ime", label: "输入法" },
      { id: "quickadd", label: "快速添加" },
    ],
  },
];

/**
 * The page of each workspace mode: it exists only while that mode is on.
 * Opening the settings in code mode lists the code pane's page and not the
 * note editor's; study mode lists translation. A mode without an entry (the
 * project board, the invest workspace) has no settings of its own and shows
 * only the shared groups.
 */
const MODE_NAV_GROUPS: Partial<Record<AppMode, NavGroup>> = {
  notes: {
    label: "笔记",
    items: [
      { id: "editor", label: "编辑器" },
      { id: "daily", label: "日记" },
      { id: "templates", label: "模板" },
    ],
  },
  study: {
    label: "学习",
    items: [{ id: "translate", label: "翻译" }],
  },
  code: {
    label: "代码",
    items: [{ id: "code", label: "代码区" }],
  },
};

/**
 * The Agent group of a mode. The pages are not cosmetic variants: each one
 * edits the files that mode actually reads.
 *
 *   coding    model, MCP, skills, AGENTS.md, and the raw settings.json
 *   creative  model, MCP, skills, AGENTS.md
 *   study     model, MCP, skills, AGENTS.md
 *   invest    model, skills (its mode root), AGENTS.md; its tool set registers
 *             no MCP server, so there is no MCP page
 */
const AGENT_LABEL: Record<AgentMode, string> = {
  coding: "Agent · 编码",
  creative: "Agent · 创作",
  study: "Agent · 学习",
  invest: "Agent · 投资",
};

/** The modes whose tool set registers `mcp` and therefore connects servers. */
const MCP_MODES: AgentMode[] = ["coding", "creative", "study"];

export function agentNavGroup(mode: AgentMode): NavGroup {
  const items: NavItem[] = [{ id: "agent-model", label: "模型" }];
  if (MCP_MODES.includes(mode)) items.push({ id: "agent-mcp", label: "MCP" });
  items.push(
    { id: "agent-skills", label: "技能" },
    { id: "agent-instructions", label: "AGENTS.md" },
    { id: "agent-computer-use", label: "电脑操作" },
  );
  if (mode === "coding") items.push({ id: "agent-advanced", label: "高级" });
  return { label: AGENT_LABEL[mode], items };
}

/**
 * Every group in render order: the shared groups, the current mode's own page
 * between them, then the Agent group of the mode's agent.
 */
export function navGroups(mode: AppMode, agentMode: AgentMode): NavGroup[] {
  const modeGroup = MODE_NAV_GROUPS[mode];
  return modeGroup
    ? [BASE_NAV_GROUPS[0], modeGroup, BASE_NAV_GROUPS[1], agentNavGroup(agentMode)]
    : [...BASE_NAV_GROUPS, agentNavGroup(agentMode)];
}
