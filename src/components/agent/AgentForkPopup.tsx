import type { ReactNode } from "react";
import type { Conv } from "./model";

/**
 * The floating auxiliary-session popup (a mid-conversation side question):
 * anchored bottom-right over the agent panel at half its width and height,
 * while the main conversation stays visible behind it. Esc collapses it, as
 * does the header's close button.
 */
export function AgentForkPopup({
  conv,
  holdEscape = false,
  onClose,
  children,
}: {
  conv: Conv;
  /** An inner capture handler (the composer's completion popup) takes this Esc first. */
  holdEscape?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const basedOn = conv.basedOn.trim();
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
      // Capture phase: the composer carries a vim engine whose own capture
      // handler swallows Esc (stopPropagation) in normal mode, so a bubble
      // listener would never see the key and the popup would not collapse.
      // While the completion popup is open it is the one that closes first
      // (the composer host's capture handler consumes that Esc).
      onKeyDownCapture={(event) => {
        if (holdEscape) return;
        closeOnEscape(event);
      }}
      // Fallback for focus outside the composer while the completion popup is
      // open elsewhere; a consumed Esc never reaches here.
      onKeyDown={(event) => {
        if (holdEscape) closeOnEscape(event);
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
