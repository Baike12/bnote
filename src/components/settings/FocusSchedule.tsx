import { Fragment, useEffect, useState } from "react";
import { useAppStore } from "@/state/appStore";
import { useFocusStore } from "@/focus/store";
import {
  BLOCK_BREAK_MINUTES,
  BLOCK_FOCUS_MINUTES,
  HOURS_PER_DAY,
  windowDays,
  type DayKey,
  type FocusSchedule,
  type GridCell,
} from "@/focus/schedule";
import { SettingsCard } from "./primitives";

/**
 * The focus exceptions of today and tomorrow: two rows of 24 hourly cells, and
 * an unmarked cell focuses.
 *
 * The grid edits a **draft** seeded from the saved plan; the Save button writes
 * both visible days as one selection, and that is also the way a rest hour is
 * cancelled (a selection without it). A click toggles exactly one hour - there
 * is no drag selection, so a mistake can never spread over a rectangle.
 */

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** "今天 11/29" / "明天 11/30"; keys come from `windowDays`, so the split is safe. */
function dayLabel(day: DayKey, today: DayKey): string {
  const [, month, date] = day.split("-").map(Number);
  const prefix = day === today ? "今天" : "明天";
  return `${prefix} ${pad2(month)}/${pad2(date)}`;
}

/** The saved selection of the visible days, as the draft's initial value. */
function selectionOf(
  schedule: FocusSchedule,
  days: readonly DayKey[],
): Record<DayKey, Set<number>> {
  const draft: Record<DayKey, Set<number>> = {};
  for (const day of days) draft[day] = new Set(schedule.rest[day] ?? []);
  return draft;
}

/** Whether the draft differs from the saved plan on any visible day. */
function isDirty(
  schedule: FocusSchedule,
  days: readonly DayKey[],
  draft: Record<DayKey, Set<number>>,
): boolean {
  return days.some((day) => {
    const saved = schedule.rest[day] ?? [];
    const hours = draft[day] ?? new Set<number>();
    return saved.length !== hours.size || saved.some((hour) => !hours.has(hour));
  });
}

export function FocusScheduleCard() {
  const schedule = useFocusStore((s) => s.schedule);
  const saveSchedule = useFocusStore((s) => s.saveSchedule);
  const [now, setNow] = useState(() => new Date());
  const days = windowDays(now);
  const today = days[0];
  const [draft, setDraft] = useState(() => selectionOf(schedule, days));

  // The settings modal can be left open across midnight: both the rows and the
  // draft keyed on yesterday would be stale, so the window rolls and the draft
  // follows the saved plan of the new day.
  useEffect(() => {
    const handle = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(handle);
  }, []);

  // The draft mirrors the saved plan after every save (and after midnight).
  useEffect(() => {
    setDraft(selectionOf(schedule, windowDays(new Date())));
  }, [schedule, today]);

  const dirty = isDirty(schedule, days, draft);
  const restCount = days.reduce((sum, day) => sum + (draft[day]?.size ?? 0), 0);

  function toggleCell(cell: GridCell) {
    setDraft((prev) => {
      const hours = new Set(prev[cell.day] ?? []);
      if (hours.has(cell.hour)) hours.delete(cell.hour);
      else hours.add(cell.hour);
      return { ...prev, [cell.day]: hours };
    });
  }

  function save() {
    const cells: GridCell[] = [];
    for (const [day, hours] of Object.entries(draft)) {
      for (const hour of hours) cells.push({ day, hour });
    }
    const saved = saveSchedule(days, cells);
    useAppStore
      .getState()
      .showToast(saved > 0 ? `已保存 ${saved} 个不专注时段` : "已保存：今天和明天全天专注");
  }

  return (
    <SettingsCard
      title="专注计划"
      desc={`默认全天专注。点亮的小时不专注（今天和明天两行）；每格 1 小时，前 ${BLOCK_FOCUS_MINUTES} 分钟专注，后 ${BLOCK_BREAK_MINUTES} 分钟解锁。`}
      actions={
        <button className="btn primary" disabled={!dirty} onClick={save}>
          保存
        </button>
      }
    >
      <div className="settings-block focus-schedule">
        <div className="focus-schedule-toolbar">
          <span className="focus-schedule-count">
            {dirty
              ? `有未保存的修改，点「保存」后生效`
              : `当前共 ${restCount} 个不专注时段，其余时间自动专注`}
          </span>
          {dirty && (
            <button
              type="button"
              className="link-btn"
              onClick={() => setDraft(selectionOf(schedule, days))}
            >
              撤销修改
            </button>
          )}
        </div>

        <div className="focus-schedule-grid" onDragStart={(e) => e.preventDefault()}>
          <span />
          {Array.from({ length: HOURS_PER_DAY }, (_, hour) => (
            <span className="focus-schedule-hour" key={`hour-${hour}`}>
              {hour % 3 === 0 ? pad2(hour) : ""}
            </span>
          ))}
          {days.map((day) => (
            <Fragment key={day}>
              <span className="focus-schedule-day">{dayLabel(day, today)}</span>
              {Array.from({ length: HOURS_PER_DAY }, (_, hour) => {
                const saved = schedule.rest[day]?.includes(hour) ?? false;
                const drafted = draft[day]?.has(hour) ?? false;
                const state = drafted ? (saved ? "saved" : "draft") : saved ? "removing" : "empty";
                // A rest hour that the draft drops keeps the outline only: it
                // will be cancelled when this selection is saved.
                const tone =
                  state === "empty" ? "" : state === "removing" ? " preview" : ` ${state}`;
                return (
                  <button
                    key={`${day}:${hour}`}
                    type="button"
                    className={`focus-schedule-cell${tone}`}
                    data-day={day}
                    data-hour={hour}
                    data-state={state}
                    aria-pressed={drafted}
                    aria-label={`${day} ${pad2(hour)}:00 到 ${pad2(hour)}:${BLOCK_FOCUS_MINUTES} ${
                      drafted ? "不专注" : "专注（默认）"
                    }`}
                    title={`${day} ${pad2(hour)}:00–${pad2(hour)}:${BLOCK_FOCUS_MINUTES} · ${
                      drafted
                        ? saved
                          ? "不专注（已保存）"
                          : "不专注（待保存）"
                        : "默认专注，点一下改为不专注"
                    }`}
                    onClick={() => toggleCell({ day, hour })}
                  />
                );
              })}
            </Fragment>
          ))}
        </div>

        <div className="focus-schedule-legend">
          <span className="focus-schedule-legend-item">
            <span className="focus-schedule-swatch" />
            专注（默认）
          </span>
          <span className="focus-schedule-legend-item">
            <span className="focus-schedule-swatch draft" />
            不专注 · 待保存
          </span>
          <span className="focus-schedule-legend-item">
            <span className="focus-schedule-swatch saved" />
            不专注 · 已保存
          </span>
        </div>

        <p className="setting-hint">
          保存后每个没点亮的小时自动进入专注：前 50 分钟独占屏幕 + 硬锁，随后解锁 10
          分钟，下一个小时继续。计划只在 bnote
          运行时生效；到点时若已有专注在进行，这一小时不会重复开始。
        </p>
      </div>
    </SettingsCard>
  );
}
