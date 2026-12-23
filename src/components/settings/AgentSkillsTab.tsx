import { useEffect, useState } from "react";
import { agentApi, homeApi, type AgentMode, type McpScope, type SkillInfo } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { SettingsCard } from "./primitives";
import { SOURCE_LABEL, displayPath, useModePaths } from "./agentTabsShared";
import { disabledNames, scopesDisablingKey, settingsObject, withDisabledKey } from "./mcpScopes";
import { skillVisibility, type SkillVisibility } from "./skillVisibility";

/** The author-declared states the switch cannot express; `auto` needs no badge. */
const VISIBILITY_BADGE: Record<
  Exclude<SkillVisibility, "auto">,
  { label: string; hint: string }
> = {
  manual: {
    label: "仅手动",
    hint: "frontmatter 设置了 disable-model-invocation: 模型看不到它; 仍可用 / 菜单或手打 /name",
  },
  "model-only": {
    label: "仅模型",
    hint: "frontmatter 设置了 user-invocable: false, 所以不在 / 菜单里; 模型仍可调用",
  },
  "command-only": {
    label: "仅 /name",
    hint: "不在 / 菜单里, 模型也看不到它; 只能手打 /name 调用",
  },
};

/**
 * Agent / skills: grouped by where each skill comes from. Coding scans the
 * vault's mode root, the code project's `.agents/skills` and the shared
 * `~/.agents/skills`; creative and study read only their own root (a mode must
 * not inherit another mode's skills); invest also lists the research methods
 * bundled with the app as its lowest-precedence root.
 *
 * Each row carries the switch MCP servers have: off writes the name into
 * `disabledSkills`, which hides it from the model, the `/` menu and a typed
 * `/name`. The row stays listed so the switch can turn it back on. A coding
 * session merges the project's two files, so enabling clears the name from
 * every layer that had it — a union list otherwise keeps it off.
 */
