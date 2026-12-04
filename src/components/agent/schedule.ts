/**
 * Pure schedule helpers for the panel and the editor: preset ⇄ cron,
 * human labels, local date formatting.
 *
 * The backend owns validation and the next run; this module only turns the
 * user's "every weekday at 9" into the canonical cron string the backend
 * stores, and back into something readable.
 */

import type { ScheduledTask, ScheduleSpec } from "@/lib/tauri";

export type RepeatKind =
  "once" | "minutely" | "hourly" | "daily" | "weekdays" | "weekly" | "custom";

export interface Repeat {
  kind: RepeatKind;
  /** minute of the hour for hourly/daily/weekdays/weekly, or the interval for minutely */
  minute: number;
  hour: number;
  /** every N minutes (minutely) */
  interval: number;
  /** 0 = Sunday … 6 = Saturday (weekly) */
  days: number[];
}

export const DEFAULT_REPEAT: Repeat = {
  kind: "daily",
  minute: 0,
  hour: 9,
  interval: 15,
  days: [1],
};

export const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** The cron expression a preset produces; `null` for one-shot / custom. */
export function presetCron(repeat: Repeat): string | null {
  const minute = Math.max(0, Math.min(59, Math.trunc(repeat.minute)));
  const hour = Math.max(0, Math.min(23, Math.trunc(repeat.hour)));
  switch (repeat.kind) {
    case "minutely":
      return `*/${Math.max(1, Math.min(59, Math.trunc(repeat.interval)))} * * * *`;
    case "hourly":
      return `${minute} * * * *`;
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekdays":
      return `${minute} ${hour} * * 1-5`;
    case "weekly": {
      const days = [
        ...new Set(repeat.days.map((d) => Math.max(0, Math.min(6, Math.trunc(d))))),
      ].sort((a, b) => a - b);
      if (days.length === 0) return null;
      const list =
        days.length === 7
          ? "*"
          : days.length === 5 && days.join(",") === "1,2,3,4,5"
            ? "1-5"
            : days.join(",");
      return `${minute} ${hour} * * ${list}`;
    }
    default:
      return null;
  }
}

const MINUTELY = /^\*\/(\d{1,2}) \* \* \* \*$/;
const HOURLY = /^(\d{1,2}) \* \* \* \*$/;
const DAILY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const WEEKDAYS = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/;
// The day list never carries `*`: a `*` day field is the daily preset, matched
// above and returned before this one is tried.
const WEEKLY = /^(\d{1,2}) (\d{1,2}) \* \* ([0-6](?:,[0-6])*)$/;

/** Detects the preset a cron string is (custom when it is not one we emit). */
export function parseRepeat(expr: string): Repeat {
  const text = expr.trim().replace(/\s+/g, " ");
  const minutely = MINUTELY.exec(text);
  if (minutely) return { ...DEFAULT_REPEAT, kind: "minutely", interval: Number(minutely[1]) };
  const hourly = HOURLY.exec(text);
  if (hourly) return { ...DEFAULT_REPEAT, kind: "hourly", minute: Number(hourly[1]) };
  const daily = DAILY.exec(text);
  if (daily) {
    return {
      ...DEFAULT_REPEAT,
      kind: "daily",
      minute: Number(daily[1]),
      hour: Number(daily[2]),
    };
  }
  const weekdays = WEEKDAYS.exec(text);
  if (weekdays) {
    return {
      ...DEFAULT_REPEAT,
      kind: "weekdays",
      minute: Number(weekdays[1]),
      hour: Number(weekdays[2]),
    };
  }
  const weekly = WEEKLY.exec(text);
  if (weekly) {
    const days = weekly[3].split(",").map((d) => Number(d));
    return {
      ...DEFAULT_REPEAT,
      kind: "weekly",
      minute: Number(weekly[1]),
      hour: Number(weekly[2]),
      days,
    };
  }
  return { ...DEFAULT_REPEAT, kind: "custom" };
}

/** A readable description of a stored schedule. */
export function scheduleLabel(schedule: ScheduleSpec): string {
  if (schedule.kind === "at") return `一次性 · ${formatDateTime(schedule.atMs)}`;
  const repeat = parseRepeat(schedule.expr);
  const time = `${two(repeat.hour)}:${two(repeat.minute)}`;
  switch (repeat.kind) {
    case "minutely":
      return `每 ${repeat.interval} 分钟`;
    case "hourly":
      return `每小时第 ${repeat.minute} 分`;
    case "daily":
      return `每天 ${time}`;
    case "weekdays":
      return `工作日 ${time}`;
    case "weekly":
      return `每${repeat.days.map((d) => WEEKDAY_LABELS[d]).join("、")} ${time}`;
    default:
      return `cron ${schedule.expr}`;
  }
}

export function statusLabel(task: ScheduledTask): string {
  switch (task.status) {
    case "active":
      return "进行中";
    case "paused":
      return "已暂停";
    case "completed":
      return "已完成";
  }
}

export function runStatusLabel(status: "ok" | "failed" | "skipped"): string {
  switch (status) {
    case "ok":
      return "已运行";
    case "failed":
      return "失败";
    case "skipped":
      return "跳过";
  }
}

/** `2026-12-03 09:30` in local time. */
export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(
    d.getMinutes(),
  )}`;
}

/** `2026-12-03 09:30` plus a relative hint ("2 小时后"). */
export function formatNextRun(ms: number, now = Date.now()): string {
  const diff = ms - now;
  if (diff <= 0) return formatDateTime(ms);
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${formatDateTime(ms)}(${minutes} 分钟后)`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${formatDateTime(ms)}(${hours} 小时后)`;
  return `${formatDateTime(ms)}(${Math.round(hours / 24)} 天后)`;
}

/** `datetime-local` input value (`YYYY-MM-DDTHH:MM`) in local time. */
export function toDateTimeLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(
    d.getHours(),
  )}:${two(d.getMinutes())}`;
}

/** Parses a `datetime-local` value; NaN when it is not a date. */
export function fromDateTimeLocal(value: string): number {
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : Number.NaN;
}

/** Default one-shot instant: an hour from now, rounded to the next minute. */
export function defaultOneShot(now = Date.now()): number {
  return Math.ceil((now + 3_600_000) / 60_000) * 60_000;
}

/** The current time as a `datetime-local` value (for the editor's default). */
export function nowLocalInput(now = Date.now()): string {
  return toDateTimeLocal(defaultOneShot(now));
}
