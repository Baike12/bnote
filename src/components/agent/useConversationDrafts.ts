import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { agentDrafts, draftKeyFor, isDraftEmpty, type AgentDraft } from "./agentDrafts";
import type { ComposerController } from "./AgentComposer";
import type { Conv } from "./model";

/**
 * Keeps one conversation view's composer in sync with the per-conversation
 * draft store (`agentDrafts`).
 *
 * One view (the main panel or the side-question popup) is reused as the user
 * switches between conversations. When the active conversation's draft slot
 * changes, the view's live draft is flushed under the old slot and the new
 * conversation's draft is written back into the composer before paint, so no
 * keystroke lands in the wrong conversation and no draft is lost to a switch.
 *
 * `sync` is called by the view's input plumbing on every change. While an edit
 * is open (`editingRef` non-null) the composer shows the message being
 * rewritten, not the draft: the draft store already holds the stashed draft,
 * so changes are not written until the edit ends.
 */

export interface ConversationDraftsArgs {
  /** The panel's scope identity (binding key), so drafts never leak across scopes. */
  scopeKey: string;
  /** The conversation this view currently shows. */
  conv: Conv | null;
  composerRef: RefObject<ComposerController | null>;
  /** The view's open edit (its `convKey` says which conversation it belongs to); null = none. */
  editingRef: RefObject<{ convKey: string } | null>;
  /** Abandons the open edit when the view moves to another conversation. */
  clearEditing: () => void;
  /** The view's content when its composer editor is not mounted. */
  fallback: () => AgentDraft;
  /** Applies a loaded draft to the view's mirrors (input, images, suggestion, history walk). */
  onLoad: (draft: AgentDraft | null) => void;
}

export interface ConversationDraftsController {
  /** Stores the composer's live draft (or the given one) under the current slot. */
  sync: (draft?: AgentDraft) => void;
  /** Drops the current conversation's stored draft (after an edit was sent). */
  clear: () => void;
  /** Called when the composer editor mounts: lets the load effect run with a live editor. */
  markReady: () => void;
}

/** The unsent draft currently in the composer (text without attachment tokens + images). */
export function readComposerDraft(composer: ComposerController): AgentDraft {
  return { text: composer.text(), images: composer.images() };
}

export function useConversationDrafts(args: ConversationDraftsArgs): ConversationDraftsController {
  const { scopeKey, conv, composerRef, editingRef, clearEditing } = args;
  const onLoadRef = useRef(args.onLoad);
  onLoadRef.current = args.onLoad;
  const fallbackRef = useRef(args.fallback);
  fallbackRef.current = args.fallback;
  const clearEditingRef = useRef(clearEditing);
  clearEditingRef.current = clearEditing;

  // A mount counter, not a boolean: the popup's composer unmounts on Esc and
  // mounts again on reopen, and each new editor must trigger another pass.
  const [ready, setReady] = useState(0);
  const markReady = useCallback(() => setReady((n) => n + 1), []);

  const draftKey = draftKeyFor(scopeKey, conv);
  const convKey = conv?.key ?? null;
  const draftKeyRef = useRef<string | null>(null);
  /** The slot the composer currently shows; undefined until the first load. */
  const appliedKeyRef = useRef<string | null | undefined>(undefined);
  const appliedConvKeyRef = useRef<string | null>(null);
  const appliedScopeRef = useRef<string | null>(null);

  const sync = useCallback(
    (draft?: AgentDraft) => {
      if (editingRef.current !== null) return;
      const key = draftKeyRef.current;
      if (!key) return;
      const value =
        draft ??
        (composerRef.current ? readComposerDraft(composerRef.current) : fallbackRef.current());
      agentDrafts.set(key, isDraftEmpty(value) ? null : value);
    },
    [composerRef, editingRef],
  );

  const clear = useCallback(() => {
    const key = draftKeyRef.current;
    if (key) agentDrafts.set(key, null);
  }, []);

  useLayoutEffect(() => {
    const composer = composerRef.current;
    // The editor is created in the composer's own effect after this layout
    // pass; wait for its markReady bump instead of dropping the draft.
    if (!composer && draftKey !== null) return;
    const nextKey = draftKey;
    const nextConvKey = convKey;
    const prevKey = appliedKeyRef.current;
    const prevConvKey = appliedConvKeyRef.current;
    const sameScope = appliedScopeRef.current === scopeKey;
    const first = prevKey === undefined;
    if (!first && prevKey === nextKey && prevConvKey === nextConvKey) return;

    const openEdit = editingRef.current;
    const editOfOtherConv = openEdit !== null && openEdit.convKey !== nextConvKey;
    if (editOfOtherConv) clearEditingRef.current();

    // The same conversation changed its draft slot (a fresh session gained its
    // record id): keep the live composer and move what is stored with it.
    if (
      !first &&
      sameScope &&
      prevKey !== null &&
      nextKey !== null &&
      prevConvKey === nextConvKey
    ) {
      if (openEdit === null && composer) {
        const current = readComposerDraft(composer);
        agentDrafts.set(nextKey, isDraftEmpty(current) ? null : current);
        if (prevKey !== nextKey) agentDrafts.set(prevKey, null);
      } else {
        agentDrafts.move(prevKey, nextKey);
      }
      draftKeyRef.current = nextKey;
      appliedKeyRef.current = nextKey;
      appliedConvKeyRef.current = nextConvKey;
      appliedScopeRef.current = scopeKey;
      return;
    }

    // Leaving a conversation: flush its live draft. An open edit means the
    // box holds the message being rewritten; the stashed draft is already
    // stored under the old slot.
    if (!first && prevKey !== null && openEdit === null && composer) {
      const current = readComposerDraft(composer);
      agentDrafts.set(prevKey, isDraftEmpty(current) ? null : current);
    }

    draftKeyRef.current = nextKey;
    appliedKeyRef.current = nextKey;
    appliedConvKeyRef.current = nextConvKey;
    appliedScopeRef.current = scopeKey;

    const draft = nextKey ? agentDrafts.get(nextKey) : null;
    onLoadRef.current(draft);
    if (!composer) return;
    if (draft && !isDraftEmpty(draft)) composer.setContent(draft.text, draft.images);
    else composer.setText("");
  }, [draftKey, convKey, scopeKey, ready, composerRef, editingRef]);

  return { sync, clear, markReady };
}
