import type { ReactNode } from "react";
import type { Conv } from "./model";

/** The popup's view of the composer it hosts: where the editor lives and its vim mode. */
export interface ForkComposer {
  view(): { contentDOM: HTMLElement } | null;
  mode(): "normal" | "insert" | "visual" | null;
}

/**
 * The floating auxiliary-session popup (a mid-conversation side question):
 * anchored bottom-right over the agent panel at half its width and height,
 * while the main conversation stays visible behind it. Esc collapses it, as
 * does the header's close button — except a focused composer in vim insert
 * or visual mode owns Esc to leave that mode first; only normal mode (or
 * focus outside the editor) collapses the popup.
 */
export function AgentForkPopup({
  conv,
  holdEscape = false,
  composerRef,
  onClose,
  children,
}: {
  conv: Conv;
  /** An inner capture handler (the composer's completion popup) takes this Esc first. */
  holdEscape?: boolean;
  /** The popup conversation's composer; omitted when there is no editor. */
  composerRef?: { readonly current: ForkComposer | null };
  onClose: () => void;
  children: ReactNode;
}) {
  const basedOn = conv.basedOn.trim();
  /** Focus in the composer editor while vim insert/visual mode owns Esc. */
  const composerTakesEscape = (event: { target: EventTarget | null }) => {
    const composer = composerRef?.current;
    const view = composer?.view();
    if (!composer || !view || !(event.target instanceof Node)) return false;
    if (!view.contentDOM.contains(event.target)) return false;
    const mode = composer.mode();
    // Vim off (null) has no mode to leave, so Esc keeps its popup meaning.
    return mode === "insert" || mode === "visual";
  };
  const closeOnEscape = (event: {
    key: string;
    preventDefault(): void;
    stopPropagation(): void;
  }) => {
    if (event.key !== "Escape") return false;
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return true;
  };
  return (
    <section
      className="agent-fork-pop"
      role="dialog"
      aria-label="辅助会话弹窗"
      // Capture phase: the composer's vim engine swallows Esc in normal mode
      // (stopPropagation), so a bubble listener would never see the key and the
      // popup would not collapse. In insert/visual mode Esc is released to the
      // engine (it leaves the mode) and the popup stays. While the completion
      // popup is open it is the one that closes first (the composer host's
      // capture handler consumes that Esc).
      onKeyDownCapture={(event) => {
        if (holdEscape) return;
        if (composerTakesEscape(event)) return;
        closeOnEscape(event);
      }}
      // Fallback for focus outside the composer while the completion popup is
      // open elsewhere; a consumed Esc never reaches here.
      onKeyDown={(event) => {
        if (holdEscape && !composerTakesEscape(event)) closeOnEscape(event);
      }}
    >
      <div className="agent-fork-head">
        <span className="agent-aux-badge">辅助会话</span>
        <span className="agent-fork-title" title={basedOn ? `基于「${basedOn}」` : conv.label}>
          {conv.label}
        </span>
        <button
          className="icon-btn agent-fork-close"
          title="收起弹窗 (Esc)"
          aria-label="收起弹窗"
          onClick={onClose}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      {children}
    </section>
  );
}
