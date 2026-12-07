import { useEffect, useState } from "react";
import { agentApi } from "@/lib/tauri";
import type { CodeProjectRef } from "@/state/appStore";

/**
 * The code project's `@` index (CC's ls-files snapshot plus its directory
 * names). Loaded per workdir; a stale fetch is dropped by comparing the path
 * before writing (the project can change while the walk runs). Null outside
 * code mode (or before the list is in) — the caller treats both as "no index".
 */
export interface ProjectEntries {
  files: string[];
  dirs: string[];
}

export function useProjectFiles(
  mode: "study" | "code" | "invest",
  codeProject: CodeProjectRef | null,
): ProjectEntries | null {
  const [entries, setEntries] = useState<ProjectEntries | null>(null);
  useEffect(() => {
    if (mode !== "code" || !codeProject?.path) {
      setEntries(null);
      return;
    }
    const workdir = codeProject.path;
    let cancelled = false;
    void agentApi
      .listProjectEntries(workdir)
      .then((index) => {
        if (!cancelled) setEntries(index);
      })
      .catch(() => {
        if (!cancelled) setEntries({ files: [], dirs: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [mode, codeProject?.path]);
  return entries;
}
