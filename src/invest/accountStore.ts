/**
 * The Longbridge account store: the single writer of the mirrored watchlist
 * and the live account view. Account data is separate from the local library
 * and chart state (invest store), and is never persisted beyond the mirror.
 */

import { create } from "zustand";
import { investApi } from "@/lib/tauri";
import { pickWatchlistGroup, watchlistChanged } from "./account";
import { investModeActive } from "./mode";
import type { InvestAccountView, InvestWatchlistView } from "./types";

interface InvestAccountState {
  /** The mirrored Longbridge watchlist (offline-readable). */
  watchlist: InvestWatchlistView | null;
  /** The selected watchlist group id. */
  watchlistGroupId: string;
  watchlistError: string | null;
  /** The live account view (assets + positions); null until opened. */
  account: InvestAccountView | null;
  accountBusy: boolean;
  accountError: string | null;

  /** Reads the local mirror (no network). */
  loadCachedWatchlist: () => Promise<void>;
  /** Refreshes the mirror from Longbridge; true when the groups changed. */
  refreshWatchlist: () => Promise<boolean>;
  setWatchlistGroup: (id: string) => void;
  loadAccount: (refresh?: boolean) => Promise<void>;
}

let accountGeneration = 0;

export const useInvestAccountStore = create<InvestAccountState>((set, get) => ({
  watchlist: null,
  watchlistGroupId: "",
  watchlistError: null,
  account: null,
  accountBusy: false,
  accountError: null,

  loadCachedWatchlist: async () => {
    try {
      const view = await investApi.longbridgeWatchlist(false);
      set({
        watchlist: view,
        watchlistGroupId: pickWatchlistGroup(view, get().watchlistGroupId),
      });
    } catch {
      // Offline or before the first sync: the list falls back to the local
      // watch flags until a refresh succeeds.
    }
  },

  refreshWatchlist: async () => {
    if (!investModeActive()) return false;
    try {
      const next = await investApi.longbridgeWatchlist(true);
      const changed = watchlistChanged(get().watchlist, next);
      set({
        watchlist: next,
        watchlistGroupId: pickWatchlistGroup(next, get().watchlistGroupId),
        watchlistError: null,
      });
      return changed;
    } catch (e) {
      set({ watchlistError: String(e) });
      return false;
    }
  },

  setWatchlistGroup: (id) => set({ watchlistGroupId: id }),

  loadAccount: async (refresh = false) => {
    if (!investModeActive()) return;
    const gen = ++accountGeneration;
    set({ accountBusy: true });
    try {
      const account = await investApi.longbridgeAccount(refresh);
      if (gen !== accountGeneration) return;
      set({ account, accountError: null, accountBusy: false });
    } catch (e) {
      if (gen !== accountGeneration) return;
      set({ accountError: String(e), accountBusy: false });
    }
  },
}));
