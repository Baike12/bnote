import { useAppStore } from "@/state/appStore";
import { inputGuards } from "@/lib/inputGuards";
import { openVault, pickVaultDialog } from "@/app/actions";
import { MAX_PAGE_STEP, MIN_PAGE_STEP, normalizePageStep } from "@/study/reading";
import {
  MAX_TYPEWRITER_POSITION,
  MIN_TYPEWRITER_POSITION,
  normalizeTypewriterPosition,
} from "@/editor/typewriterPosition";
import {
  DRAWING_DEFAULT_HEIGHT,
  DRAWING_DEFAULT_WIDTH,
  DRAWING_MIN_HEIGHT,
  DRAWING_MIN_WIDTH,
} from "@/app/drawingWindow";
import { SettingsCard, Row, RangeControl, Toggle } from "./primitives";

export function GeneralTab() {
  const vaultPath = useAppStore((s) => s.vaultPath);
  const vaultName = useAppStore((s) => s.vaultName);
  const settings = useAppStore((s) => s.settings);
  const patch = useAppStore((s) => s.patchSettings);
  return (
    <div className="settings-section">
      <SettingsCard title="仓库">
        <Row
          label="当前仓库"
          desc={vaultPath ?? "未打开"}
          control={
            <button className="btn" onClick={() => void openVaultFlow()}>
              打开其他仓库
            </button>
          }
        />
        <Row label="仓库名" control={<span className="setting-value">{vaultName}</span>} />
      </SettingsCard>
      <SettingsCard title="外观">
        <Row
          label="主题"
          desc="深色 / 浅色整套界面配色（含编辑器语法高亮），立即生效"
          control={
            <>
              <button
                className={`chip${settings.theme === "dark" ? " active" : ""}`}
                onClick={() => patch({ theme: "dark" })}
              >
                深色
              </button>
              <button
                className={`chip${settings.theme === "light" ? " active" : ""}`}
                onClick={() => patch({ theme: "light" })}
              >
                浅色
              </button>
            </>
          }
        />
      </SettingsCard>
      <SettingsCard title="片段引擎">
        <Toggle
          label="启用 LaTeX 片段"
          desc="输入触发串后按 Tab 展开（如 // → \\frac{}{}），或使用 A 选项的自动片段"
          checked={settings.snippets}
          onChange={(v) => patch({ snippets: v })}
        />
      </SettingsCard>
      <p className="setting-hint">
        试试在公式里输入 <code>aa</code>、<code>sr</code>、<code>{"//"}</code>（自动展开），或{" "}
        <code>dm</code>、<code>beg</code>、<code>al</code> + Tab。
      </p>
    </div>
  );
}

async function openVaultFlow() {
  const path = await pickVaultDialog();
  if (path) await openVault(path);
}

