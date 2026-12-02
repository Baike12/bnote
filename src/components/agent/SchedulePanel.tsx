/**
 * The scheduled-tasks panel (a global modal).
 *
 * The backend owns tasks and timing; this panel lists them and edits the
 * schedule through pure helpers (schedule.ts). Runs execute in the background
 * (the scheduler starts a session per task), so the panel closes without
 * stopping anything.
 */

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import type { ScheduleDraft, ScheduledTask } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import {
  DEFAULT_REPEAT,
  formatNextRun,
  fromDateTimeLocal,
  nowLocalInput,
  parseRepeat,
  presetCron,
  runStatusLabel,
  scheduleLabel,
  statusLabel,
  toDateTimeLocal,
  WEEKDAY_LABELS,
  type Repeat,
  type RepeatKind,
} from "./schedule";
import { useSchedules } from "./useSchedules";

const REPEAT_OPTIONS: Array<{ value: RepeatKind; label: string }> = [
  { value: "once", label: "一次性" },
  { value: "minutely", label: "每 N 分钟" },
  { value: "hourly", label: "每小时" },
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日" },
  { value: "weekly", label: "每周" },
  { value: "custom", label: "自定义 cron" },
];

interface Editor {
  id: string | null;
  title: string;
  prompt: string;
  repeat: Repeat;
  customCron: string;
  oneShot: string;
  maxRuns: string;
  mode: ScheduledTask["mode"];
  workdir?: string;
  investScope?: string;
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function editorFor(task: ScheduledTask | null): Editor {
  if (!task) {
    return {
      id: null,
      title: "",
      prompt: "",
      repeat: DEFAULT_REPEAT,
      customCron: "",
      oneShot: nowLocalInput(),
      maxRuns: "",
      mode: "creative",
    };
  }
  const atMs = task.schedule.kind === "at" ? task.schedule.atMs : null;
  const expr = task.schedule.kind === "cron" ? task.schedule.expr : "";
  return {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    repeat: atMs !== null ? { ...DEFAULT_REPEAT, kind: "once" } : parseRepeat(expr),
    customCron: expr,
    oneShot: atMs !== null ? toDateTimeLocal(atMs) : nowLocalInput(),
    maxRuns: task.maxRuns ? String(task.maxRuns) : "",
    mode: task.mode,
    workdir: task.workdir,
    investScope: task.investScope,
  };
}

export function SchedulePanel() {
  const modal = useAppStore((s) => s.modal);
  const setModal = useAppStore((s) => s.setModal);
  const { tasks, error, loading, refresh, create, update, remove, action } = useSchedules();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState("");

  // Every open re-reads the backend list: the vault may have switched while
  // the panel stayed mounted, and the backend reloads its file per home.
  const open = modal === "schedules";
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const close = () => {
    if (editor) {
      setEditor(null);
      setFormError("");
    } else {
      setModal(null);
    }
  };

  const save = async () => {
    if (!editor) return;
    const title = editor.title.trim();
    const prompt = editor.prompt.trim();
    if (!title || !prompt) {
      setFormError("标题和指令都要填");
      return;
    }
    const draft: ScheduleDraft = {
      title,
      prompt,
      mode: editor.mode,
      workdir: editor.workdir ?? null,
      investScope: editor.investScope ?? null,
    };
    const maxRuns = editor.maxRuns.trim();
    if (maxRuns !== "") {
      const parsed = Number(maxRuns);
      if (!Number.isInteger(parsed) || parsed < 1) {
        setFormError("次数要是正整数,留空表示不限");
        return;
      }
      draft.maxRuns = parsed;
    }
    if (editor.repeat.kind === "once") {
      const at = fromDateTimeLocal(editor.oneShot);
      if (!Number.isFinite(at)) {
        setFormError("选一个有效的时间");
        return;
      }
      if (at <= Date.now()) {
        setFormError("一次性任务的时间要在未来");
        return;
      }
      draft.atMs = at;
    } else if (editor.repeat.kind === "custom") {
      if (editor.customCron.trim().split(/\s+/).length !== 5) {
        setFormError("cron 要写 5 段:M H DoM Mon DoW");
        return;
      }
      draft.cron = editor.customCron.trim();
    } else {
      const cron = presetCron(editor.repeat);
      if (!cron) {
        setFormError("每周至少选一天");
        return;
      }
      draft.cron = cron;
    }
    setBusy("save");
    const ok = editor.id ? await update(editor.id, draft) : await create(draft);
    setBusy("");
    if (ok) {
      setEditor(null);
      setFormError("");
    }
  };

  const runAction = async (id: string, act: "pause" | "resume" | "run_now") => {
    setBusy(`${act}:${id}`);
    await action(id, act);
    setBusy("");
  };

  const repeat = editor?.repeat;

  return (
    <Modal open={open} onClose={close} width={760}>
      <div className="schedule-panel">
        <div className="schedule-head">
          <div>
            <div className="schedule-title">定时任务</div>
            <div className="schedule-subtitle">
              bnote 打开时触发;每次运行是一个独立的 Agent 会话,记录可从会话列表打开。
            </div>
          </div>
          {!editor && (
            <button className="schedule-primary" onClick={() => setEditor(editorFor(null))}>
              新建定时任务
            </button>
          )}
        </div>
        {error !== "" && <div className="schedule-error">{error}</div>}

        {editor ? (
          <div className="schedule-editor">
            <label className="schedule-field">
              <span>标题</span>
              <input
                autoFocus
                value={editor.title}
                maxLength={80}
                placeholder="例如:每日部署检查"
                onChange={(e) => setEditor({ ...editor, title: e.target.value })}
              />
            </label>
            <label className="schedule-field">
              <span>指令</span>
              <textarea
                rows={4}
                value={editor.prompt}
                maxLength={8000}
                placeholder="定时运行时要 Agent 做什么?写清验收标准;运行时没有当前对话的上下文,指令要能独立执行。"
                onChange={(e) => setEditor({ ...editor, prompt: e.target.value })}
              />
            </label>
            <label className="schedule-field">
              <span>重复</span>
              <select
                value={repeat?.kind ?? "daily"}
                onChange={(e) => {
                  const kind = e.target.value as RepeatKind;
                  setEditor({ ...editor, repeat: { ...editor.repeat, kind } });
                }}
              >
                {REPEAT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            {repeat?.kind === "minutely" && (
              <label className="schedule-field is-inline">
                <span>间隔</span>
                <input
                  type="number"
                  min={1}
                  max={59}
                  value={repeat.interval}
                  onChange={(e) =>
                    setEditor({
                      ...editor,
                      repeat: { ...repeat, interval: Number(e.target.value) || 1 },
                    })
                  }
                />
                <span className="schedule-hint">分钟(1–59)</span>
              </label>
            )}
            {repeat?.kind === "hourly" && (
              <label className="schedule-field is-inline">
                <span>每小时的第</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={repeat.minute}
                  onChange={(e) =>
                    setEditor({
                      ...editor,
                      repeat: { ...repeat, minute: Number(e.target.value) || 0 },
                    })
                  }
                />
                <span className="schedule-hint">分</span>
              </label>
            )}
            {(repeat?.kind === "daily" || repeat?.kind === "weekdays") && (
              <label className="schedule-field is-inline">
                <span>时间</span>
                <input
                  type="time"
                  value={`${two(repeat.hour)}:${two(repeat.minute)}`}
                  onChange={(e) => {
                    const [hour, minute] = e.target.value.split(":").map(Number);
                    setEditor({
                      ...editor,
                      repeat: {
                        ...repeat,
                        hour: Number.isFinite(hour) ? hour : repeat.hour,
                        minute: Number.isFinite(minute) ? minute : repeat.minute,
                      },
                    });
                  }}
                />
              </label>
            )}
            {repeat?.kind === "weekly" && (
              <>
                <div className="schedule-field">
                  <span>星期</span>
                  <div className="schedule-days">
                    {WEEKDAY_LABELS.map((label, day) => {
                      const on = repeat.days.includes(day);
                      return (
                        <button
                          key={day}
                          className={`schedule-day${on ? " is-on" : ""}`}
                          onClick={() =>
                            setEditor({
                              ...editor,
                              repeat: {
                                ...repeat,
                                days: on
                                  ? repeat.days.filter((d) => d !== day)
                                  : [...repeat.days, day],
                              },
                            })
                          }
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <label className="schedule-field is-inline">
                  <span>时间</span>
                  <input
                    type="time"
                    value={`${two(repeat.hour)}:${two(repeat.minute)}`}
                    onChange={(e) => {
                      const [hour, minute] = e.target.value.split(":").map(Number);
                      setEditor({
                        ...editor,
                        repeat: {
                          ...repeat,
                          hour: Number.isFinite(hour) ? hour : repeat.hour,
                          minute: Number.isFinite(minute) ? minute : repeat.minute,
                        },
                      });
                    }}
                  />
                </label>
              </>
            )}
            {repeat?.kind === "once" && (
              <label className="schedule-field is-inline">
                <span>时间</span>
                <input
                  type="datetime-local"
                  value={editor.oneShot}
                  onChange={(e) => setEditor({ ...editor, oneShot: e.target.value })}
                />
              </label>
            )}
            {repeat?.kind === "custom" && (
              <label className="schedule-field">
                <span>cron</span>
                <input
                  value={editor.customCron}
                  placeholder="30 8 * * 1-5"
                  onChange={(e) => setEditor({ ...editor, customCron: e.target.value })}
                />
                <span className="schedule-hint">
                  本地时间,5 段:M H DoM Mon DoW。例如 “30 8 * * 1-5” = 工作日 08:30。
                </span>
              </label>
            )}
            <label className="schedule-field is-inline">
              <span>最多运行</span>
              <input
                type="number"
                min={1}
                value={editor.maxRuns}
                placeholder="不限"
                onChange={(e) => setEditor({ ...editor, maxRuns: e.target.value })}
              />
              <span className="schedule-hint">次(留空不限;达到次数后自动完成)</span>
            </label>
            {formError !== "" && <div className="schedule-error">{formError}</div>}
            <div className="schedule-editor-actions">
              <button
                onClick={() => {
                  setEditor(null);
                  setFormError("");
                }}
                disabled={busy === "save"}
              >
                取消
              </button>
              <button
                className="schedule-primary"
                onClick={() => void save()}
                disabled={busy === "save"}
              >
                {busy === "save" ? "保存中…" : editor.id ? "保存" : "开始定时"}
              </button>
            </div>
          </div>
        ) : (
          <div className="schedule-list">
            {loading && <div className="schedule-empty">正在读取…</div>}
            {!loading && tasks.length === 0 && (
              <div className="schedule-empty">
                还没有定时任务。可以让 Agent 用 ScheduleTask 创建(“每天 9
                点总结待办”),或点右上角新建。
              </div>
            )}
            {tasks.map((task) => (
              <div key={task.id} className={`schedule-card is-${task.status}`}>
                <div className="schedule-card-head">
                  <span className="schedule-card-title">{task.title}</span>
                  <span className={`schedule-status is-${task.status}`}>{statusLabel(task)}</span>
                  <span className="schedule-card-mode">{task.mode}</span>
                </div>
                <div className="schedule-card-meta">
                  <span>{scheduleLabel(task.schedule)}</span>
                  {task.status === "active" && task.nextRunAt && (
                    <span>下次 {formatNextRun(task.nextRunAt)}</span>
                  )}
                  <span>
                    已运行 {task.runsDone}
                    {task.maxRuns ? `/${task.maxRuns}` : ""} 次
                  </span>
                </div>
                <div className="schedule-card-prompt">{task.prompt}</div>
                {task.lastError && <div className="schedule-card-error">{task.lastError}</div>}
                {task.runs[0] && (
                  <div className="schedule-card-last">
                    上次 {new Date(task.runs[0].at).toLocaleString("zh-CN")} ·{" "}
                    {runStatusLabel(task.runs[0].status)}
                    {task.runs[0].error ? `(${task.runs[0].error})` : ""}
                  </div>
                )}
                <div className="schedule-card-actions">
                  <button
                    title="立即运行一次,不改变原定下次运行时间"
                    disabled={task.status === "completed" || busy === `run_now:${task.id}`}
                    onClick={() => void runAction(task.id, "run_now")}
                  >
                    立即运行
                  </button>
                  {task.status === "active" && (
                    <button onClick={() => void runAction(task.id, "pause")}>暂停</button>
                  )}
                  {task.status === "paused" && (
                    <button onClick={() => void runAction(task.id, "resume")}>继续</button>
                  )}
                  <button onClick={() => setEditor(editorFor(task))}>编辑</button>
                  <button
                    className="is-danger"
                    onClick={() => {
                      if (window.confirm(`删除定时任务「${task.title}」?`)) void remove(task.id);
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
