import { api } from "@/lib/tauri";
import { todayStamp } from "@/lib/todoStamp";
import { useAppStore } from "@/state/appStore";
import type { DailyDeps, DailyIO } from "./engine";

/** File IO of the Tauri backend; a failed read (file does not exist and the like) folds into null. */
export const tauriIO: DailyIO = {
  async readFile(path) {
    try {
      return await api.readFile(path);
    } catch {
      return null;
    }
  },
  writeFile(path, content) {
    return api.writeFile(path, content);
  },
  async readDir(relPath) {
    try {
      const nodes = await api.readDir(relPath);
      return nodes.filter((n) => n.kind === "file").map((n) => n.name);
    } catch {
      return null; // the Daily directory does not exist and the like: no previous note to roll over from
    }
  },
};

/** Runtime sync dependencies of the app: vault root / today / toast, read live. */
export function runtimeDeps(): DailyDeps {
  return {
    io: tauriIO,
    vaultRoot: () => useAppStore.getState().vaultPath,
    today: () => todayStamp(),
    toast: (msg) => useAppStore.getState().showToast(msg),
  };
}
