import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { breakCountdown, useFocusStore } from "@/focus/store";
import { formatClock, isActive, remainingMs } from "@/focus/timer";

/**
 * Focus chips at the left end of the status bar.
 *
 * One chip per configured duration, each showing nothing but that length: a
 * click starts a stretch of exactly that length. Once started the chips are
 * replaced by one pure status chip and every button is disabled: there is no
 * pause and no early end; the only way to leave before the deadline is the
 * settings page's 「退出当前时段」 with a written reason. The durations
 * themselves live in the settings page, both locks are always fully on.
 *
 * Between two cycles of a focusing hour the plan rests for five minutes; a
 * break chip then counts that down, so the row never goes blank between the
 * blocks. A manual stretch has no break phase of its own.
 */
export function FocusChip() {
  const timer = useFocusStore((s) => s.timer);
  const now = useFocusStore((s) => s.now);
  const schedule = useFocusStore((s) => s.schedule);
  const exitedBlock = useFocusStore((s) => s.exitedBlock);
  const locked = useFocusStore((s) => s.locked);
  const error = useFocusStore((s) => s.error);
  const start = useFocusStore((s) => s.start);

  const active = isActive(timer);
  const clock = active ? formatClock(remainingMs(timer, now)) : "";
  const brk = active ? null : breakCountdown(schedule, exitedBlock, now);
  const breakClock = brk === null ? "" : formatClock(brk.cycleEnd - now);
  // A string, not the block: the effect below must run on a new second, not on
  // every half-second tick that leaves the clock unchanged.
  const breakTitle = brk === null ? "" : `bnote · 休息 ${breakClock}`;

  // The window title follows the countdown: the title bar is overlay +
  // hiddenTitle and invisible most of the time, but the scheduler center and
  // the window menu read NSWindow.title, so during a focus session the
  // remaining time is visible at a glance. It doubles as an external
  // observation point: whether the countdown is really running, without
  // guessing from the status bar.
  useEffect(() => {
    const title = active ? `bnote · 专注 ${clock}` : breakTitle || "bnote";
    try {
      void getCurrentWindow()
        .setTitle(title)
        .catch(() => {});
    } catch {
      // The browser harness has no Tauri window.
    }
  }, [active, clock, breakTitle]);

  return (
    <div className="focus-chip-wrap">
      {active ? (
        <button
          type="button"
          className={`focus-chip running${locked ? " locked" : ""}`}
          disabled
          title="专注进行中:到点才会解锁;提前离开去「设置 → 专注 → 退出当前时段」填写理由"
        >
          <span className="focus-lock" aria-hidden="true">
            🔒
          </span>
          <span className="focus-label">专注中</span>
          <span className="focus-time">{clock}</span>
        </button>
      ) : (
        <>
          {brk && (
            <span
              className="focus-chip rest"
              title="休息中:到点后自动进入下一个专注块(手动开始的专注没有休息)"
            >
              <span className="focus-label">休息</span>
              <span className="focus-time">{breakClock}</span>
            </span>
          )}
          {timer.config.focusDurations.map((minutes) => (
            <button
              key={minutes}
              type="button"
              className={`focus-chip${locked ? " locked" : ""}`}
              title={
                error
                  ? `上一次没有开始:${error}`
                  : `开始 ${minutes} 分钟专注:独占屏幕 + 硬锁,提前离开要去设置页填写理由`
              }
              onClick={() => void start(minutes)}
            >
              <span className="focus-time">{formatClock(minutes * 60_000)}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}