export function EditorTab() {
  const settings = useAppStore((s) => s.settings);
  const patch = useAppStore((s) => s.patchSettings);
  const positionPercent = Math.round(
    normalizeTypewriterPosition(settings.typewriterPosition) * 100,
  );
  return (
    <div className="settings-section">
      <SettingsCard title="编辑行为">
        <Toggle
          label="实时渲染（Live Preview）"
          desc="标题、粗体、公式、代码块等在非编辑区域直接渲染；当前行保持源码"
          checked={settings.livePreview}
          onChange={(v) => patch({ livePreview: v })}
        />
        <Toggle
          label="公式实时预览"
          desc="光标在块公式（$$…$$）内编辑时，保留源码并在下方实时显示渲染结果；行内公式编辑时只显示源码"
          checked={settings.mathPreview}
          onChange={(v) => patch({ mathPreview: v })}
        />
        <Toggle
          label="自动保存"
          desc="停止输入约 0.8 秒后自动保存（Cmd+S 始终可用）"
          checked={settings.autoSave}
          onChange={(v) => patch({ autoSave: v })}
        />
        <Toggle
          label="标题自动编号"
          desc="用 ⌘1–⌘6 设置标题时自动按层级编号（1 / 1.1 / 1.1.2），并重排全文已有编号；日记文件不受这里影响，它在「日记」页有自己的开关"
          checked={settings.autoNumberHeadings}
          onChange={(v) => patch({ autoNumberHeadings: v })}
        />
        <Toggle
          label="打字机模式"
          desc="光标所在行始终停在屏幕的固定高度（下方可调）"
          checked={settings.typewriter}
          onChange={(v) => patch({ typewriter: v })}
        />
        <Row
          label="打字机位置"
          desc={`光标行停在屏幕高度的 ${positionPercent}%：50% 垂直居中，越小越靠上（下方留出更多待读内容），越大越靠下。上方留白与下方留白互补，首行和末行也停在同一个高度。`}
          control={
            <RangeControl
              value={positionPercent}
              min={Math.round(MIN_TYPEWRITER_POSITION * 100)}
              max={Math.round(MAX_TYPEWRITER_POSITION * 100)}
              step={1}
              onChange={(v) => patch({ typewriterPosition: v / 100 })}
              format={(v) => `${v}%`}
            />
          }
        />
        <Toggle
          label="Vim 模式"
          desc="原生 vim 键位 + vimrc 配置（见 Vim 标签页）"
          checked={settings.vim}
          onChange={(v) => patch({ vim: v })}
        />
        <Row
          label="代码块语言"
          desc="「插入代码块」（默认 ⌘⇧C）在开栏预填的语言标识，如 ts、python；留空则插入不带语言的代码块"
          control={
            <input
              className="settings-input"
              value={settings.codeBlockLang}
              onChange={(e) => patch({ codeBlockLang: e.target.value })}
              placeholder="ts"
              {...inputGuards}
            />
          }
        />
      </SettingsCard>
      <SettingsCard title="字号">
        <Row
          label="编辑区字号"
          desc="笔记正文的字号；代码区、JSON 编辑区和终端在「代码区」页单独设置"
          control={
            <RangeControl
              value={settings.fontSize}
              min={12}
              max={28}
              onChange={(v) => patch({ fontSize: v })}
              format={(v) => `${v}px`}
            />
          }
        />
      </SettingsCard>
      <SettingsCard
        title="画布窗口"
        desc="⌘D 打开的 Excalidraw 画布是一个浮窗：拖标题栏移动，拖边缘或四角调整大小，松手即记住。这里设置的是它打开时的默认大小；屏幕放不下时按屏幕缩小显示，不会改掉这个值。"
        actions={
          <button
            className="btn"
            onClick={() =>
              patch({ drawingWidth: DRAWING_DEFAULT_WIDTH, drawingHeight: DRAWING_DEFAULT_HEIGHT })
            }
          >
            恢复默认大小
          </button>
        }
      >
        <Row
          label="默认宽度"
          desc={`${DRAWING_MIN_WIDTH}px 起，屏幕放不下时按屏幕缩小显示`}
          control={
            <RangeControl
              value={settings.drawingWidth}
              min={DRAWING_MIN_WIDTH}
              max={2400}
              step={20}
              onChange={(v) => patch({ drawingWidth: v })}
              format={(v) => `${v}px`}
            />
          }
        />
        <Row
          label="默认高度"
          desc={`${DRAWING_MIN_HEIGHT}px 起，屏幕放不下时按屏幕缩小显示`}
          control={
            <RangeControl
              value={settings.drawingHeight}
              min={DRAWING_MIN_HEIGHT}
              max={1600}
              step={20}
              onChange={(v) => patch({ drawingHeight: v })}
              format={(v) => `${v}px`}
            />
          }
        />
      </SettingsCard>
    </div>
  );
}

export function ReadingTab() {
  const step = normalizePageStep(useAppStore((s) => s.settings.studyPageStep));
  const patch = useAppStore((s) => s.patchSettings);
  const percent = Math.round(step * 100);
  return (
    <div className="settings-section">
      <SettingsCard title="读阴影与翻页">
        <Row
          label="每次翻页的步长"
          desc={`PageUp / PageDown 及绑定的快捷键，每次移动可见高度的 ${percent}%（默认 50%：翻页后上一屏的下半部分停在屏幕中央，新内容从下半屏进入）。上方压暗的已读区同时取余下的 ${100 - percent}%——PDF、网页与 Agent 面板共用这一个值。`}
          control={
            <RangeControl
              value={percent}
              min={Math.round(MIN_PAGE_STEP * 100)}
              max={Math.round(MAX_PAGE_STEP * 100)}
              step={5}
              onChange={(v) => patch({ studyPageStep: v / 100 })}
              format={(v) => `${v}%`}
            />
          }
        />
      </SettingsCard>
      <p className="setting-hint">
        阴影边界以上是已经读过的内容（占可见高度的 {100 - percent}
        %），压暗后向边界渐隐，不画分界线，
        两端保留阴影的圆角尖；边界以下是刚进入或即将翻入的新内容（占 {percent}%）。 学习模式的 PDF
        与网页、Agent 面板共用同一条阴影线和同一个翻页步长。
        两层只做视觉分区，不影响选中、批注和点击； 翻页落点会在 2%
        视口内微调，避免边界切在文字行中间。
      </p>
    </div>
  );
}
