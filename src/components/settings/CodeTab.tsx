import { useRef, useState, type FocusEvent as ReactFocusEvent } from "react";
import { useAppStore } from "@/state/appStore";
import { CodeArea } from "@/components/CodeArea";
import { CODE_FONT_DEFAULT, CODE_FONT_MAX, CODE_FONT_MIN } from "@/code/fontSize";
import type { CodeVimMode } from "@/state/codeVim";
import { SettingsCard, Row, RangeControl, SettingsSelect, Toggle } from "./primitives";

/**
 * The code pane's settings: the editor behavior, its font size and the
 * language servers. They live in their own page because the code pane is a
 * different workspace - its vim switch, wrapping and type size do not apply to
 * the note editor, and the note editor's settings do not apply here.
 */
export function CodeTab() {
  const settings = useAppStore((s) => s.settings);
  const patch = useAppStore((s) => s.patchSettings);
  return (
    <div className="settings-section">
      <SettingsCard title="代码编辑器">
        <Row
          label="Vim 模式"
          desc="默认跟随笔记区的 Vim 开关：两边共用一套 vim 习惯。手感不同时需要分开，选「开」或「关」把代码区钉住；快捷键也各归各的代码区/笔记区，互不干扰。"
          control={
            <SettingsSelect<CodeVimMode>
              value={settings.codeVim}
              onChange={(v) => patch({ codeVim: v })}
            >
              <option value="inherit">跟随笔记</option>
              <option value="on">开</option>
              <option value="off">关</option>
            </SettingsSelect>
          }
        />
        <Toggle
          label="折行"
          desc="中栏不宽（展开文件树后更窄），长行默认折着看。要按列对齐的文件可以关掉；代码区里按 ⌥Z 临时切换。"
          checked={settings.codeWrap}
          onChange={(v) => patch({ codeWrap: v })}
        />
        <Toggle
          label="Markdown 默认渲染"
          desc="代码模式打开 Markdown 文件时直接显示渲染结果（与 VSCode 的预览一致）；关掉则显示源码。打开后仍可在代码区按 ⌘⇧V 或点工具栏「渲染」逐个文件切换，设置只决定新打开文件的状态。"
          checked={settings.codeMarkdownPreview}
          onChange={(v) => patch({ codeMarkdownPreview: v })}
        />
        <Row
          label="代码标签数量"
          desc="顶部文件标签最多保留几个：再打开新文件时最旧的一个关闭（未保存的改动仍会先写入磁盘）。标签是用来看最近打开的文件的，不是完整的历史记录；改小后在下次打开文件时生效。"
          control={
            <SettingsSelect<string>
              value={String(settings.codeTabLimit)}
              onChange={(v) => patch({ codeTabLimit: Number(v) })}
            >
              {[3, 5, 8, 10, 15, 20].map((n) => (
                <option key={n} value={String(n)}>
                  {n}
                </option>
              ))}
            </SettingsSelect>
          }
        />
      </SettingsCard>

      <SettingsCard
        title="字号"
        desc="代码编辑器、Markdown 渲染、JSON 编辑区、集成终端、文件树和左侧的项目与会话侧栏共用这一个字号，调整后同时生效。"
        actions={
          <button
            className="btn"
            disabled={settings.codeFontSize === CODE_FONT_DEFAULT}
            onClick={() => patch({ codeFontSize: CODE_FONT_DEFAULT })}
          >
            恢复默认 {CODE_FONT_DEFAULT}px
          </button>
        }
      >
        <Row
          label="代码字号"
          control={
            <RangeControl
              value={settings.codeFontSize}
              min={CODE_FONT_MIN}
              max={CODE_FONT_MAX}
              step={0.5}
              onChange={(v) => patch({ codeFontSize: v })}
              format={(v) => `${v}px`}
            />
          }
        />
      </SettingsCard>

      <CodeLspSettingsCard />
    </div>
  );
}

function CodeLspSettingsCard() {
  const settings = useAppStore((s) => s.settings);
  const patch = useAppStore((s) => s.patchSettings);
  const [text, setText] = useState(() => JSON.stringify(settings.codeLspServers ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  const apply = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      patch({ codeLspServers: {} });
      setError(null);
      return;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setError('要是一个对象：{ "typescript": { "command": "..." } }');
        return;
      }
      patch({ codeLspServers: parsed });
      setError(null);
    } catch (e) {
      setError(`JSON 解析失败：${(e as Error).message}`);
    }
  };

  /**
   * It takes effect on blur, but **only when the focus leaves this card**:
   * the CodeArea has its own search field, and clicking between the editor
   * and the search field is a blur as well; that one must not commit the
   * half written JSON and report a bogus error.
   */
  const handleBlur = (e: ReactFocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && hostRef.current?.contains(next)) return;
    apply();
  };

  return (
    <SettingsCard
      title="语言服务器"
      desc={
        <>
          内置默认已经覆盖 TypeScript / Rust / Go / Python 等常见语言。这里改的是
          <strong>用哪个可执行文件、传什么参数</strong>（本机装了对应服务器就能直接用）。 项目内再放{" "}
          <code>.agents/lsp.json</code> 可以再盖一层，跟着仓库走、团队共享。
        </>
      }
    >
      <div className="settings-block" ref={hostRef} onBlur={handleBlur}>
        {/* JSON is code too: it uses the same CodeArea as the "formula
            snippets" (line numbers, line wrapping, search) and not a
            textarea where a bracket can be wrong and the line number is
            invisible. */}
        <CodeArea
          value={text}
          onChange={(value) => {
            setText(value);
            setError(null);
          }}
          height="22vh"
          searchPlaceholder="搜索语言 id 或命令"
        />
        {error ? (
          <div className="settings-error">{error}</div>
        ) : (
          <div className="setting-hint">
            失焦即生效。键名是语言 id（typescript / rust / go / python …）。
          </div>
        )}
      </div>
    </SettingsCard>
  );
}
