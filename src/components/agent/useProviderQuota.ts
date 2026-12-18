import { useEffect, useState } from "react";
import { agentApi, type ProviderQuota } from "@/lib/tauri";

/** The gateway quota moves slowly; refresh on demand (a finished request) and on this beat. */
const QUOTA_REFRESH_MS = 60_000;

/**
 * The active provider's remaining quota. A provider switch drops the old
 * figure immediately (the state remembers which provider it belongs to), a
 * failed refresh keeps the last good one, and a stale response never lands
 * after the provider changed.
 */
export function useProviderQuota(
  providerId: string | null,
  refreshKey: number,
): ProviderQuota | null {
  const [cached, setCached] = useState<{ providerId: string; quota: ProviderQuota } | null>(null);

  useEffect(() => {
    if (!providerId) return;
    let cancelled = false;
    const load = () => {
      void agentApi
        .providerQuota(providerId)
        .then((quota) => {
          if (cancelled || quota.providerId !== providerId) return;
          setCached({ providerId, quota });
        })
        .catch(() => {
          // A gateway without a quota API (or a transient failure) leaves the
          // indicator hidden instead of surfacing an error in the footer.
        });
    };
    load();
    const timer = globalThis.setInterval(load, QUOTA_REFRESH_MS);
    return () => {
      cancelled = true;
      globalThis.clearInterval(timer);
    };
  }, [providerId, refreshKey]);

  return providerId && cached?.providerId === providerId ? cached.quota : null;
}
