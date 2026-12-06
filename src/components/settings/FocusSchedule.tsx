import { Fragment, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/state/appStore";
import { useFocusStore } from "@/focus/store";
import {
  BLOCK_BREAK_MINUTES,
  BLOCK_FOCUS_MINUTES,
  CYCLES_PER_HOUR,
  CYCLE_MINUTES,
  HOURS_PER_DAY,
  dayDate,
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
 *
 * Hovering a cell shows the hour's two pomodoro cycles at once. The tooltip is
 * drawn by this component instead of the native `title`: the browser waits
 * about a second before showing a title, and the cell is far too small to read
 * a time range from without one.
 */

type CellState = "empty" | "draft" | "saved" | "removing";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** "今天" / "明天" plus the date and the weekday, from the grid's own keys. */
function dayMeta(day: DayKey, today: DayKey): { name: string; date: string } {
  const [, month, date] = day.split("-").map(Number);
  const at = dayDate(day);
  const weekday = at === null ? "" : ` · ${WEEKDAYS[at.getDay()]}`;
  return { name: day === today ? "今天" : "明天", date: `${pad2(month)}/${pad2(date)}${weekday}` };
}

/** "12:25" from minutes since midnight; 23:55 + 5 reads as "24:00". */
function clockOf(totalMinutes: number): string {
  return `${pad2(Math.floor(totalMinutes / 60))}:${pad2(totalMinutes % 60)}`;
}

/** The hour's focus windows: "12:00–12:25 · 12:30–12:55". */
function focusRanges(hour: number): string {
  const ranges: string[] = [];
  for (let cycle = 0; cycle < CYCLES_PER_HOUR; cycle++) {
    const start = hour * 60 + cycle * CYCLE_MINUTES;
    ranges.push(`${clockOf(start)}–${clockOf(start + BLOCK_FOCUS_MINUTES)}`);
  }
  return ranges.join(" · ");
}

/** The breaks between them: "12:25–12:30 · 12:55–13:00". */
function breakRanges(hour: number): string {
  const ranges: string[] = [];
  for (let cycle = 0; cycle < CYCLES_PER_HOUR; cycle++) {
    const start = hour * 60 + cycle * CYCLE_MINUTES + BLOCK_FOCUS_MINUTES;
    ranges.push(`${clockOf(start)}–${clockOf(start + BLOCK_BREAK_MINUTES)}`);
  }
  return ranges.join(" · ");
}

/** What the tooltip's footer says about the cell's three-way state. */
function stateHint(state: CellState): string {
  if (state === "draft") return "不专注（待保存）· 再点一下取消";
  if (state === "saved") return "不专注（已保存）· 再点一下取消";
  if (state === "removing") return "取消这个不专注时段 · 保存后生效";
  return "专注（默认）· 点一下改为不专注";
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

/** The hovered cell: where the tooltip sits (grid coordinates) and which cell. */
interface HoveredCell {
  day: DayKey;
  hour: number;
  left: number;
  top: number;
}

export function FocusScheduleCard() {
  const schedule = useFocusStore((s) => s.schedule);
  const saveSchedule = useFocusStore((s) => s.saveSchedule);
  const [now, setNow] = useState(() => new Date());
  const days = windowDays(now);
  const today = days[0];
  const [draft, setDraft] = useState(() => selectionOf(schedule, days));
  const gridRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoveredCell | null>(null);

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

  /** The saved / drafted state of one hour. */
  function cellState(day: DayKey, hour: number): { drafted: boolean; state: CellState } {
    const saved = schedule.rest[day]?.includes(hour) ?? false;
    const drafted = draft[day]?.has(hour) ?? false;
    const state: CellState = drafted ? (saved ? "saved" : "draft") : saved ? "removing" : "empty";
    return { drafted, state };
  }

  function toggleCell(cell: GridCell) {
    setDraft((prev) => {
      const hours = new Set(prev[cell.day] ?? []);
      if (hours.has(cell.hour)) hours.delete(cell.hour);
      else hours.add(cell.hour);
      return { ...prev, [cell.day]: hours };
    });
  }

  /**
   * Show the tooltip above the cell at once. `left` is clamped to half its
   * widest line so the box never leaves the grid (an overflowing box would
   * give the settings column a horizontal scrollbar).
   */
  function showCell(target: HTMLElement, day: DayKey, hour: number) {
    const grid = gridRef.current;
    if (!grid) return;
    const cell = target.getBoundingClientRect();
    const box = grid.getBoundingClientRect();
    const half = 112;
    const center = cell.left - box.left + cell.width / 2;
    setHover({
      day,
      hour,
      left: Math.min(Math.max(center, half), Math.max(half, box.width - half)),
      top: cell.top - box.top,
    });
  }

  const hovered =
    hover === null
      ? null
      : { ...hover, ...dayMeta(hover.day, today), ...cellState(hover.day, hover.hour) };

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
      desc={`默认全天专注。点亮的小时不专注（今天和明天两行）；每格 1 小时，含两个 ${BLOCK_FOCUS_MINUTES} 分钟专注 + ${BLOCK_BREAK_MINUTES} 分钟休息的循环。`}
      actions={
        <button className="btn primary" disabled={!dirty} onClick={save}>
          保存
        </button>
      }
    >
      <div className="settings-block focus-schedule">
        <div className="focus-schedule-toolbar">
          <span className="focus-schedule-count">
            {dirty ? (
              "有未保存的修改，点「保存」后生效"
            ) : (
              <>
                当前共 <strong>{restCount}</strong> 个不专注时段，其余时间自动专注
              </>
            )}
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

        <div
          className="focus-schedule-grid"
          ref={gridRef}
          onDragStart={(e) => e.preventDefault()}
          onMouseLeave={() => setHover(null)}
        >
          <span />
          {Array.from({ length: HOURS_PER_DAY }, (_, hour) => (
            <span className="focus-schedule-hour" key={`hour-${hour}`}>
              {hour % 3 === 0 ? pad2(hour) : ""}
            </span>
          ))}
          {days.map((day) => {
            const meta = dayMeta(day, today);
            return (
              <Fragment key={day}>
                <span className="focus-schedule-day">
                  <span className="focus-schedule-day-name">{meta.name}</span>
                  <span className="focus-schedule-day-date">{meta.date}</span>
                </span>
                {Array.from({ length: HOURS_PER_DAY }, (_, hour) => {
                  const { drafted, state } = cellState(day, hour);
                  // A rest hour that the draft drops keeps the outline only: it
                  // will be cancelled when this selection is saved.
                  const tone =
                    state === "empty" ? "" : state === "removing" ? " preview" : ` ${state}`;
                  return (
                    <button
                      key={`${day}:${hour}`}
                      type="button"
                      className={`focus-schedule-cell${tone}${
                        day === today && hour === now.getHours() ? " now" : ""
                      }`}
                      data-day={day}
                      data-hour={hour}
                      data-state={state}
                      aria-pressed={drafted}
                      aria-label={`${meta.name} ${meta.date} ${pad2(hour)} 点，${
                        drafted ? "不专注" : "专注（默认）"
                      }，点一下${drafted ? "取消" : "改为不专注"}`}
                      onMouseEnter={(e) => showCell(e.currentTarget, day, hour)}
                      onFocus={(e) => showCell(e.currentTarget, day, hour)}
                      onBlur={() => setHover(null)}
                      onClick={() => toggleCell({ day, hour })}
                    />
                  );
                })}
              </Fragment>
            );
          })}
          {hovered && (
            <div
              className="focus-schedule-tip"
              role="tooltip"
              style={{ left: hovered.left, top: hovered.top }}
            >
              <div className="focus-schedule-tip-head">
                {hovered.name} {hovered.date} · {pad2(hovered.hour)} 点
              </div>
              {hovered.drafted ? (
                <div className="focus-schedule-tip-row rest">
                  <span>不专注</span>
                  <span>这一小时不开始专注</span>
                </div>
              ) : (
                <>
                  <div className="focus-schedule-tip-row">
                    <span>专注</span>
                    <span>{focusRanges(hovered.hour)}</span>
                  </div>
                  <div className="focus-schedule-tip-row rest">
                    <span>休息</span>
                    <span>{breakRanges(hovered.hour)}</span>
                  </div>
                </>
              )}
              <div className="focus-schedule-tip-foot">{stateHint(hovered.state)}</div>
            </div>
          )}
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

        <p className="focus-schedule-note">
          保存后每个没点亮的小时自动进入专注：以 {BLOCK_FOCUS_MINUTES} 分钟为一个专注块，随后休息{" "}
          {BLOCK_BREAK_MINUTES} 分钟，每小时两个循环。专注时独占屏幕 + 硬锁，休息时解锁。计划只在
          bnote 运行时生效；到点时若已有专注在进行，这一轮不会重复开始。
        </p>
      </div>
    </SettingsCard>
  );
}
