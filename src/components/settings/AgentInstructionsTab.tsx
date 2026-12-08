import { useEffect, useState } from "react";
import { homeApi, type AgentMode } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { SettingsCard } from "./primitives";
import { displayPath, useModePaths } from "./agentTabsShared";

const AGENTS_MD_TEMPLATE: Record<AgentMode, string> = {
  coding: `<!-- AGENTS.md — 编码助手的指令,保存在本模式的配置目录。
     编码会话还会读取代码仓库里的 AGENTS.md(从 git 根到项目根;不读 CLAUDE.md),
     这里的指令始终先加载。留空 = 只用内置要求。 -->`,
  creative: `<!-- AGENTS.md — 创作助手的指令,保存在本模式的配置目录。
     创作会话只读取这个文件,不读取仓库里的其他指令。留空 = 只用内置要求。 -->`,
  study: `<!-- AGENTS.md — 学习助手的指令,保存在本模式的配置目录。
     学习会话只读取这个文件。留空 = 只用内置要求。 -->`,
  invest: `<!-- AGENTS.md — 投资助手的指令,保存在本模式的配置目录。
     投资会话只读取这个文件;标的与板块的分析技能放在 ~/.bnote/invest/skills/ 下,
     按作用域(stock:<代码> / sector:<代码>)隔离。留空 = 只用内置要求。 -->`,
};

/**
 * Agent / AGENTS.md: the mode's instructions file plus its configuration root.
 * The root card lives here because the file's path is the first thing the page
 * has to show; changing the root moves every mode file at once.
 */
export function AgentInstructionsTab({
  mode,
  workdir,
}: {
  mode: AgentMode;
  workdir: string | null;
}) {
  const showToast = useAppStore((s) => s.showToast);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const { paths, error: pathError, reload } = useModePaths(mode, workdir);
  const [text, setText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rootDraft, setRootDraft] = useState<string | null>(null);

  const root = paths?.root ?? null;
  useEffect(() => {
    if (!root) return;
    let cancelled = false;
    void homeApi
      .readModeInstructions(mode)
      .then((value) => {
        if (cancelled) return;
        setText(value ?? "");
        setDirty(false);
        setError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setText("");
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
      });
    return () => {
      cancelled = true;
    };
  }, [mode, root]);

  const applyRoot = () => {
    const next = rootDraft?.trim() ?? "";
    void homeApi
      .setModeRoot(mode, next || null)
      .then(() => {
        setRootDraft(null);
        reload();
        showToast(next ? "配置目录已切换" : `已恢复默认目录(~/.bnote/agents/${mode})`);
      })
      .catch((e) => setError(String(e).replace(/^[A-Z_]+:\s*/, "")));
  };

  return (
    <div className="settings-section">
      <SettingsCard
        title="AGENTS.md"
        desc={
          mode === "coding"
            ? "编码助手的指令,保存在配置目录的 AGENTS.md;仓库里的 AGENTS.md(不读 CLAUDE.md)会在此之后追加。"
            : mode === "creative"
              ? "创作助手的指令,保存在配置目录的 AGENTS.md;创作模式只读取这个文件。"
              : "学习助手的指令,保存在配置目录的 AGENTS.md;学习模式只读取这个文件。"
        }
      >
        <div className="settings-block">
          <div className="settings-path-current" title={paths?.instructions}>
            <code>{paths ? displayPath(paths.instructions, vaultPath) : "加载中…"}</code>
            <span className="settings-path-state">
              {paths ? (paths.instructionsExists ? "已存在" : "未创建") : ""}
            </span>
          </div>
          {(error ?? pathError) && <div className="settings-error">{error ?? pathError}</div>}
          <textarea
            className="settings-textarea mono"
            rows={12}
            spellCheck={false}
            placeholder={text === null ? "加载中…" : AGENTS_MD_TEMPLATE[mode]}
            value={text ?? ""}
            onChange={(e) => {
              setText(e.target.value);
              setDirty(true);
            }}
          />
          <div className="settings-actions">
            <button
              className="btn primary"
              disabled={!dirty || text === null || !root}
              onClick={() =>
                void homeApi
                  .writeModeInstructions(mode, text ?? "")
                  .then(() => {
                    setDirty(false);
                    useAppStore.getState().bumpAgentConfigVersion();
                    reload();
                    showToast("AGENTS.md 已保存;新会话生效");
                  })
                  .catch((e) => setError(String(e).replace(/^[A-Z_]+:\s*/, "")))
              }
            >
              保存并应用到新会话
            </button>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title="配置目录"
        desc="本模式的 settings.json、AGENTS.md、skills 与 output-styles 都放在这里;默认随仓库保存,改成任意绝对路径后该模式的文件整体迁到那里(会话记录仍在 ~/.bnote)。"
      >
        <div className="settings-block">
          <div className="settings-path-list">
            <div className="settings-path-item">
              <code>{paths?.root ?? "加载中…"}</code>
              <span className="settings-path-state">
                {paths?.overridePath ? "自定义目录" : "默认目录(仓库内)"}
              </span>
            </div>
            {paths?.overridePath && (
              <div className="settings-path-item">
                <code>{paths.defaultRoot}</code>
                <span className="settings-path-state">默认目录</span>
              </div>
            )}
          </div>
          <div className="settings-root-edit">
            <input
              className="settings-input mono"
              value={rootDraft ?? paths?.overridePath ?? ""}
              placeholder={paths ? `留空用默认:${paths.defaultRoot}` : ""}
              onChange={(e) => setRootDraft(e.target.value)}
            />
            <button className="btn primary" disabled={rootDraft === null} onClick={applyRoot}>
              应用目录
            </button>
            <button
              className="btn btn-ghost"
              disabled={!paths?.overridePath}
              onClick={() => {
                setRootDraft("");
                void homeApi
                  .setModeRoot(mode, null)
                  .then(() => {
                    setRootDraft(null);
                    reload();
                    showToast("已恢复默认配置目录");
                  })
                  .catch((e) => setError(String(e).replace(/^[A-Z_]+:\s*/, "")));
              }}
            >
              恢复默认
            </button>
          </div>
          <div className="setting-hint">
            切换目录只改变之后读取的位置,不会自动搬移已有文件;旧目录保留不动。
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
