import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { computerUseApi, type ComputerUseStatus } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { SettingsCard, Row, Toggle } from "./primitives";

const ACCESSIBILITY_PANEL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const SCREEN_RECORDING_PANEL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

function errorText(error: unknown): string {
  return String(error).replace(/^[A-Z_]+:\s*/, "");
}

/**
 * Computer Use settings: one global switch shared by all agent modes, the two
 * macOS permissions it depends on, the system-input opt-in and the app-level
 * grants the approval card remembers.
 */
export function ComputerUseTab() {
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const showToast = useAppStore((s) => s.showToast);

  const refresh = useCallback(async () => {
    try {
      setStatus(await computerUseApi.status());
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const apply = async (pending: Promise<ComputerUseStatus>) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await pending);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const openPermission = async (kind: "accessibility" | "screenRecording") => {
    try {
      setStatus(await computerUseApi.requestPermission(kind));
    } catch (e) {
      setError(errorText(e));
    }
    try {
      await openUrl(kind === "accessibility" ? ACCESSIBILITY_PANEL : SCREEN_RECORDING_PANEL);
    } catch {
      showToast(
        kind === "accessibility"
          ? "打不开系统设置,请手动前往「系统设置 → 隐私与安全性 → 辅助功能」"
          : "打不开系统设置,请手动前往「系统设置 → 隐私与安全性 → 录屏与系统录音」",
      );
    }
  };

  if (!status) {
    return (
      <div className="settings-section">
        <SettingsCard title="电脑操作">
          {error ? (
            <div className="settings-error">{error}</div>
          ) : (
            <div className="setting-hint">读取状态中…</div>
          )}
        </SettingsCard>
      </div>
    );
  }

  return (
    <div className="settings-section">
      <SettingsCard
        title="电脑操作 (Computer Use)"
        desc="让 Agent 观察并操作本机 macOS 应用。默认关闭；仅四种模式的主 Agent 可用，子代理不继承。屏幕内容与截图会发送给当前模型提供方。"
      >
        {status.configError && (
          <div className="settings-error">配置文件无效（已按关闭处理）：{status.configError}</div>
        )}
        <Toggle
          label="启用电脑操作"
          desc="关闭时 Computer 工具不会出现在模型的工具列表中。开启后首次操作某个应用会弹出授权卡片；可以选择仅本会话允许或始终允许。"
          checked={status.enabled}
          disabled={busy}
          onChange={(v) => void apply(computerUseApi.setEnabled(v))}
        />
        <Toggle
          label="允许系统级输入"
          desc="开启后才允许驱动真实鼠标键盘（会抢占光标与焦点）。每次会话首次使用仍会请求确认，且目标应用必须在前台；子代理禁用。"
          checked={status.allowSystemInput}
          disabled={busy || !status.enabled}
          onChange={(v) => void apply(computerUseApi.setAllowSystemInput(v))}
        />
        {error && <div className="settings-error">{error}</div>}
      </SettingsCard>

      <SettingsCard
        title="macOS 权限"
        desc="权限归 bnote.app 所有；授权后回到本页会重新读取状态。"
        actions={
          <button className="link-btn" disabled={busy} onClick={() => void refresh()}>
            刷新状态
          </button>
        }
      >
        <Row
          label="辅助功能"
          desc="读取应用窗口的辅助功能树并执行语义动作（AXPress / AXValue）"
          control={
            status.accessibility ? (
              <span className="setting-value">已授权</span>
            ) : (
              <button className="link-btn" onClick={() => void openPermission("accessibility")}>
                去授权
              </button>
            )
          }
        />
        <Row
          label="屏幕录制"
          desc="通过 ScreenCaptureKit 采集目标窗口截图；缺失时仍可仅用 AX 树"
          control={
            status.screenRecording ? (
              <span className="setting-value">已授权</span>
            ) : (
              <button className="link-btn" onClick={() => void openPermission("screenRecording")}>
                去授权
              </button>
            )
          }
        />
      </SettingsCard>

      <SettingsCard
        title="已记住的应用权限"
        desc="在授权卡片选择「始终允许」的应用会持久保存在 ~/.bnote/computer-use.json;撤销后下次操作会重新询问。"
      >
        {status.apps.length === 0 ? (
          <div className="setting-hint">还没有记住的应用权限。</div>
        ) : (
          status.apps.map((app) => (
            <Row
              key={app.bundleId}
              label={app.name}
              desc={app.bundleId}
              control={
                <span className="setting-inline">
                  <span className="setting-value">
                    {app.decision === "allow" ? "允许" : "禁止"}
                  </span>
                  <button
                    className="link-btn"
                    disabled={busy}
                    onClick={() => void apply(computerUseApi.revokeApp(app.bundleId))}
                  >
                    撤销
                  </button>
                </span>
              }
            />
          ))
        )}
      </SettingsCard>
    </div>
  );
}