export function AgentSkillsTab({ mode, workdir }: { mode: AgentMode; workdir: string | null }) {
  const vaultPath = useAppStore((s) => s.vaultPath);
  const agentConfigVersion = useAppStore((s) => s.agentConfigVersion);
  const showToast = useAppStore((s) => s.showToast);
  const { paths, error, reload } = useModePaths(mode, workdir);
  const project = mode === "coding" && workdir ? workdir : null;
  // Every mode registers the Skill tool, so both frontmatter gates apply.
  const modelHasSkillTool = true;
  const scopes: McpScope[] = project ? ["user", "project", "local"] : ["user"];
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [raw, setRaw] = useState<Partial<Record<McpScope, string>>>({});
  const [scanError, setScanError] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void agentApi
      .listSkills(mode, workdir)
      .then((list) => {
        if (cancelled) return;
        setSkills(list);
        setScanError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setSkills([]);
        setScanError(String(e).replace(/^[A-Z_]+:\s*/, ""));
      });
    // The settings files carry the disabled names; they are the same lists the
    // sessions read, so the page never invents a state.
    const loaded: McpScope[] = project ? ["user", "project", "local"] : ["user"];
    void Promise.all(
      loaded.map((scope) => homeApi.readSettingsScope(mode, project, scope).catch(() => "")),
    ).then((texts) => {
      if (cancelled) return;
      const next: Partial<Record<McpScope, string>> = {};
      loaded.forEach((scope, index) => {
        next[scope] = texts[index] ?? "";
      });
      setRaw(next);
    });
    return () => {
      cancelled = true;
    };
  }, [mode, workdir, project, agentConfigVersion]);

  const files = Object.fromEntries(
    scopes.map((scope) => [scope, settingsObject(raw[scope])]),
  ) as Record<McpScope, Record<string, unknown>>;
  const disabled = new Set(
    scopes.flatMap((scope) => disabledNames(files[scope], "disabledSkills")),
  );

  const toggle = (skill: SkillInfo, on: boolean) => {
    // Leaving the switch on when one layer still names it would be a lie: an
    // enable clears the name everywhere, a disable writes the mode's file.
    const targets = on ? scopesDisablingKey(files, scopes, "disabledSkills", skill.name) : [];
    const touched: McpScope[] = targets.length > 0 ? targets : ["user"];
    const writes = touched.map((scope) => ({
      scope,
      text: `${JSON.stringify(withDisabledKey(files[scope], "disabledSkills", skill.name, on), null, 2)}\n`,
    }));
    void Promise.all(writes.map((w) => homeApi.writeSettingsScope(mode, project, w.scope, w.text)))
      .then(() => {
        setRaw((prev) => ({
          ...prev,
          ...Object.fromEntries(writes.map((w) => [w.scope, w.text])),
        }));
        setWriteError(null);
        // The switch must move now; the rescan that the version bump triggers
        // then confirms it from disk.
        setSkills((prev) =>
          prev ? prev.map((s) => (s.name === skill.name ? { ...s, disabled: !on } : s)) : prev,
        );
        useAppStore.getState().bumpAgentConfigVersion();
        showToast(`技能「${skill.name}」已${on ? "启用" : "停用"};新会话生效`);
      })
      .catch((e) => setWriteError(String(e).replace(/^[A-Z_]+:\s*/, "")));
  };

  const desc =
    mode === "coding"
      ? "每个技能是一个目录下的 SKILL.md(frontmatter 提供 name 与 description)。按仓库、项目、家目录的顺序扫描,同名技能以仓库优先;额外目录写进 settings.json 的 skillDirs。开关写 disabledSkills,停用后在模型、/ 菜单和 /name 里都不可用。行内标签来自 frontmatter,开关只控制启用/停用。"
      : mode === "invest"
        ? "内置研究方法随应用提供,也可在 ~/.bnote/agents/invest/skills 下放置自定义 SKILL.md。按标的的技能不在这里:它们在 ~/.bnote/invest/skills/<类别>/<代码>/ 下,由 read_skill 读取。开关写 disabledSkills,停用后在模型、/ 菜单和 /name 里都不可用。行内标签来自 frontmatter,开关只控制启用/停用。"
        : "每个技能是一个目录下的 SKILL.md(frontmatter 提供 name 与 description),只读取本模式的 skills 目录。开关写本模式 settings.json 的 disabledSkills,停用后在模型、/ 菜单和 /name 里都不可用。行内标签来自 frontmatter,开关只控制启用/停用。";

  return (
    <div className="settings-section">
      <SettingsCard
        title="技能"
        desc={desc}
        actions={
          <button
            className="btn btn-ghost"
            onClick={() => {
              reload();
              useAppStore.getState().bumpAgentConfigVersion();
            }}
          >
            重新扫描
          </button>
        }
      >
        <div className="settings-block">
          {(error ?? scanError ?? writeError) && (
            <div className="settings-error">{error ?? scanError ?? writeError}</div>
          )}
          {!paths || skills === null ? (
            <p className="setting-hint">加载中…</p>
          ) : (
            <div className="skill-groups">
              {paths.skillRoots.map((root) => {
                const list = skills.filter((skill) => skill.root === root.path);
                return (
                  <section className="skill-group" key={`${root.source}:${root.path}`}>
                    <header className="skill-group-head">
                      <span className={`skill-source skill-source-${root.source}`}>
                        {SOURCE_LABEL[root.source]}
                      </span>
                      <code className="skill-group-path" title={root.path}>
                        {root.source === "builtin"
                          ? "随应用提供"
                          : displayPath(root.path, vaultPath)}
                      </code>
                      <span className="skill-group-count">{list.length}</span>
                    </header>
                    {list.length === 0 ? (
                      <p className="skill-group-empty">未发现技能</p>
                    ) : (
                      <ul className="skill-list">
                        {list.map((skill) => {
                          // The scanned flag is the disk truth; the loaded
                          // settings catch a write that has not been rescanned.
                          const off = skill.disabled || disabled.has(skill.name);
                          const visibility = skillVisibility(skill, modelHasSkillTool);
                          const badge = visibility === "auto" ? null : VISIBILITY_BADGE[visibility];
                          return (
                            <li
                              className={`skill-row${off ? " off" : ""}`}
                              key={skill.path}
                              title={skill.path}
                            >
                              <code className="skill-name">/{skill.name}</code>
                              {badge && (
                                <span
                                  className="skill-badge"
                                  data-visibility={visibility}
                                  title={badge.hint}
                                >
                                  {badge.label}
                                </span>
                              )}
                              <span className="skill-desc">{skill.description || "(无描述)"}</span>
                              <button
                                className={`row-toggle${off ? "" : " on"}`}
                                role="switch"
                                aria-checked={!off}
                                aria-label={`${off ? "启用" : "停用"} ${skill.name}`}
                                title={off ? "启用" : "停用"}
                                onClick={() => toggle(skill, off)}
                              >
                                <span className="row-toggle-knob" />
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </SettingsCard>
    </div>
  );
}
