import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { AgentPanelCommandRequest } from "@/state/appStore";
import { imeOnComposerFocus } from "@/editor/imeSwitch";
import { MAX_IMAGES_PER_MESSAGE, type AgentImage } from "@/study/agentImages";
import type { SuggestTrigger } from "@/agent/suggest";
import type { ComposerController } from "./AgentComposer";
import type { Conv } from "./model";
import type { SubagentRun } from "./subagents";
import { agentApi } from "@/lib/tauri";

/**
 * The global panel commands (focus the box, `/`, new, fork, back, attach
 * images, creative toggle, history), the subagent stop button and the history
 * drawer's focus handoff.
 */
export function usePanelCommands(args: {
  command: AgentPanelCommandRequest | null;
  lastCommandSeq: RefObject<number>;
  active: boolean;
  insertIntoInput: (block: string) => void;
  openSlashCommands: () => void;
  suggestTrigger: SuggestTrigger | null;
  /** The popup's slash-command plumbing: the shortcut targets the popup while it is open. */
  openPopupSlashCommands: () => void;
  popupSuggestTrigger: SuggestTrigger | null;
  activeConv: Conv | null;
  parentConv: Conv | null;
  showToast: (msg: string) => void;
  forkFrom: (index: number) => void;
  /** Cycle this mode's model provider and remember it for new sessions. */
  switchProvider: () => void;
  activateConv: (key: string) => void;
  pendingImages: AgentImage[];
  setRestartNonce: Dispatch<SetStateAction<number>>;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  historyOpen: boolean;
  setCreativeMode: (on: boolean) => void;
  creativeModeRef: RefObject<boolean>;
  composerRef: RefObject<ComposerController | null>;
  historyRef: RefObject<HTMLDivElement | null>;
  historyFocusPending: RefObject<boolean>;
  convsRef: RefObject<Conv[]>;
  /** Whether the floating auxiliary-session popup is open. */
  popupOpen: boolean;
  /** Focus the popup's composer (pressing the fork shortcut again). */
  focusPopup: () => void;
  /** Close the floating auxiliary-session popup. */
  closePopup: () => void;
}) {
  const {
    command,
    lastCommandSeq,
    active,
    insertIntoInput,
    openSlashCommands,
    suggestTrigger,
    openPopupSlashCommands,
    popupSuggestTrigger,
    activeConv,
    parentConv,
    showToast,
    forkFrom,
    switchProvider,
    activateConv,
    pendingImages,
    setRestartNonce,
    setHistoryOpen,
    historyOpen,
    setCreativeMode,
    creativeModeRef,
    composerRef,
    historyRef,
    historyFocusPending,
    convsRef,
    popupOpen,
    focusPopup,
    closePopup,
  } = args;

  /**
   * Stop one agent: the command is addressed by (parent session, agent id), so
   * the owner of the run is looked up in the live convs rather than carried on
   * the card.
   */
  const stopAgent = useCallback(
    (run: SubagentRun) => {
      const owner = convsRef.current.find((conv) =>
        conv.agents?.some((agent) => agent.agentId === run.agentId),
      );
      const sessionId = owner?.sessionId;
      if (!sessionId) return;
      void agentApi
        .stopSubagent(sessionId, run.agentId)
        .catch((e) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")));
    },
    [showToast, convsRef],
  );

  /** Hand the focus to the history list: the first session, without a session the drawer itself. */
  const focusHistory = useCallback(() => {
    const first = historyRef.current?.querySelector<HTMLButtonElement>(".agent-history-item");
    (first ?? historyRef.current)?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Shortcut / command → panel action. The signal carries only the kind; the concrete session and the input box are private state of the panel.
  useEffect(() => {
    const cmd = command;
    if (!cmd || cmd.seq === lastCommandSeq.current) return;
    // A command issued while this panel was in the background is consumed by
    // the panel that was on screen; ignoring the sequence here keeps a stale
    // "new session" from firing when this panel comes back.
    if (!active) {
      lastCommandSeq.current = cmd.seq;
      return;
    }
    lastCommandSeq.current = cmd.seq;
    // Focusing the input box = explicitly entering the Chinese writing box: even when it already has the focus (the shortcut pressed again and again, the user switched back to English inside the box) the IME is pulled back to Chinese.
    const focusInput = () => {
      composerRef.current?.focus();
      imeOnComposerFocus(true);
    };
    switch (cmd.kind) {
      case "focus-input":
        // The quote goes in before the focus so the box opens already holding
        // the code (one action: quote + focus).
        if (cmd.insert) insertIntoInput(cmd.insert);
        focusInput();
        break;
      case "slash-command":
        // The floating auxiliary popup owns the keyboard while it is open:
        // the shortcut inserts the slash and opens the picker in the popup's
        // composer, never in the main box behind it. Pressing it again while
        // the picker is already open must not stack a second slash.
        if (popupOpen) {
          if (popupSuggestTrigger?.kind === "skill") focusPopup();
          else openPopupSlashCommands();
          break;
        }
        // Pressing it again while the picker is already open must not stack a
        // second slash: it only puts the caret back into the box.
        if (suggestTrigger?.kind === "skill") focusInput();
        else openSlashCommands();
        break;
      case "new":
        setHistoryOpen(false);
        setRestartNonce((n) => n + 1);
        focusInput();
        break;
      case "fork": {
        // The shortcut is also the popup's "bring it forward": while a side
        // question is open it only takes the focus instead of forking again.
        if (popupOpen) {
          focusPopup();
          return;
        }
        if (!activeConv || activeConv.entries.length === 0) {
          showToast("当前会话还没有消息可分叉");
          return;
        }
        // The new auxiliary conversation opens in the bottom-right popup and
        // the popup's own mount effect focuses its composer.
        forkFrom(activeConv.entries.length - 1);
        break;
      }
      case "back": {
        if (popupOpen) {
          closePopup();
          return;
        }
        if (!parentConv) {
          showToast("当前不是辅助会话");
          return;
        }
        activateConv(parentConv.key);
        focusInput();
        break;
      }
      case "attach-images": {
        const incoming = cmd.images ?? [];
        if (incoming.length === 0) break;
        const room = MAX_IMAGES_PER_MESSAGE - pendingImages.length;
        if (room <= 0) {
          showToast(`一次最多 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
          break;
        }
        if (incoming.length > room) {
          showToast(`一次最多 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
        }
        // The composer document owns the attachments; the panel's mirror
        // follows it (see AgentComposer / @/agent/attachments).
        composerRef.current?.insertImages(incoming.slice(0, room));
        focusInput();
        break;
      }
      case "toggle-creative":
        setCreativeMode(!creativeModeRef.current);
        focusInput();
        break;
      case "switch-provider":
        switchProvider();
        break;
      case "history":
        historyFocusPending.current = true;
        // Pressing it again while the drawer is already open hands the focus into it right away.
        if (historyOpen) focusHistory();
        else setHistoryOpen(true);
        break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    command,
    activeConv,
    parentConv,
    forkFrom,
    switchProvider,
    historyOpen,
    focusHistory,
    showToast,
    pendingImages,
    activateConv,
    setCreativeMode,
    insertIntoInput,
    openSlashCommands,
    suggestTrigger,
    openPopupSlashCommands,
    popupSuggestTrigger,
    active,
    popupOpen,
    focusPopup,
    closePopup,
  ]);

  // Once the history drawer is open the focus goes to the list, Tab / Enter work right away.
  useEffect(() => {
    if (!historyOpen || !historyFocusPending.current) return;
    historyFocusPending.current = false;
    focusHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyOpen, focusHistory]);

  return { stopAgent, focusHistory };
}
