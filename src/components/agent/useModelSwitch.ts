import { useCallback, useMemo, type RefObject } from "react";
import {
  agentApi,
  type AgentConfig,
  type AgentMode,
  type ModelSelection,
  type SessionModelConfig,
} from "@/lib/tauri";
import type { Conv } from "./model";
import { resolveSelection, sessionSelection } from "./modelSelection";
import type { TranscriptWriter } from "./transcriptWriter";

/**
 * Switching the model / thinking level of the active conversation and the
 * footnote values that report what it is actually running on.
 */
export function useModelSwitch(args: {
  activeConv: Conv | null;
  agentConfig: AgentConfig | null;
  /** The panel's agent mode: fresh sessions resolve their own mode's default. */
  mode: AgentMode;
  activeKeyRef: RefObject<string | null>;
  convsRef: RefObject<Conv[]>;
  selectionByConvRef: RefObject<Map<string, ModelSelection>>;
  modelSeqRef: RefObject<Map<string, number>>;
  modelChainRef: RefObject<Map<string, Promise<void>>>;
  modelByConvRef: RefObject<Map<string, SessionModelConfig | null>>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  writer: TranscriptWriter;
  showToast: (msg: string) => void;
}) {
  const {
    activeConv,
    agentConfig,
    mode,
    activeKeyRef,
    convsRef,
    selectionByConvRef,
    modelSeqRef,
    modelChainRef,
    modelByConvRef,
    updateConv,
    writer,
    showToast,
  } = args;

  /**
   * Switches the model / thinking level of the active conversation.
   *
   * A session that is already up swaps on the backend (the next provider round
   * uses it) and the new snapshot is appended to its record, so a restart
   * restores the same model. A conversation that has not started yet only
   * remembers the choice; its start sends it.
   */
  const changeModel = useCallback(
    (selection: ModelSelection) => {
      const key = activeKeyRef.current;
      if (!key) return;
      const conv = convsRef.current.find((c) => c.key === key);
      if (!conv) return;
      // What the chip showed before this pick: a refused swap goes back to it.
      const previous = selectionByConvRef.current.get(key) ?? conv.selection ?? null;
      selectionByConvRef.current.set(key, selection);
      updateConv(key, (c) => ({ ...c, selection }));
      if (!conv.sessionId) return;
      const sessionId = conv.sessionId;
      const seq = (modelSeqRef.current.get(key) ?? 0) + 1;
      modelSeqRef.current.set(key, seq);
      const swap = async () => {
        try {
          const res = await agentApi.setSessionModel(sessionId, selection);
          // A newer pick has been made while this one was in flight: its
          // request owns the chip, the record and the backend from now on.
          if (modelSeqRef.current.get(key) !== seq) return;
          const current = convsRef.current.find((c) => c.key === key);
          if (!current || current.sessionId !== sessionId) return;
          modelByConvRef.current.set(key, res.model);
          selectionByConvRef.current.set(key, res.selection);
          updateConv(key, (c) => ({ ...c, model: res.model, selection: res.selection }));
          writer.persistModelLine(key, res.model);
        } catch (e) {
          // Only the newest pick rolls back; an older failure says nothing about
          // the model the session ended up on.
          if (modelSeqRef.current.get(key) !== seq) return;
          const current = convsRef.current.find((c) => c.key === key);
          if (current && current.sessionId === sessionId) {
            if (previous) selectionByConvRef.current.set(key, previous);
            else selectionByConvRef.current.delete(key);
            updateConv(key, (c) => ({ ...c, selection: previous }));
          }
          showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        }
      };
      // Serialised per conversation: the backend applies `set_model` in arrival
      // order, so unordered requests could leave it on an earlier pick.
      const chain = (modelChainRef.current.get(key) ?? Promise.resolve()).then(swap);
      modelChainRef.current.set(key, chain);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showToast, updateConv, writer],
  );

  // The footnote shows the model config of **this session**: a setting change
  // does not affect a session that is already open, showing the current
  // settings would lie. Before a session exists the picker offers the saved
  // default (and the choice is what its start will send).
  const activeSelection = useMemo(() => {
    const key = activeConv?.key;
    // The ref is the immediate writer (a swap is reflected before the backend
    // answers); the conv's field is the state that survives a rollback.
    const own = key ? (selectionByConvRef.current.get(key) ?? activeConv?.selection) : undefined;
    return sessionSelection(agentConfig, own, activeConv?.model, mode);
  }, [
    agentConfig,
    activeConv?.key,
    activeConv?.selection,
    activeConv?.model,
    selectionByConvRef,
    mode,
  ]);
  const contextLimit =
    activeConv?.model?.contextWindow ??
    resolveSelection(agentConfig, activeSelection, mode)?.model.context_window ??
    0;
  const activeUsage = activeConv?.usage ?? null;

  return { changeModel, activeSelection, contextLimit, activeUsage };
}
