/**
 * The exit policy: the only way out of a focus stretch is a written one, and
 * writing costs more the more often it is used.
 *
 * One local day carries a quota of cheap exits (three by default). Inside the
 * quota an exit costs twenty Chinese characters; past it the price of the next
 * exit starts at 200 and doubles every time (200, 400, 800 …), so leaving is
 * cheap a few times a day and then stops being a way out. The quota can be
 * raised for the next day only (a one-day exception, see the store): a looser
 * rule must never become the permanent one.
 *
 * The text itself is constrained: only Chinese characters count, and a
 * character may not repeat its neighbour. That rules out padding the count by
 * holding one key down - the way a row of "啊" would - while leaving ordinary
 * prose alone: a character may come back later in the sentence, only not
 * twice in a row. Latin letters are allowed but never counted, so an English
 * word can be written into the reason without moving the counter; whitespace
 * and punctuation are likewise ignored: they neither count nor disqualify,
 * and punctuation between two equal characters ("不，不") still reads as them
 * sitting next to each other.
 *
 * Pure: the modal and the store share this one verdict and this one allowance,
 * so the counter and the accepted text can never disagree.
 */

import { dayDate, dayKey, type DayKey } from "./schedule";

/** Cheap exits in one day when no one-day override is in place. */
export const DEFAULT_EXIT_QUOTA = 3;

/** Upper bound of the one-day quota: a looser rule has to stay an exception. */
export const MAX_EXIT_QUOTA = 10;

/** One exit per hour at most, so a day holds at most 24 of them. */
export const MAX_EXITS_PER_DAY = 24;

/** Characters one exit costs inside the quota. */
export const EXIT_REASON_MIN_CHARS = 20;

/** Characters the first exit past the quota costs; every further one doubles it. */
export const OVER_QUOTA_EXIT_CHARS = 200;

/** The exits of one local day. */
export interface ExitDayCount {
  day: DayKey;
  count: number;
}

/** A one-day override of the quota: set on one day, spent on `day` only. */
export interface ExitDayQuota {
  day: DayKey;
  limit: number;
}

/** What the next exit costs today. */
export interface ExitAllowance {
  /** Exits already taken today. */
  used: number;
  /** Cheap exits today, from the override when it names this day. */
  quota: number;
  /** Characters the next exit costs. */
  required: number;
  /** Cheap exits left today (zero once the quota is used up). */
  remaining: number;
}

export interface ExitReasonVerdict {
  ok: boolean;
  /** Empty when `ok`; the user-facing reason otherwise. */
  message: string;
}

/** Chinese ideographs. Compatibility ideographs and the astral extension blocks are Han too. */
const HAN = /\p{Script=Han}/u;

/** What a reason may contain besides Han characters: Latin letters count as prose, not as characters. */
const ALLOWED = /^[\p{Script=Han}\p{Script=Latin}\p{P}\s]$/u;

function isDayKey(value: unknown): value is DayKey {
  return typeof value === "string" && dayDate(value) !== null;
}

/** The local date `days` days after `at`. */
export function dayAfter(at: Date, days: number): DayKey {
  return dayKey(new Date(at.getFullYear(), at.getMonth(), at.getDate() + days));
}

/** A persisted day count, or null when it cannot describe one (hand-edited config). */
export function normalizeExitCount(raw: unknown): ExitDayCount | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { day, count } = raw as { day?: unknown; count?: unknown };
  if (!isDayKey(day)) return null;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  return { day, count: Math.min(count, MAX_EXITS_PER_DAY) };
}

/** A persisted quota override, clamped to the range the settings page can write. */
export function normalizeExitQuota(raw: unknown): ExitDayQuota | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { day, limit } = raw as { day?: unknown; limit?: unknown };
  if (!isDayKey(day)) return null;
  if (typeof limit !== "number" || !Number.isInteger(limit)) return null;
  return { day, limit: Math.min(MAX_EXIT_QUOTA, Math.max(0, limit)) };
}

function clampQuota(limit: number): number {
  return Math.min(MAX_EXIT_QUOTA, Math.max(0, Math.round(limit)));
}

/**
 * The quota of `today`: the override when it names this day, the default
 * otherwise. An override of another day is never read - that is what makes it
 * last exactly one day.
 */
export function quotaToday(quota: ExitDayQuota | null, today: DayKey): number {
  return quota !== null && quota.day === today ? quota.limit : DEFAULT_EXIT_QUOTA;
}

/**
 * The next exit's price. Inside the quota every exit costs the same twenty
 * characters; past it the first one costs 200 and every further one doubles,
 * so the cost outgrows anything that can be typed long before the day ends.
 */
export function exitAllowance(
  ledger: ExitDayCount,
  quota: ExitDayQuota | null,
  today: DayKey,
): ExitAllowance {
  const used = ledger.day === today ? ledger.count : 0;
  const limit = quotaToday(quota, today);
  const required =
    used < limit ? EXIT_REASON_MIN_CHARS : OVER_QUOTA_EXIT_CHARS * 2 ** (used - limit);
  return { used, quota: limit, required, remaining: Math.max(0, limit - used) };
}

/** The quota the settings page writes: an override for one day, or none at the default. */
export function quotaOverrideFor(day: DayKey, limit: number): ExitDayQuota | null {
  const clamped = clampQuota(limit);
  return clamped === DEFAULT_EXIT_QUOTA ? null : { day, limit: clamped };
}

/** The characters that count: Han only, one code point per character. */
export function reasonChars(text: string): string[] {
  return [...text].filter((c) => HAN.test(c));
}

/** Characters that disqualify the reason: anything but Han, Latin letters, spacing and punctuation. */
export function foreignChars(text: string): string[] {
  return [...new Set([...text].filter((c) => !ALLOWED.test(c)))];
}

export function checkExitReason(text: string, required: number): ExitReasonVerdict {
  const foreign = foreignChars(text);
  if (foreign.length > 0) {
    const sample = foreign.slice(0, 5).join(" ");
    return {
      ok: false,
      message: `理由里只能写中文和英文，去掉这些字符：${sample}${foreign.length > 5 ? " 等" : ""}`,
    };
  }
  const chars = reasonChars(text);
  if (chars.length < required) {
    return { ok: false, message: `理由至少 ${required} 个字，现在 ${chars.length} 个` };
  }
  for (let i = 1; i < chars.length; i++) {
    if (chars[i] === chars[i - 1]) {
      return { ok: false, message: `相邻的字不能重复，「${chars[i]}」连在一起了` };
    }
  }
  return { ok: true, message: "" };
}
