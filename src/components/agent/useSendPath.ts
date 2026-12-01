import { useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";
import { agentApi } from "@/lib/tauri";
import type { CodeProjectRef } from "@/state/appStore";
import { forkLabel } from "@/study/agentFork";
import { MAX_IMAGES_PER_MESSAGE, fileToAgentImage, type AgentImage } from "@/study/agentImages";
import { buildSkillPrompt } from "@/agent/suggest";
import { measureTurnCap } from "./panelScroll";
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
  setEditing: Dispatch<SetStateAction<PanelEditing | null>>;
  setSuggestTrigger: (trigger: null) => void;
  skills: { name: string }[];
  mode: "study" | "code" | "invest";
  codeProject: CodeProjectRef | null;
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
  setRestartNonce: Dispatch<SetStateAction<number>>;
  writeComposer: (text: string, caret?: number) => void;
  writer: TranscriptWriter;
};

/**
 * Sending: the plain message, the edit-and-resend path, the stop button and
 * the attachment queue. The built-in `/` panel commands are wired here because
 * only `send` routes them.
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
    setRestartNonce,
    writeComposer,
    writer,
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
      newSession: () => setRestartNonce((n) => n + 1),
      notice: (convKey: string, text: string) =>
        updateConv(convKey, (c) => ({
          ...c,
          entries: [...c.entries, { role: "notice", text, at: Date.now(), items: null }],
        })),
    }),
    [showToast, updateConv, markBusy, markIdle, setRestartNonce, busyRef],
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
    if (ok.length > 0) setPendingImages((prev) => [...prev, ...ok]);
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
      scroller.scrollTo({ top: scroller.scrollHeight });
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
      const { keptItems } = await agentApi.editUserMessage(info, modelText, images);
      // Re-read the list: the streaming turn may have appended a draft row
      // since the render this click belongs to.
      const live = args.convsRef.current.find((c) => c.key === conv.key);
      const prefix = rewindPrefix(live?.entries ?? conv.entries, edit.index);
      const at = Date.now();
      writeComposer("");
      setPendingImages([]);
      setEditing(null);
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

  async function send() {
    // Read from the editor, not the mirrored state: the send key runs in the
    // capture phase, and the last keystroke's React state may still be a render
    // behind.
    const text = (composerRef.current?.text() ?? input).trim();
    const conv = activeConv;
    // The next ↑ refetches: this prompt is about to enter the history file.
    resetHistory();
    if (!conv || (!text && pendingImages.length === 0)) return;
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
        await runBuiltinCommand(builtin, conv, builtinContext);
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
    if (!editingThis && busyRef.current.has(info)) {
      // A turn is still generating. Returning silently here is what reads as
      // "sending does nothing": the backend may be inside a model retry, so
      // the message would disappear without a trace. Say so; the stop button
      // is the exit. Editing is the one send that may arrive now: it stops the
      // turn, because the reply is about to be thrown away.
      showToast("上一条回复还在生成:先停止或等它结束");
      return;
    }
    // `/name args` for a known skill expands to the skill's body (CC's
    // processPromptSlashCommand): the transcript keeps what the user typed,
    // the model sees the command metadata plus the expanded instructions.
    let modelText = text;
    const slash = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text);
    const skillMatch = slash ? skills.find((s) => s.name === slash[1]) : undefined;
    if (skillMatch) {
      try {
        const body = await agentApi.readSkill(
          agentModeRef.current,
          mode === "code" ? (codeProject?.path ?? null) : null,
          skillMatch.name,
        );
        modelText = buildSkillPrompt(body, skillMatch.name, slash?.[2]?.trim() ?? "");
      } catch {
        // The skill body cannot be read (backend gone / removed meanwhile):
        // the trigger text itself still explains the intent to the model.
      }
    }
    const images = pendingImages;
    if (editingThis) {
      // The text in the box replaces the message being edited (the transcript
      // takes the words, the model the skill-expanded form, as with a send).
      await sendEdited(conv, editingThis, text, modelText, images, info);
      return;
    }
    writeComposer("");
    setPendingImages([]);
    markBusy(info);
    const last = conv.entries[conv.entries.length - 1];
    const items = last?.items != null ? last.items + 1 : null;
    const at = Date.now();
    // The first request of the session itself: remember this message. After this round succeeded it is used to let the model name the session — the title of an auxiliary session must come from its own question, the message of the parent session must not stand in for it.
    if (conv.titleSource !== "llm" && !titleSeedRef.current.has(conv.key)) {
      titleSeedRef.current.set(conv.key, text || "[图片]");
    }
    updateConv(conv.key, (c) => ({
      ...c,
      error: undefined,
      errorKind: undefined,
      label: c.label === "主会话" ? forkLabel(text || "[图片]", 30) : c.label,
      entries: [
        ...c.entries,
        { role: "user", text, at, images: images.length > 0 ? images : undefined, items },
      ],
    }));
    revealSentBubble();
    try {
      await agentApi.send(info, modelText, images);
      // The backend accepted the message: the question enters the record now
      // (Claude Code persists the prompt before the loop), so even a turn that
      // never terminates leaves it on disk. A failed send never reaches here.
      writer.persistUserLine(conv.key, {
        type: "user",
        at,
        text,
        images: images.length > 0 ? images : undefined,
      });
    } catch (e) {
      markIdle(info);
      const message = String(e).replace(/^[A-Z_]+:\s*/, "");
      // The backend did not receive this round: the ghost message that was just inserted into the UI is taken back, the content goes back into the input box and the reason stays on the error banner of the session. Otherwise the UI hangs on a message that will never be answered.
      updateConv(conv.key, (c) => ({
        ...c,
        error: message,
        errorKind: "send",
        entries: c.entries.slice(0, -1),
      }));
      writeComposer(text);
      setPendingImages(images);
    }
  }

  function abort() {
    const info = activeConv?.sessionId;
    if (!info) return;
    void agentApi
      .abort(info)
      .then((live) => {
        if (live) return;
        // The backend has no such session (the process restarted — a dev
        // rebuild or a replaced binary): no terminal event can ever arrive,
        // so the panel clears its own busy state. A silent no-op here kept
        // the panel on "generating" forever with a stop button that did
        // nothing — the one state where stop genuinely cannot work.
        markIdle(info);
        showToast("会话已失效,已停止等待(重新发送会开启新会话)");
      })
      .catch((e) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")));
  }

  return { send, sendEdited, abort, addImages, revealSentBubble };
}
