import { useEffect, useState } from "react";
import { agentApi, type AgentMode, type SkillInfo } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { SettingsCard } from "./primitives";
import { SOURCE_LABEL, displayPath, useModePaths } from "./agentTabsShared";

/**
 * Agent / skills: grouped by where each skill comes from. Coding scans the
 * vault's mode root, the code project's `.agents/skills` and the shared
 * `~/.agents/skills`; creative reads only its own root (a creative agent must
 * not inherit the coding agent's skills).
 */
export function AgentSkillsTab({ mode, workdir }: { mode: AgentMode; workdir: string | null }) {
  const vaultPath = useAppStore((s) => s.vaultPath);
  const agentConfigVersion = useAppStore((s) => s.agentConfigVersion);
  const { paths, error, reload } = useModePaths(mode, workdir);
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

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
    return () => {
      cancelled = true;
    };
  }, [mode, workdir, agentConfigVersion]);

  const desc =
    mode === "coding"
      ? "每个技能是一个目录下的 SKILL.md(frontmatter 提供 name 与 description)。按仓库、项目、家目录的顺序扫描,同名技能以仓库优先;额外目录写进 settings.json 的 skillDirs。"
      : "每个技能是一个目录下的 SKILL.md(frontmatter 提供 name 与 description)。创作模式只读取本模式的 skills 目录。";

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
          {(error ?? scanError) && <div className="settings-error">{error ?? scanError}</div>}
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
                        {displayPath(root.path, vaultPath)}
                      </code>
                      <span className="skill-group-count">{list.length}</span>
                    </header>
                    {list.length === 0 ? (
                      <p className="skill-group-empty">未发现技能</p>
                    ) : (
                      <ul className="skill-list">
                        {list.map((skill) => (
                          <li className="skill-row" key={skill.path} title={skill.path}>
                            <code className="skill-name">/{skill.name}</code>
                            <span className="skill-desc">{skill.description || "(无描述)"}</span>
                          </li>
                        ))}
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
