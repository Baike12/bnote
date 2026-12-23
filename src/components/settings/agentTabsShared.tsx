import { useCallback, useEffect, useState } from "react";
import { homeApi, type AgentMode, type AgentModePaths, type SkillSource } from "@/lib/tauri";

export const MODE_LABEL: Record<AgentMode, string> = {
  coding: "编码",
  creative: "创作",
  study: "学习",
  invest: "投资",
};

export const SOURCE_LABEL: Record<SkillSource, string> = {
  vault: "仓库",
  project: "项目",
  home: "家目录",
  custom: "自定义",
  builtin: "内置",
};

/** A path as the page shows it: vault-relative when inside the vault, `~` for home. */
export function displayPath(path: string, vaultPath: string | null): string {
  if (!path) return "";
  if (vaultPath && path.startsWith(`${vaultPath}/`)) return path.slice(vaultPath.length + 1);
  return path.replace(/^\/Users\/[^/]+\//, "~/");
}

/** The mode's resolved paths, re-read after every write (disk is the source of truth). */
export function useModePaths(mode: AgentMode, workdir: string | null) {
  const [paths, setPaths] = useState<AgentModePaths | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void homeApi
      .modePaths(mode, workdir)
      .then((next) => {
        if (cancelled) return;
        setPaths(next);
        setError(null);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
      });
    return () => {
      cancelled = true;
    };
  }, [mode, workdir, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { paths, error, reload };
}

export function AgentLoading({ loadError }: { loadError: string | null }) {
  return (
    <div className="settings-section">
      <div className="settings-empty">
        {loadError ? `Agent 配置加载失败:${loadError}` : "加载中…"}
      </div>
    </div>
  );
}
