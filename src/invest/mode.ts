import { useAppStore } from "@/state/appStore";

/**
 * Longbridge fetches only run while the invest mode is on screen. Leaving the
 * mode keeps the frontend silent; a background agent keeps working because it
 * calls the Rust tools directly, never through these stores.
 */
export function investModeActive(): boolean {
  return useAppStore.getState().mode === "invest";
}
