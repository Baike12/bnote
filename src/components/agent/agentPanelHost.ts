/**
 * The mounted panel's host, and the moves it makes between hosts.
 *
 * `AgentWorkspace` keeps a panel alive by re-parenting its portal container:
 * leaving the scope parks the container in the hidden host, coming back moves
 * it into the layout's column. The React tree survives the move, but the
 * browser's scroll state inside it does not — a re-parented mount comes back
 * with every scroll offset at 0, and no scroll event announces it (measured
 * 2026-12-01: the transcript sat at 8360 and read 0 in the hidden host, with
 * the widget's own listener silent). The scroll owners inside a panel therefore
 * keep their place in their own memory and put the view back when the
 * workspace says the mount moved.
 */
const listeners = new Map<string, Set<() => void>>();

/**
 * Listen for the workspace re-parenting the mount of `key` (the panel's scope
 * key). Returns the unsubscribe; the last listener of a key releases the key.
 */
export function onPanelHostMoved(key: string, listener: () => void): () => void {
  let subs = listeners.get(key);
  if (subs === undefined) {
    subs = new Set();
    listeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs.delete(listener);
    if (subs.size === 0) listeners.delete(key);
  };
}

/** The workspace announces a move, right after the mount is in its new host. */
export function notifyPanelHostMoved(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}
