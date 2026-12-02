import { useAppStore } from "@/state/appStore";
import { openProjectAt } from "./commands";
import { useCodeStore } from "./store";
import type { ProjectSessionItem } from "./projectGroups";
import {
  requestRemoteAttach,
  requestSessionRestore,
  setPendingCodeSession,
  setPendingRemoteAttach,
  takePendingCodeSession,
  takePendingRemoteAttach,
} from "./sessionRequest";

/** What a session row must say for the switch: where it lives and who drives it. */
export type SwitchableSession = Pick<ProjectSessionItem, "id" | "workdir" | "origin">;

/**
 * Switch to a saved session.
 *
 * The open project reaches the mounted panel through the one-shot request
 * channel; another checkout is recorded as a pending pick and opened first,
 * and the panel's scope effect consumes it instead of its default "restore
 * the newest session" rule. A phone-driven session attaches to the live one
 * on the Mac rather than restoring a second copy.
 *
 * Shared by the projects sidebar and the session switcher: one owner for the
 * switch, so the two entry points cannot drift (both restore through
 * `restoreFamily(id, sessions, "anchor")`).
 */
export async function openSavedSession(item: SwitchableSession): Promise<boolean> {
  const currentRoot = useCodeStore.getState().project?.root ?? null;
  const showToast = useAppStore.getState().showToast;
  if (item.origin === "remote") {
    if (item.workdir === currentRoot) {
      requestRemoteAttach(item.id);
      return true;
    }
    setPendingRemoteAttach(item.workdir, item.id);
    const ok = await openProjectAt(item.workdir);
    if (!ok) {
      takePendingRemoteAttach(item.workdir);
      showToast("会话所在的项目未能打开");
    }
    return ok;
  }
  if (item.workdir === currentRoot) {
    requestSessionRestore(item.id);
    return true;
  }
  setPendingCodeSession(item.workdir, item.id);
  const ok = await openProjectAt(item.workdir);
  if (!ok) {
    // Drop the pending pick: the checkout did not open, so the next open of
    // that path must use the default landing spot, not this stale click.
    takePendingCodeSession(item.workdir);
    showToast("会话所在的项目未能打开");
  }
  return ok;
}
