import { useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";
import { agentApi, type AgentQueuedInput } from "@/lib/tauri";
import type { CodeProjectRef, Settings } from "@/state/appStore";
import { forkLabel } from "@/study/agentFork";
import { MAX_IMAGES_PER_MESSAGE, fileToAgentImage, type AgentImage } from "@/study/agentImages";
import { buildSkillPrompt } from "@/agent/suggest";
import { stripImageTokens } from "@/agent/attachments";
import { measureTurnCap, setScrollTop } from "./panelScroll";
import { parseBuiltinCommand, runBuiltinCommand } from "./builtinCommands";
import { rewindKeep, rewindPrefix } from "./editResend";
import type { ComposerController } from "./AgentComposer";
import type { Conv, Turn } from "./model";
import type { AgentModeName } from "./useSessionFlow";
import type { TranscriptWriter } from "./transcriptWriter";

/** The message loaded in the composer to be rewritten and resent. */
export type PanelEditing = {
  convKey: string;
  index: number;
  stash: { text: string; images: AgentImage[] };
};

export type SendPathArgs = {
  composerRef: RefObject<ComposerController | null>;
  input: string;
  pendingImages: AgentImage[];
  setPendingImages: Dispatch<SetStateAction<AgentImage[]>>;
  activeConv: Conv | null;
  editing: PanelEditing | null;
  setEditing: (editing: PanelEditing | null) => void;
  setSuggestTrigger: (trigger: null) => void;
  /** The mode's skills: a `/name` that matches one is expanded before sending. */
  skills: { name: string }[];
  mode: "study" | "code" | "invest";
  codeProject: CodeProjectRef | null;
  /** The active session's backend queue of messages waiting for the next turn. */
  queued: AgentQueuedInput[];
  /** Yields the running turn and sends one queued message next (agents keep running). */
  sendQueuedNow: (id: number) => void;
  /** What Enter does while the turn is still generating (the settings choice). */
  sendWhileBusy: Settings["agentSendWhileBusy"];
  agentModeRef: RefObject<AgentModeName>;
  busyRef: RefObject<Set<string>>;
  convsRef: RefObject<Conv[]>;
  turnsRef: RefObject<Map<string, Turn>>;
  titleSeedRef: RefObject<Map<string, string>>;
  discardingRef: RefObject<Set<string>>;
  editSubmittingRef: RefObject<boolean>;
  scrollRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  lastFollowPosRef: RefObject<number | null>;
  turnCapRef: RefObject<number | null>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  resetHistory: () => void;
  markBusy: (sessionId: string) => void;
  markIdle: (sessionId: string) => void;
  showToast: (msg: string) => void;
  /** `/clear`: open a fresh conversation in this view's scope. */
  newSession: () => void;
  writeComposer: (text: string, caret?: number) => void;
  /** Drops the current conversation's stored draft (an edit replaces the draft it stashed). */
  clearDraft: () => void;
  writer: TranscriptWriter;
  /** Drop a session's not-yet-revealed stream (the branch an edit rewinds). */
  dropStream: (sessionId: string) => void;
};

function newClientId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Sending: the plain message (admitted by the backend as queue / steer /
 * start — sending never aborts any agent), the edit-and-resend path, the stop
 * button and the attachment queue. The built-in `/` panel commands are wired
 * here because only `send` routes them.
 */
export function useSendPath(args: SendPathArgs) {
  const {
    composerRef,
    input,
    pendingImages,
    setPendingImages,
    activeConv,
    editing,
    setEditing,
    setSuggestTrigger,
    skills,
    mode,
    codeProject,
    queued,
    sendQueuedNow,
    sendWhileBusy,
    agentModeRef,
    busyRef,
    turnsRef,
    titleSeedRef,
    discardingRef,
    editSubmittingRef,
    scrollRef,
    followRef,
    lastFollowPosRef,
    turnCapRef,
    updateConv,
    resetHistory,
    markBusy,
    markIdle,
    showToast,
    newSession,
    writeComposer,
    clearDraft,
    writer,
    dropStream,
  } = args;

  /** The built-in `/` commands: the set and the wiring of their panel effects. */
  const builtinContext = useMemo(
    () => ({
      compact: async (sessionId: string) => {
        if (busyRef.current.has(sessionId)) return;
        markBusy(sessionId);
        try {
          await agentApi.compact(sessionId);
        } catch (e) {
          markIdle(sessionId);
          showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        }
      },
      newSession,
      notice: (convKey: string, text: string) =>
        updateConv(convKey, (c) => ({
          ...c,
          entries: [...c.entries, { role: "notice", text, at: Date.now(), items: null }],
        })),
      // `/goal` runs through the same backend commands as the strip.
      setGoal: async (objective: string, tokenBudget: number | null, replace: boolean) => {
        const sid = activeConv?.sessionId;
        if (!sid) {
          showToast("会话还没就绪，请稍后再试");
          return;
        }
        try {
          const goal = await agentApi.setGoal(sid, objective, tokenBudget, replace);
          updateConv(activeConv.key, (c) => ({ ...c, goal }));
        } catch (e) {
          showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        }
      },
      editGoal: async (objective: string, tokenBudget: number | null) => {
        const sid = activeConv?.sessionId;
        if (!sid) {
          showToast("会话还没就绪，请稍后再试");
          return;
        }
        try {
          const goal = await agentApi.editGoal(sid, objective, tokenBudget);
          updateConv(activeConv.key, (c) => ({ ...c, goal }));
        } catch (e) {
          showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        }
      },
      goalAction: async (action: "pause" | "resume" | "complete" | "clear") => {
        const sid = activeConv?.sessionId;
        if (!sid) {
          showToast("会话还没就绪，请稍后再试");
          return;
        }
        try {
          const goal = await agentApi.goalAction(sid, action);
          updateConv(activeConv.key, (c) => ({ ...c, goal }));
        } catch (e) {
          showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        }
      },
      // The overwrite confirmation for `/goal` over an unfinished goal. The
      // command module stays platform-free; the panel owns the dialog.
      confirm: (message: string) => window.confirm(message),
    }),
    [showToast, updateConv, markBusy, markIdle, newSession, busyRef, activeConv],
  );

  /** Queue the attachments (pasting and the file picker share this path): over the limit it refuses and says so, a failure only toasts and does not interrupt. */
  async function addImages(files: File[]) {
    if (files.length === 0) return;
    const room = MAX_IMAGES_PER_MESSAGE - pendingImages.length;
    if (files.length > room) {
      showToast(`一次最多 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
    }
    const picked = files.slice(0, Math.max(0, room));
    const results = await Promise.allSettled(
      picked.map((file) => fileToAgentImage(file, file.type)),
    );
    const ok: AgentImage[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") ok.push(r.value);
      else showToast(String(r.reason?.message ?? r.reason));
    }
    // The document is the attachment list (see @/agent/attachments); the
    // panel's mirror follows it through the composer's change listener.
    if (ok.length > 0) composerRef.current?.insertImages(ok);
  }

  /**
   * The user's own bubble must be visible the moment it is sent. In a long
   * conversation it lands below the fold, and the only other scroll points are
   * the session switch and a stream event — without this the bubble looks like
   * it arrives together with the reply (the first token).
   * The turn's freeze cap is measured now: the reply that starts streaming
   * below this bubble may scroll the view only until that bubble's bottom line
   * reaches the shade line.
   */
  function revealSentBubble() {
    requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      followRef.current = true;
      lastFollowPosRef.current = null;
      turnCapRef.current = measureTurnCap(scroller);
      setScrollTop(scroller, scroller.scrollHeight);
    });
  }

  /**
   * Submits the message being edited ("edit and resend").
   *
   * The backend stops a running turn, drops the old prompt and everything it
   * produced from the session history, and opens the next turn with the new
   * text. The panel mirrors that: the rows from the edited message on are
   * dropped, and the record gets a rewind marker before the new user line — so
   * a restore reads the same conversation the live session has.
   */
  async function sendEdited(
    conv: Conv,
    edit: PanelEditing,
    text: string,
    modelText: string,
    images: AgentImage[],
    info: string,
  ) {
    if (!text && images.length === 0) {
      // An empty prompt would leave the model with a turn that says nothing.
      showToast("消息不能为空");
      return;
    }
    // Whatever the stopped turn still emits belongs to the branch being cut:
    // it must land neither in the rows nor in the record.
    discardingRef.current.add(conv.key);
    editSubmittingRef.current = true;
    try {
      const { keptItems } = await agentApi.editUserMessage(info, text, images, modelText);
      // The rewind is confirmed: whatever the stopped turn had not revealed
      // yet is part of the cut branch, and must not paint (or persist) after
      // the rewritten message.
      dropStream(info);
      // Re-read the list: the streaming turn may have appended a draft row
      // since the render this click belongs to.
      const live = args.convsRef.current.find((c) => c.key === conv.key);
      const prefix = rewindPrefix(live?.entries ?? conv.entries, edit.index);
      const at = Date.now();
      writeComposer("");
      setPendingImages([]);
      setEditing(null);
      // The rewritten message replaces the draft that was stashed when the
      // edit opened; the composer's clear above ran in edit mode and did not
      // touch the store, so drop it explicitly.
      clearDraft();
      setSuggestTrigger(null);
      // The stopped turn is dead even if its terminal event has not been
      // handled yet: without a live turn there is nothing left to commit, so a
      // late one cannot draw the discarded reply above the rewritten message.
      turnsRef.current.delete(conv.key);
      markBusy(info);
      updateConv(conv.key, (c) => ({
        ...c,
        error: undefined,
        errorKind: undefined,
        entries: [
          ...prefix,
          {
            role: "user",
            text,
            at,
            images: images.length > 0 ? images : undefined,
            // The backend just rewound to `keptItems`: the new prompt is the
            // entry right after them.
            items: keptItems + 1,
          },
        ],
      }));
      writer.persistRewind(conv.key, rewindKeep(prefix));
      writer.persistUserLine(conv.key, {
        type: "user",
        at,
        text,
        images: images.length > 0 ? images : undefined,
      });
      revealSentBubble();
    } catch (e) {
      // The backend refused before touching the history (no prompt to edit, a
      // turn that would not stop): the old branch is whole, the edit stays open
      // with what the user typed.
      const message = String(e).replace(/^[A-Z_]+:\s*/, "");
      showToast(message);
      updateConv(conv.key, (c) => ({ ...c, error: message, errorKind: "send" }));
    } finally {
      editSubmittingRef.current = false;
      discardingRef.current.delete(conv.key);
    }
  }

  /**
   * `/name args` for a known skill expands to the skill's body (CC's
   * `processPromptSlashCommand`): the transcript keeps what the user typed,
   * the model sees the command metadata (`<command-name>`, which tells it the
   * body is already loaded) plus the expanded instructions. The backend
   * renders the body — base directory, `$ARGUMENTS` substitution — exactly as
   * the `Skill` tool would. Expanded before admission so the stored queued
   * message is already the full prompt.
   */
  async function expandSkill(text: string): Promise<string> {
    const slash = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text);
    const skillMatch = slash ? skills.find((s) => s.name === slash[1]) : undefined;
    if (!skillMatch) return text;
    try {
      const args = slash?.[2]?.trim() ?? "";
      const body = await agentApi.readSkill(
        agentModeRef.current,
        mode === "code" ? (codeProject?.path ?? null) : null,
        skillMatch.name,
        args,
      );
      return buildSkillPrompt(body, skillMatch.name, args);
    } catch {
      // The skill body cannot be read (backend gone / removed meanwhile): the
      // trigger text itself still explains the intent to the model.
      return text;
    }
  }

  /**
   * Stops a session's turn. A missing session (the process restarted — a dev
   * rebuild or a replaced binary) can never emit a terminal event, so the
   * panel clears its own busy state instead of waiting on a stop that cannot
   * work.
   */
  function abortSession(info: string) {
    void agentApi
      .abort(info)
      .then((live) => {
        if (live) return;
        markIdle(info);
        showToast("会话已失效,已停止等待(重新发送会开启新会话)");
      })
      .catch((e) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")));
  }

  /**
   * User input outranks an autonomous goal. A message that arrives while the
   * goal is moving pauses it first (the strip's 继续 resumes it): otherwise the
   * user's send races the continuation turn, and a queued message could sit
   * behind up to maxTurns goal turns. `verifying` is left alone: that state
   * only exists inside the running turn, so the message queues normally and a
   * completion claim is not thrown away. A pause failure never blocks the
   * message (the backend admits it either way).
   */
  async function pauseGoalForInput(conv: Conv): Promise<void> {
    const sid = conv.sessionId;
    if (!sid || conv.goal?.status !== "active") return;
    try {
      const goal = await agentApi.goalAction(sid, "pause");
      updateConv(conv.key, (c) => ({ ...c, goal }));
    } catch {
      // The send is about to prove the session state anyway.
    }
  }

  /**
   * Admits the message on the backend. The backend owns the busy transitions
   * and the queue: it starts a turn when idle, or queues / steers / yields
   * according to the setting. A user bubble arrives through the backend's
   * `user_message` event, so the queue strip and the transcript have one
   * source of truth (and a queued message keeps its images and its record
   * line when it is later delivered).
   */
  async function submit(
    conv: Conv,
    text: string,
    modelText: string,
    images: AgentImage[],
    clientId: string,
  ): Promise<boolean> {
    const info = conv.sessionId;
    if (!info) return false;
    try {
      const result = await agentApi.submitMessage(
        info,
        text,
        images,
        clientId,
        sendWhileBusy,
        modelText,
      );
      if (conv.label === "主会话") {
        updateConv(conv.key, (c) =>
          c.label === "主会话" ? { ...c, label: forkLabel(text || "[图片]", 30) } : c,
        );
      }
      if (conv.titleSource !== "llm" && !titleSeedRef.current.has(conv.key)) {
        titleSeedRef.current.set(conv.key, text || "[图片]");
      }
      if (result.outcome !== "queued") revealSentBubble();
      return true;
    } catch (e) {
      const message = String(e).replace(/^[A-Z_]+:\s*/, "");
      if (composerRef.current) composerRef.current.setContent(text, images);
      else writeComposer(text);
      setPendingImages(images);
      updateConv(conv.key, (c) => ({
        ...c,
        error: message,
        errorKind: "send",
      }));
      return false;
    }
  }

  async function send() {
    // Read from the editor, not the mirrored state: the send key runs in the
    // capture phase, and the last keystroke's React state may still be a render
    // behind.
    const text = (composerRef.current?.text() ?? stripImageTokens(input)).trim();
    const conv = activeConv;
    // The next ↑ refetches: this prompt is about to enter the history file.
    resetHistory();
    if (!conv) return;
    if (!text && pendingImages.length === 0) {
      // Enter in an empty box is the keyboard's 立即: the oldest queued message
      // goes now through the same backend path as the strip's button, which
      // yields the turn and detaches running agents instead of cancelling them.
      const head = queued[0];
      if (head && !conv.agent) sendQueuedNow(head.id);
      return;
    }
    // A subagent's timeline is read-only: the child lives outside the app's
    // session registry, so there is nothing to send to. Its own input arrived
    // from the model's Agent call, and a follow-up goes through SendMessage
    // from the parent agent.
    if (conv.agent) {
      showToast("子代理会话只读,返回主会话继续对话");
      return;
    }
    // The message being edited replaces the last one instead of following it;
    // it is never a panel command, so the builtin branch is skipped for it.
    const editingThis = editing && editing.convKey === conv.key ? editing : null;
    // Built-in panel commands (/compact /clear /help): panel actions, never a
    // message — the model never sees them.
    if (!editingThis) {
      const builtin = parseBuiltinCommand(text);
      if (builtin) {
        writeComposer("");
        await runBuiltinCommand(builtin.name, builtin.arg, conv, builtinContext);
        return;
      }
    }
    const info = conv.sessionId;
    if (!info) {
      // The session is not up yet: it goes into the persistent error banner as well, not only into a toast that flashes by.
      updateConv(conv.key, (c) => ({
        ...c,
        error: c.error ?? `会话未就绪:${c.error ?? "请稍候重试或重新开始会话"}`,
        errorKind: c.errorKind ?? "start",
      }));
      return;
    }
    // Read from the editor like the text: the mirror is a render behind.
    const images = composerRef.current?.images() ?? pendingImages;
    // A user message is an explicit interruption of autonomy: pause a moving
    // goal before this turn, so no continuation can claim the session behind it.
    await pauseGoalForInput(conv);
    const modelText = await expandSkill(text);
    if (editingThis) {
      // The text in the box replaces the message being edited (the transcript
      // takes the words, the model the skill-expanded form, as with a send).
      await sendEdited(conv, editingThis, text, modelText, images, info);
      return;
    }
    writeComposer("");
    setPendingImages([]);
    await submit(conv, text, modelText, images, newClientId());
  }

  function abort() {
    const info = activeConv?.sessionId;
    if (!info) return;
    abortSession(info);
  }

  return {
    send,
    sendEdited,
    abort,
    addImages,
    revealSentBubble,
  };
}
