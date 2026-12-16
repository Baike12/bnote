import { api, type StudyContent } from "@/lib/tauri";
import type { TimerState as FocusTimerState } from "@/focus/timer";
import { type StudyHistory } from "@/study/history";
import { FocusSchedule } from "@/focus/schedule";
import { Settings, CodeProjectRef } from "./settings";

export interface PersistedConfig {
  lastVault?: string;
  /** The legacy single global value of "last file". Replaced by lastFileByVault, it is only read once as the seed of the startup migration. */
  lastFile?: string;
  /** The "last file" of each vault: the snapshot follows the vault, so switching away and back lands on that vault's own note (cf. zed's per-project restore). */
  lastFileByVault?: Record<string, string>;
  /** The most recently opened vaults (MRU, newest first). The switch target = the first non-current vault, see vault/recent.ts. */
  recentVaults?: string[];
  /** Recently-opened absolute note paths, most recent first (quick switcher). */
  recentFiles?: string[];
  settings?: Partial<Settings>;
  /** Last cursor position per absolute note path (remember-cursor-position). */
  cursorPositions?: Record<string, { pos: number; scroll: number }>;
  /**
   * Unsent composer drafts of the agent panel, keyed by scope and
   * conversation (`src/components/agent/agentDrafts.ts`). Text only: pasted
   * images stay in memory so a screenshot never bloats every config write.
   */
  agentDrafts?: Record<string, { text: string; at: number }>;
  /** The PDFs / web pages opened in study mode (two separate lists, see study/history.ts). */
  studyHistory?: StudyHistory;
  /**
   * The material left open in study mode's middle column. Reopened when the
   * mode comes on screen after a restart (the app still starts on the note,
   * like the code project); the reading position, annotations and the
   * material's sessions restore from their own stores once it is open.
   */
  studyContent?: StudyContent | null;
  /**
   * The WeRead book being read (the reader route, not the shelf entry). The
   * material's sessions and annotations are scoped to the book, so a restart
   * restores the book rather than the shelf it was opened from.
   */
  studyWereadBook?: { url: string; title: string } | null;
  /** The most recently opened code projects (MRU, newest first). */
  recentCodeProjects?: string[];
  /** The project restored on startup when code mode was the last active mode. */
  codeProject?: CodeProjectRef | null;
  /**
   * The size and position of the main window (logical pixels). Written by
   * `lib/windowState.ts` after a move/resize and restored by the Rust side
   * before the first frame on startup (see
   * commands/config.rs::restore_window_bounds).
   */
  window?: WindowState;
  /**
   * The timer state of the pomodoro. `endsAt` is an absolute timestamp, so
   * even after a restart it tells whether the stretch is over (see
   * focus/store.ts).
   */
  focusTimer?: FocusTimerState;
  /**
   * The focus plan (see focus/schedule.ts): focus every hour except the hours
   * marked as rest. Only the two visible days are ever written, so cancelling
   * a rest hour replaces that selection.
   */
  focusRest?: FocusSchedule;
  /**
   * The block the user left through the settings page (`day:hour`) and when
   * they left it. The scheduler never starts that block again; the record
   * repeats the reason already appended to `.bnote/focus-exits.jsonl`.
   */
  focusExit?: { block: string; at: number };
  /**
   * How many times a local day was left early (`YYYY-MM-DD` + count). The
   * quota and the doubling price are derived from it (see focus/exit.ts), so
   * it has to survive a restart: a count a relaunch resets is no count.
   */
  focusExitCount?: { day: string; count: number };
  /**
   * A one-day quota override: bought on one day and spent on the day it names.
   * Any day before it is over, so a stale record is dropped on startup.
   */
  focusExitQuota?: { day: string; limit: number };
}

export interface WindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

/**
 * Hard cap on remembered files — dropping the oldest entry beyond it. Notes
 * and code files share the map (one "where I left off" model for both
 * editors), so the cap has to hold both.
 */
const CURSOR_POSITIONS_CAP = 300;

/**
 * Records where the user left off in a file (cursor offset + scroll top) so
 * reopening it lands in the same spot. No-op (and no re-persist) when nothing
 * changed since the last record.
 */
export function rememberCursorPosition(path: string, pos: number, scroll: number) {
  const snap = getConfigSnapshot();
  const saved = snap.cursorPositions?.[path];
  if (saved && saved.pos === pos && saved.scroll === scroll) return;
  const map: NonNullable<PersistedConfig["cursorPositions"]> = {
    ...(snap.cursorPositions ?? {}),
    [path]: { pos, scroll },
  };
  const keys = Object.keys(map);
  if (keys.length > CURSOR_POSITIONS_CAP) {
    for (const key of keys.slice(0, keys.length - CURSOR_POSITIONS_CAP)) delete map[key];
  }
  persistConfig({ ...snap, cursorPositions: map });
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Debounced persistence of app config (vault, last file, settings). The
 * in-memory snapshot is kept identical to the latest write intent, so a later
 * partial save (e.g. a cursor-position update) never rolls back fields that
 * an earlier save had changed.
 */
export function persistConfig(config: PersistedConfig) {
  configSnapshot = config;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void api.saveAppConfig(configSnapshot).catch((e) => console.warn("persist failed", e));
  }, 300);
}

/** True while a debounced write is still pending (flush before quitting). */
export function hasPendingPersist() {
  return persistTimer !== null;
}

/** Writes the pending config to disk immediately (app close / blur). */
export function flushPersistConfig() {
  if (!persistTimer) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  void api.saveAppConfig(configSnapshot).catch((e) => console.warn("persist failed", e));
}

let configSnapshot: PersistedConfig = {};
export function setConfigSnapshot(c: PersistedConfig) {
  configSnapshot = c;
}
export function getConfigSnapshot(): PersistedConfig {
  return configSnapshot;
}
