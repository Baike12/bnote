import { useEffect, useRef, type ReactNode } from "react";
import type { Conv } from "./model";

/**
 * The floating auxiliary-session popup (a mid-conversation side question):
 * anchored bottom-right over the agent panel at half its width and height,
 * while the main conversation stays visible behind it. Esc collapses it with
 * one press, whatever mode its composer is in (vim insert/visual included), as
 * does the header's close button. The only Esc it yields is the completion
 * popup's own (while a suggestion list is open, that list closes first).
 *
 * The popup is opened focused in insert mode so a question can be typed right
 * away; requiring an insert→normal Esc before closing made the same key do two
 * different things depending on the vim mode. While the popup is open, an Esc
 * anywhere inside the agent panel (scopeRef) closes it too.
 */
export function AgentForkPopup({
  conv,
  holdEscape = false,
  scopeRef,
  onClose,
  children,
}: {
  conv: Conv;
  /** An inner capture handler (the composer's completion popup) takes this Esc first. */
  holdEscape?: boolean;
  /** The agent panel the popup belongs to: Esc pressed inside it closes the popup. */
  scopeRef?: { readonly current: HTMLElement | null };
  onClose: () => void;
  children: ReactNode;
}) {
  const basedOn = conv.basedOn.trim();
  const sectionRef = useRef<HTMLElement | null>(null);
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

  // Esc outside the popup but inside the agent panel (the main conversation
  // behind it, its header): the popup owns the key while open, so one press
  // closes it without also reaching a vim engine or editor underneath. The
  // popup's own capture handler below deals with events inside it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target;
      if (sectionRef.current && target instanceof Node && sectionRef.current.contains(target)) {
        return;
      }
      const scope = scopeRef?.current;
      if (scope && target instanceof Node && !scope.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, scopeRef]);

  return (
    <section
      ref={sectionRef}
      className="agent-fork-pop"
      role="dialog"
      aria-label="辅助会话弹窗"
      // Capture phase: the composer's vim engine swallows Esc in normal mode
      // (stopPropagation), so a bubble listener would never see the key and the
      // popup would not collapse. Every mode collapses on the first Esc; only
      // the completion popup's inner capture handler (holdEscape) takes it.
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
