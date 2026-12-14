import { useEffect, useState } from "react";
import { useAppStore } from "@/state/appStore";
import { useFocusStore } from "@/focus/store";
import {
  DEFAULT_EXIT_QUOTA,
  EXIT_REASON_MIN_CHARS,
  MAX_EXIT_QUOTA,
  OVER_QUOTA_EXIT_CHARS,
  dayAfter,
  exitAllowance,
  reasonChars,
} from "@/focus/exit";
import { dayDate, dayKey } from "@/focus/schedule";
import { formatClock, isActive, remainingMs } from "@/focus/timer";
import { inputGuards } from "@/lib/inputGuards";
import { MinutesInput } from "@/components/focus/MinutesInput";
import { SettingsCard, Row } from "./primitives";

/**
 * Leaving the current block: the only early exit of a focus stretch.
 *
 * There is no key for it on purpose - the way out lives on the settings page,
 * costs a reason typed by hand (paste and drop are refused here, the rules
 * themselves are in focus/exit.ts) and is appended to
 * `~/.bnote/focus-exits.jsonl`. The price grows with how often the day is left
 * early: the first few exits cost twenty Chinese characters, and every exit
 * past the day's quota doubles it (200, 400, 800 …). Moving an hour to rest on
 * the focus plan is the other way out and spends the same budget under the same
 * text rule (see FocusSchedule). The quota can be raised for tomorrow only - a
 * looser day expires by itself instead of becoming the new normal. It ends this
 * hour only: the next hour starts a new stretch like any other.
 *
 * The reason form unfolds inside the card instead of a modal on top of the
 * settings window: a nested overlay would also answer Escape by closing the
 * whole settings page.
 */
export function FocusExitCard() {
  const timer = useFocusStore((s) => s.timer);
  const now = useFocusStore((s) => s.now);
  const ledger = useFocusStore((s) => s.exitLedger);
  const quota = useFocusStore((s) => s.exitQuota);
  const exitCurrent = useFocusStore((s) => s.exitCurrent);
  const setTomorrowQuota = useFocusStore((s) => s.setTomorrowQuota);
  const showToast = useAppStore((s) => s.showToast);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // The allowance is per local day, and the settings window can stay open
  // across midnight: the date follows the wall clock instead of the store's
  // countdown tick, which is only alive while a stretch runs.
  const [today, setToday] = useState(() => dayKey(new Date()));
  useEffect(() => {
    const handle = setInterval(() => setToday(dayKey(new Date())), 60_000);
    return () => clearInterval(handle);
  }, []);

  const allowance = exitAllowance(ledger, quota, today);
  const tomorrow = dayAfter(dayDate(today) ?? new Date(), 1);
  const tomorrowQuota = quota !== null && quota.day === tomorrow ? quota.limit : DEFAULT_EXIT_QUOTA;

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
    setBusy(true);
    try {
      // The store is the single judge of the price: it reads the allowance at
      // the moment of the exit, so a day that rolled over mid-typing cannot be
      // judged by the number this form was rendered with.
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

  // The ledger counts both ways out of the contract - an exit and an hour
  // moved to rest on the focus plan - so the number is named after the budget,
  // not after exits alone.
  const priceText =
    allowance.remaining > 0
      ? `今天已用掉 ${allowance.used} 次额度，还剩 ${allowance.remaining} 次每次 ${EXIT_REASON_MIN_CHARS} 字`
      : `今天已用掉 ${allowance.used} 次额度，再退出要 ${allowance.required} 个字`;

  return (
    <SettingsCard title="退出当前时段">
      <Row
        label="明日退出次数"
        desc={`额度以内每次只花 ${EXIT_REASON_MIN_CHARS} 个字；用完以后每退出一次字数翻倍（${OVER_QUOTA_EXIT_CHARS}、400、800…）。把专注计划里的某小时改为不专注也花这个额度。这里改的额度只对明天生效，后天自动回到 ${DEFAULT_EXIT_QUOTA} 次，今天不受影响。`}
        control={
          <div className="setting-quota">
            <MinutesInput
              className="settings-input mono"
              value={tomorrowQuota}
              min={0}
              max={MAX_EXIT_QUOTA}
              onChange={setTomorrowQuota}
            />
            <span className="setting-value">
              {quota !== null && quota.day === tomorrow
                ? `明天 ${tomorrowQuota} 次，后天回到 ${DEFAULT_EXIT_QUOTA} 次`
                : `明天 ${DEFAULT_EXIT_QUOTA} 次（默认）`}
            </span>
          </div>
        }
      />
      <Row
        label={active ? `本次专注剩余 ${clock}` : "当前没有进行中的专注"}
        desc={`${priceText}。退出只结束这一小时，下一个小时照常进入专注。`}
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
            placeholder={`为什么这一小时不专注？至少 ${allowance.required} 个字（只算中文），相邻的字不能重复`}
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
              {count} / {allowance.required} 字 · 英文可以写但不计数 · 相邻的字不能重复 · 不支持粘贴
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
        退出理由会追加到 ~/.bnote/focus-exits.jsonl，没有快捷键能跳过这一步。
      </div>
    </SettingsCard>
  );
}
