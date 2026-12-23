import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { StudyContent } from "@/lib/tauri";
import { forkLabel } from "@/study/agentFork";
import type { AgentImage } from "@/study/agentImages";
import { cloneEntry, entriesToLines, nextConvKey, type Conv } from "./model";
import { historyFromTranscript } from "@/study/transcript";
import type { ComposerController } from "./AgentComposer";
import type { PanelEditing } from "./useSendPath";
import type { useSessionFlow } from "./useSessionFlow";

/**
 * Rewriting the last question (edit + resend) and forking an auxiliary
 * session from a message.
 */
export function useEditPath(args: {
  activeConv: Conv | null;
  editing: PanelEditing | null;
  setEditing: (editing: PanelEditing | null) => void;
  composerRef: RefObject<ComposerController | null>;
  pendingImagesRef: RefObject<AgentImage[]>;
  setInput: Dispatch<SetStateAction<string>>;
  setPendingImages: Dispatch<SetStateAction<AgentImage[]>>;
  setSuggestTrigger: (trigger: null) => void;
  editSubmittingRef: RefObject<boolean>;
  showToast: (msg: string) => void;
  startSession: ReturnType<typeof useSessionFlow>["startSession"];
  setConvs: Dispatch<SetStateAction<Conv[]>>;
  /** Route the new auxiliary conversation into the floating side-question popup. */
  openForked: (key: string) => void;
  materialContent: StudyContent | null;
}) {
  // Callbacks handed to memoized transcript rows must keep one identity across
  // streaming updates; the active conversation object is replaced every frame,
  // so read it through the latest-args ref instead of capturing it.
  const latest = useRef(args);
  latest.current = args;

  /**
   * Loads the last user message into the composer to rewrite and resend it.
   *
   * The draft in the box is stashed, not copied: cancel (or leaving the
   * conversation) puts it back. Only the last user message is offered — an
   * older one would take every later turn with it.
   */
  const beginEdit = useCallback((index: number) => {
    const {
      activeConv,
      editing,
      editSubmittingRef,
      showToast,
      composerRef,
      pendingImagesRef,
      setEditing,
      setInput,
      setPendingImages,
      setSuggestTrigger,
    } = latest.current;
    const conv = activeConv;
    if (!conv || conv.agent || editSubmittingRef.current) return;
    if (!conv.sessionId) {
      showToast("会话未就绪,不能编辑这条消息");
      return;
    }
    const entry = conv.entries[index];
    if (!entry || entry.role !== "user") return;
    if (editing && editing.convKey === conv.key && editing.index === index) {
      composerRef.current?.focus();
      return;
    }
    // A second target keeps the draft from before the first edit: the stash
    // is always "what the user was writing", never the message being edited.
    const stash =
      editing && editing.convKey === conv.key
        ? editing.stash
        : { text: composerRef.current?.text() ?? "", images: pendingImagesRef.current };
    setEditing({ convKey: conv.key, index, stash });
    // Text and images are one document (see @/agent/attachments), so the
    // message being rewritten is restored as a whole.
    const images = entry.images ?? [];
    if (composerRef.current) composerRef.current.setContent(entry.text, images);
    else {
      setInput(entry.text);
      setPendingImages(images);
    }
    setSuggestTrigger(null);
    composerRef.current?.focus();
    // A programmatic edit must leave the box ready to type: in vim normal
    // mode the loaded text would be a motion surface, not a prompt.
    composerRef.current?.enterInsert();
  }, []);

  /** Drops the edit and gives the composer its own draft back. */
  function cancelEdit() {
    const { editing, editSubmittingRef, setEditing, composerRef, setInput, setPendingImages } =
      latest.current;
    if (!editing || editSubmittingRef.current) return;
    setEditing(null);
    const { text, images } = editing.stash;
    if (composerRef.current) composerRef.current.setContent(text, images);
    else {
      setInput(text);
      setPendingImages(images);
    }
    composerRef.current?.focus();
  }

  // Leaving the conversation abandons the edit: the draft hook clears the
  // edit state and loads the next conversation's own draft (the abandoned
  // conversation keeps its stashed draft in the draft store).

  /**
   * Fork an auxiliary session from the message at index: the prefix of the
   * history is copied, the original session stays untouched. The forked
   * session has its own record file (the prefix is written into it first),
   * so it can be continued after a close and a reopen.
   */
  const forkFrom = useCallback((index: number) => {
    const {
      activeConv: src,
      materialContent,
      openForked,
      showToast,
      startSession,
      setConvs,
    } = latest.current;
    if (!src) return;
    if (!src.sessionId) {
      showToast("会话未就绪,不能分叉");
      return;
    }
    const origin = src.entries[index];
    if (!origin) return;
    const label = origin.text.trim() || (origin.images?.length ? "[图片]" : "");
    const prefix = src.entries.slice(0, index + 1).map(cloneEntry);
    const seedLines = entriesToLines(prefix);
    const conv: Conv = {
      key: nextConvKey(),
      sessionId: null,
      entries: prefix,
      label: `↳ ${forkLabel(label)}`,
      parent: src.key,
      basedOn: forkLabel(label, 40),
      forkAt: prefix.length,
      titleSource: "first-message",
      mcpErrors: [],
      transcriptPath: null,
      sessionFileId: null,
      // The auxiliary session reuses the model config of the source session: a fork must not change the model.
      model: src.model,
      selection: src.selection ?? null,
      usage: null,
      compacting: null,
      todos: [],
      goal: null,
    };
    setConvs((prev) => [...prev, conv]);
    openForked(conv.key);
    void startSession(conv.key, materialContent, {
      history: historyFromTranscript(seedLines),
      seedLines,
      model: src.model ?? undefined,
      selection: src.selection ?? null,
      // The parent relation goes into the new file: after a restart it hangs this auxiliary session back onto the main session.
      forkMeta: {
        parent: src.sessionFileId,
        basedOn: conv.basedOn,
        forkAt: prefix.length,
        title: conv.label,
      },
    });
  }, []);

  return { beginEdit, cancelEdit, forkFrom };
}
