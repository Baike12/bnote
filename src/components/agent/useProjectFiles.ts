import { useEffect, useState } from "react";
import { agentApi } from "@/lib/tauri";
import type { CodeProjectRef } from "@/state/appStore";

/**
 * The code project's file index for `@` completion (CC's ls-files snapshot).
 * Loaded per workdir; a stale fetch is dropped by comparing the path before
 * writing (the project can change while the walk runs). Null outside code
 * mode (or before the list is in) — the caller treats both as "no index".
 */
export function useProjectFiles(
  mode: "study" | "code" | "invest",
  codeProject: CodeProjectRef | null,
): string[] | null {
  const [projectFiles, setProjectFiles] = useState<string[] | null>(null);
  useEffect(() => {
    if (mode !== "code" || !codeProject?.path) {
      setProjectFiles(null);
      return;
    }
    const workdir = codeProject.path;
    let cancelled = false;
    void agentApi
      .listProjectFiles(workdir)
      .then((files) => {
        if (!cancelled) setProjectFiles(files);
      })
      .catch(() => {
        if (!cancelled) setProjectFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, codeProject?.path]);
  return projectFiles;
}
