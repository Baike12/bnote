import { Fragment, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/state/appStore";
import { useFocusStore } from "@/focus/store";
import { exitAllowance, reasonChars } from "@/focus/exit";
import {
  BLOCK_BREAK_MINUTES,
  BLOCK_FOCUS_MINUTES,
  CYCLES_PER_HOUR,
  CYCLE_MINUTES,
  HOURS_PER_DAY,
  dayDate,
  windowDays,
  type DayKey,
  type GridCell,
} from "@/focus/schedule";
import { inputGuards } from "@/lib/inputGuards";
import { SettingsCard } from "./primitives";

/**
 * The focus exceptions of today and tomorrow: two rows of 24 hourly cells, and
 * an unmarked cell focuses.
 *
 * A rest hour is one of the two ways out of the focus contract (the other is
 * `exitCurrent`), so the plan is not free to edit: clicking a focused hour
 * asks for the same written reason an early exit costs, out of the same daily
 * budget, and writes exactly that one hour. One click changes one cell - a
 * selection of several hours would be a batch discount. Taking a rest hour
 * back only adds focus, so it needs no reason and happens at once.
 *
 * Hovering a cell shows the hour's focus and break windows at once. The
 * tooltip is drawn by this component instead of the native `title`: the
 * browser waits about a second before showing a title, and the cell is far
 * too small to read a time range from without one.
 */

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

/** "今天 12 点" - how the card and the toast name one cell. */
function cellName(cell: GridCell, today: DayKey): string {
  return `${dayMeta(cell.day, today).name} ${pad2(cell.hour)} 点`;
}

/** "12:50" from minutes since midnight; 23:50 + 10 reads as "24:00". */
function clockOf(totalMinutes: number): string {
  return `${pad2(Math.floor(totalMinutes / 60))}:${pad2(totalMinutes % 60)}`;
}

/** The hour's focus windows: "12:00–12:50". */
function focusRanges(hour: number): string {
  const ranges: string[] = [];
  for (let cycle = 0; cycle < CYCLES_PER_HOUR; cycle++) {
    const start = hour * 60 + cycle * CYCLE_MINUTES;
    ranges.push(`${clockOf(start)}–${clockOf(start + BLOCK_FOCUS_MINUTES)}`);
  }
  return ranges.join(" · ");
}

/** The breaks after them: "12:50–13:00". */
function breakRanges(hour: number): string {
  const ranges: string[] = [];
  for (let cycle = 0; cycle < CYCLES_PER_HOUR; cycle++) {
    const start = hour * 60 + cycle * CYCLE_MINUTES + BLOCK_FOCUS_MINUTES;
    ranges.push(`${clockOf(start)}–${clockOf(start + BLOCK_BREAK_MINUTES)}`);
  }
  return ranges.join(" · ");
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
  const ledger = useFocusStore((s) => s.exitLedger);
  const quota = useFocusStore((s) => s.exitQuota);
  const restHour = useFocusStore((s) => s.restHour);
  const focusHour = useFocusStore((s) => s.focusHour);
  const showToast = useAppStore((s) => s.showToast);
  const [now, setNow] = useState(() => new Date());
  const days = windowDays(now);
  const today = days[0];
  const [ask, setAsk] = useState<GridCell | null>(null);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoveredCell | null>(null);

  // The settings modal can be left open across midnight: both the rows and the
  // price of the next rest hour are per local day, so the wall clock is read
  // once a minute instead of taken at mount.
  useEffect(() => {
    const handle = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(handle);
  }, []);

  // The store is the judge of the price at submit; this copy is for the
  // counter under the textarea and follows the same allowance.
  const allowance = exitAllowance(ledger, quota, today);
  const count = reasonChars(reason).length;
  const restCount = days.reduce((sum, day) => sum + (schedule.rest[day]?.length ?? 0), 0);

  /** One cell's state: a rest hour, or a focusing hour. */
  function isRest(day: DayKey, hour: number): boolean {
    return schedule.rest[day]?.includes(hour) ?? false;
  }

  function closeForm() {
    setAsk(null);
    setReason("");
    setMessage("");
  }

  /**
   * A click is the whole edit: a rest hour goes back to focus at once, a
   * focusing hour opens the reason form and is written only when that form is
   * submitted.
   */
  function clickCell(day: DayKey, hour: number) {
    if (isRest(day, hour)) {
      focusHour({ day, hour });
      if (ask?.day === day && ask.hour === hour) closeForm();
      return;
    }
    setReason("");
    setMessage("");
    setAsk({ day, hour });
  }

  async function submit() {
    if (!ask || busy) return;
    setBusy(true);
    try {
      // The price is read again by the store: a day that rolled over while the
      // text was being typed is judged by the day of the submit, not by the
      // number this form was rendered with.
      const result = await restHour(ask, reason);
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      const name = cellName(ask, today);
      closeForm();
      showToast(`已把${name}改为不专注`);
    } finally {
      setBusy(false);
    }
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

  const hovered = hover === null ? null : { ...hover, ...dayMeta(hover.day, today) };

  return (
    <SettingsCard
      title="专注计划"
      desc={`默认全天专注。点亮的小时不专注（今天和明天两行）；每格 1 小时，前 ${BLOCK_FOCUS_MINUTES} 分钟专注，后 ${BLOCK_BREAK_MINUTES} 分钟休息。`}
    >
      <div className="settings-block focus-schedule">
        <div className="focus-schedule-toolbar">
          <span className="focus-schedule-count">
            当前共 <strong>{restCount}</strong> 个不专注时段，其余时间自动专注
          </span>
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
                  const rest = isRest(day, hour);
                  return (
                    <button
                      key={`${day}:${hour}`}
                      type="button"
                      className={`focus-schedule-cell${rest ? " saved" : ""}${
                        day === today && hour === now.getHours() ? " now" : ""
                      }`}
                      data-day={day}
                      data-hour={hour}
                      data-state={rest ? "rest" : "focus"}
                      aria-pressed={rest}
                      aria-label={`${meta.name} ${meta.date} ${pad2(hour)} 点，${
                        rest ? "不专注，点一下改回专注" : "专注（默认），点一下改为不专注"
                      }`}
                      onMouseEnter={(e) => showCell(e.currentTarget, day, hour)}
                      onFocus={(e) => showCell(e.currentTarget, day, hour)}
                      onBlur={() => setHover(null)}
                      onClick={() => clickCell(day, hour)}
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
              {isRest(hovered.day, hovered.hour) ? (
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
              <div className="focus-schedule-tip-foot">
                {isRest(hovered.day, hovered.hour)
                  ? "点一下改回专注 · 不需要理由"
                  : "点一下改为不专注 · 要写理由"}
              </div>
            </div>
          )}
        </div>

        <div className="focus-schedule-legend">
          <span className="focus-schedule-legend-item">
            <span className="focus-schedule-swatch" />
            专注（默认）
          </span>
          <span className="focus-schedule-legend-item">
            <span className="focus-schedule-swatch saved" />
            不专注（已保存）
          </span>
        </div>

        {ask && (
          <div className="exit-reason">
            <textarea
              autoFocus
              className="settings-textarea"
              placeholder={`为什么${cellName(ask, today)}不专注？至少 ${allowance.required} 个字（只算中文），相邻的字不能重复`}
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
                {count} / {allowance.required} 字 · 英文可以写但不计数 · 相邻的字不能重复 ·
                不支持粘贴
              </span>
              <span className="exit-reason-actions">
                <button className="btn" onClick={closeForm}>
                  取消
                </button>
                <button className="btn primary" disabled={busy} onClick={() => void submit()}>
                  确认改为不专注
                </button>
              </span>
            </div>
            {message && <div className="settings-error">{message}</div>}
          </div>
        )}

        <p className="focus-schedule-note">
          一次点选只改一小时。把一小时改为不专注要写理由，规则与「退出当前时段」相同：只有中文字计数，英文可以写但不计数；相邻的字不能重复；字数随今天已用掉的次数增加，现在要{" "}
          {allowance.required} 个字；取消不专注不需要理由。每个没点亮的小时自动进入专注：以{" "}
          {BLOCK_FOCUS_MINUTES} 分钟为一个专注块，随后休息 {BLOCK_BREAK_MINUTES} 分钟。计划只在
          bnote
          运行时生效；到点时若已有专注在进行，这一轮不会重复开始。正在进行的专注不会被改计划结束，中途离开要用「退出当前时段」。
        </p>
      </div>
    </SettingsCard>
  );
}
