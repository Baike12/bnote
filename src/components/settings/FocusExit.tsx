import { useEffect, useState } from "react";
import { useAppStore } from "@/state/appStore";
import { useFocusStore } from "@/focus/store";
import { checkExitReason, EXIT_REASON_MIN_CHARS, reasonChars } from "@/focus/exit";
import { formatClock, isActive, remainingMs } from "@/focus/timer";
import { inputGuards } from "@/lib/inputGuards";
import { SettingsCard, Row } from "./primitives";

/**
 * Leaving the current block: the only early exit of a focus stretch.
 *
 * There is no key for it on purpose - the way out lives on the settings page,
 * costs a reason of at least twenty characters typed by hand (paste and drop
 * are refused here, the rule itself is in focus/exit.ts) and is appended to
 * `.bnote/focus-exits.jsonl`. It ends this hour only: the next hour starts a
 * new stretch like any other.
 *
 * The reason form unfolds inside the card instead of a modal on top of the
 * settings window: a nested overlay would also answer Escape by closing the
 * whole settings page.
 */
export function FocusExitCard() {
  const timer = useFocusStore((s) => s.timer);
  const now = useFocusStore((s) => s.now);
  const exitCurrent = useFocusStore((s) => s.exitCurrent);
  const showToast = useAppStore((s) => s.showToast);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const active = isActive(timer);
  const clock = active ? formatClock(remainingMs(timer, now)) : "";
  const count = reasonChars(reason).length;

  // The stretch can end on its own while the form is open: the form then has
  // nothing to exit and closes with it.
  useEffect(() => {
    if (!active) setAsking(false);
  }, [active]);

  const close = () => {
    setAsking(false);
    setReason("");
    setMessage("");
  };

  async function submit() {
    if (busy) return;
    const verdict = checkExitReason(reason);
    if (!verdict.ok) {
      setMessage(verdict.message);
      return;
    }
    setBusy(true);
    try {
      const result = await exitCurrent(reason);
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      close();
      showToast("已退出当前时段，下一个小时照常进入专注");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard title="退出当前时段">
      <Row
        label={active ? `本次专注剩余 ${clock}` : "当前没有进行中的专注"}
        desc="退出只结束这一小时，下一个小时照常进入专注。离开要写下理由：不少于 20 个字，不能连续重复同一个字，不支持粘贴。"
        control={
          <button
            className="btn"
            disabled={!active}
            onClick={() => (asking ? close() : setAsking(true))}
          >
            {asking ? "取消" : "退出当前时段"}
          </button>
        }
      />
      {asking && (
        <div className="exit-reason">
          <textarea
            autoFocus
            className="settings-textarea"
            placeholder="为什么这一小时不专注？不少于 20 个字，不能连续重复同一个字"
            value={reason}
            data-ime-chinese="true"
            onChange={(e) => {
              setReason(e.target.value);
              setMessage("");
            }}
            onPaste={(e) => e.preventDefault()}
            onDrop={(e) => e.preventDefault()}
            {...inputGuards}
          />
          <div className="exit-reason-row">
            <span className="exit-reason-count">
              {count} / {EXIT_REASON_MIN_CHARS} 字（不计空格，不支持粘贴）
            </span>
            <span className="exit-reason-actions">
              <button className="btn" onClick={close}>
                取消
              </button>
              <button className="btn primary" disabled={busy} onClick={() => void submit()}>
                确认退出
              </button>
            </span>
          </div>
          {message && <div className="settings-error">{message}</div>}
        </div>
      )}
      <div className="setting-hint">
        退出理由会追加到 vault 的 .bnote/focus-exits.jsonl，没有快捷键能跳过这一步。
      </div>
    </SettingsCard>
  );
}
