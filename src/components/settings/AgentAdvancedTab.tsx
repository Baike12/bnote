import { useCallback, useEffect, useRef, useState } from "react";
import { homeApi, type AgentMode, type AgentOutputStyle } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { CodeArea } from "@/components/CodeArea";
import { SettingsCard } from "./primitives";
import { useModePaths } from "./agentTabsShared";

/**
 * Agent / advanced (coding only): the mode's whole settings.json, the output
 * style, and the file list with each file's parse state. This is the page for
 * permissions, hooks and env — the parts that do not deserve their own form.
 */
export function AgentAdvancedTab({ mode, workdir }: { mode: AgentMode; workdir: string | null }) {
  const { paths, error: pathError, reload } = useModePaths(mode, workdir);
  const showToast = useAppStore((s) => s.showToast);
  const [styles, setStyles] = useState<AgentOutputStyle[]>([]);
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [styleOpen, setStyleOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    setError(null);
    void Promise.all([
      homeApi.outputStyles(mode, workdir).catch(() => []),
      homeApi.readModeSettings(mode).catch(() => ""),
    ]).then(([nextStyles, raw]) => {
      setStyles(nextStyles);
      setText(raw);
      setDirty(false);
      setLoaded(true);
    });
  }, [mode, workdir]);
  useEffect(load, [load]);

  // Click outside / Escape closes the style popover (same discipline as the
  // materials menu).
  useEffect(() => {
    if (!styleOpen) return;
    const onDown = (event: PointerEvent) => {
      const picker = pickerRef.current;
      if (picker && !picker.contains(event.target as Node)) setStyleOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setStyleOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [styleOpen]);

  const selectedId = (() => {
    if (!text.trim()) return "default";
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const value = parsed.outputStyle;
      return typeof value === "string" && value.trim() ? value : "default";
    } catch {
      return "default";
    }
  })();
  const selectedStyle =
    styles.find((style) => style.id.toLowerCase() === selectedId.toLowerCase()) ?? null;

  const write = (next: string, note: string) => {
    void homeApi
      .writeModeSettings(mode, next)
      .then(() => {
        setText(next);
        setDirty(false);
        setError(null);
        reload();
        load();
        useAppStore.getState().bumpAgentConfigVersion();
        showToast(note);
      })
      .catch((e) => setError(String(e).replace(/^[A-Z_]+:\s*/, "")));
  };

  const applyStyle = (style: AgentOutputStyle) => {
    setStyleOpen(false);
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const value: unknown = JSON.parse(text);
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          setError("settings.json 必须是一个对象");
          return;
        }
        parsed = value as Record<string, unknown>;
      } catch (e) {
        setError(`settings.json 不是合法 JSON:${(e as Error).message}`);
        return;
      }
    }
    parsed.outputStyle = style.id;
    write(`${JSON.stringify(parsed, null, 2)}\n`, `输出风格已切换:${style.name}`);
  };

  const save = () => {
    setError(null);
    try {
      const parsed: unknown = JSON.parse(text || "{}");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setError("settings.json 必须是一个对象");
        return;
      }
    } catch (e) {
      setError(`JSON 解析失败:${(e as Error).message}`);
      return;
    }
    write(text, "Agent 设置已保存;下一轮请求生效");
  };

  return (
    <div className="settings-section">
      <SettingsCard
        title="输出风格"
        desc="写进本模式 settings.json 的 outputStyle。风格只改变「怎么回答」,工作规则与权限不变;带 keep-coding-instructions: false 的自定义风格会替换编码指令层。"
      >
        <div className="settings-block">
          <div className="study-history" ref={pickerRef}>
            <button
              className={`content-title-btn${styleOpen ? " open" : ""}`}
              title="选择输出风格"
              aria-expanded={styleOpen}
              onClick={() => setStyleOpen(!styleOpen)}
            >
              <span className="content-title">{selectedStyle?.name ?? selectedId}</span>
              <span className="content-history-caret">▾</span>
            </button>
            {styleOpen && (
              <div className="study-history-pop" role="dialog" aria-label="输出风格">
                <div className="study-history-list">
                  {styles.map((style) => (
                    <button
                      key={style.id}
                      className="study-history-item"
                      onClick={() => applyStyle(style)}
                      title={style.description || style.id}
                    >
                      <span className="study-history-title">
                        {style.name}
                        {style.id === selectedId ? "  ✓" : ""}
                      </span>
                      <span className="study-history-sub">
                        {style.source === "builtin"
                          ? "内置"
                          : style.source === "user"
                            ? "仓库"
                            : "项目"}
                        {style.description ? ` · ${style.description}` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div className="setting-hint">
            自定义风格放在 <code>本模式目录/output-styles/&lt;id&gt;.md</code>,编码模式还会读取{" "}
            <code>&lt;代码项目&gt;/.agents/output-styles/&lt;id&gt;.md</code>。
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title="settings.json(权限 / hooks / 环境)"
        desc="本模式的设置文件。编码模式会用同代码项目下的 .agents/settings.json 与 settings.local.json 覆盖;数组拼接去重,标量后者胜出。MCP 与技能目录也写在这里。"
      >
        <div className="settings-block">
          <CodeArea
            value={text}
            onChange={(next) => {
              setText(next);
              setDirty(true);
              setError(null);
            }}
            height="30vh"
            searchPlaceholder="搜索键名"
          />
          {error ? (
            <div className="settings-error">{error}</div>
          ) : (
            <div className="setting-hint">
              {loaded ? "保存前校验 JSON;权限示例:" : "加载中…"}{" "}
              <code>{'{"permissions":{"deny":["Bash(git push:*)"]}}'}</code>
              <br />
              压缩阈值比例(可选,默认按公式计算): <code>{'"compactionThreshold": 0.9'}</code>
            </div>
          )}
          <div className="settings-actions">
            <button className="btn primary" disabled={!dirty || !loaded} onClick={save}>
              保存并应用
            </button>
            <button className="btn btn-ghost" disabled={!loaded} onClick={load}>
              重新载入
            </button>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title="设置文件"
        desc="按顺序合并,后者覆盖前者;解析失败的文件会被跳过并在这里标出。"
      >
        <div className="settings-block">
          {pathError && <div className="settings-error">{pathError}</div>}
          {paths ? (
            <ul className="settings-path-list">
              {paths.files.map((file) => (
                <li className="settings-path-item" key={file.path}>
                  <code>{file.path}</code>
                  <span className="settings-path-state">
                    {file.error ? `解析失败:${file.error}` : file.exists ? "已存在" : "未创建"}
                    {file.kind === "project" ? " · 项目" : ""}
                    {file.kind === "local" ? " · 本地" : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="setting-hint">读取失败</div>
          )}
          <div className="setting-hint">
            会话记录、tasks、plans 与记忆仍在 <code>~/.bnote</code>
            (它们属于运行状态,不属于笔记)。
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
