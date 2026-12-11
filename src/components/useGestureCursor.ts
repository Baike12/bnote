import { useCallback, useEffect, useRef } from "react";
import { lockGestureCursor, type GestureCursor } from "@/lib/gestureCursor";

/**
 * One gesture cursor for a component: `begin` locks (replacing any lock this
 * component left behind), `end` releases, and unmounting releases too — a
 * viewer closed mid-drag never sees the pointerup that would end the gesture.
 *
 * The lock itself is owned by `lib/gestureCursor`; this hook only ties its
 * lifetime to the component and to the window losing focus (⌘-Tab mid-drag;
 * the gesture cannot continue without focus, and the whole-window lock must
 * not outlive it).
 */
export function useGestureCursor(): {
  begin: (cursor: GestureCursor) => void;
  end: () => void;
} {
  const releaseRef = useRef<(() => void) | null>(null);
  const detachRef = useRef<(() => void) | null>(null);

  const end = useCallback(() => {
    detachRef.current?.();
    detachRef.current = null;
    releaseRef.current?.();
    releaseRef.current = null;
  }, []);

  const begin = useCallback(
    (cursor: GestureCursor) => {
      end();
      releaseRef.current = lockGestureCursor(cursor);
      const onBlur = () => end();
      window.addEventListener("blur", onBlur);
      detachRef.current = () => window.removeEventListener("blur", onBlur);
    },
    [end],
  );

  useEffect(() => () => end(), [end]);

  return { begin, end };
}
