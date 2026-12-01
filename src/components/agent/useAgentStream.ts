import { useRef } from "react";
import type { AgentEvent } from "@/lib/tauri";
import { createStreamHandler, type StreamContext } from "./streamEvents";

/**
 * The event handler: a backend event goes to the conversation that owns the
 * session, even when it is not the one on screen. The rules live in
 * `streamEvents`; the caller supplies the panel's state and callbacks.
 *
 * Created once (the handler closes over refs, so a render never re-binds it).
 */
export function useAgentStream(options: StreamContext) {
  const streamRef = useRef<((sessionId: string, event: AgentEvent) => void) | null>(null);
  if (!streamRef.current) streamRef.current = createStreamHandler(options);
  return streamRef.current;
}
