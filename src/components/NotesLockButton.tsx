import { useAppStore } from "@/state/appStore";

/**
 * The notes column's position lock, shown in the status bar right after the
 * focus chips. Locked: the notes stay in their right-hand column and the
 * assistant and content keep swapping the left and middle columns without
 * moving them.
 */
export function NotesLockButton() {
  const locked = useAppStore((s) => s.settings.notesPositionLocked);
  const toggle = useAppStore((s) => s.toggleNotesPositionLocked);
  return (
    <button
      type="button"
      className={`notes-lock-btn${locked ? " locked" : ""}`}
      title={
        locked
          ? "解锁笔记区位置:解锁后笔记区可参与位置交换(⌘⇧E)"
          : "锁定笔记区位置:锁定后笔记区不再参与位置交换(⌘⇧E)"
      }
      aria-label={locked ? "解锁笔记区位置" : "锁定笔记区位置"}
      aria-pressed={locked}
      onClick={() => toggle()}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        {locked ? <path d="M8 11V7a4 4 0 0 1 8 0v4" /> : <path d="M8 11V7a4 4 0 0 1 7.5-2" />}
      </svg>
    </button>
  );
}
