import { beforeEach, describe, expect, it, vi } from "vitest";

const investApi = vi.hoisted(() => ({
  longbridgeWatchlist: vi.fn(),
  longbridgeAccount: vi.fn(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, investApi };
});

const appMode = vi.hoisted(() => ({ current: "invest" as string }));
vi.mock("@/state/appStore", () => ({
  useAppStore: { getState: () => ({ mode: appMode.current }) },
}));

import { useInvestAccountStore } from "./accountStore";
import type { InvestAccountView, InvestWatchlistView } from "./types";

const emptyView: InvestWatchlistView = { groups: [], synced_at: null, synced_at_text: null };

const groupView: InvestWatchlistView = {
  groups: [
    {
      id: "1",
      name: "科技",
      items: [
        {
          market: "us",
          code: "NVDA",
          symbol: "NVDA.US",
          name: "NVIDIA",
          watched_price: null,
          watched_at: null,
          pinned: false,
        },
      ],
    },
    {
      id: "2",
      name: "all",
      items: [
        {
          market: "us",
          code: "NVDA",
          symbol: "NVDA.US",
          name: "NVIDIA",
          watched_price: null,
          watched_at: null,
          pinned: false,
        },
      ],
    },
  ],
  synced_at: 10,
  synced_at_text: "t",
};

const account: InvestAccountView = {
  assets: {
    currency: "USD",
    net_assets: 1000,
    total_cash: 100,
    buy_power: 200,
    max_finance_amount: 0,
    remaining_finance_amount: 0,
    init_margin: 0,
    maintenance_margin: 0,
    margin_call: 0,
    risk_level: "1",
    cash_infos: [],
  },
  positions: [],
  fetched_at: 1,
  fetched_at_text: "t",
};

beforeEach(() => {
  vi.clearAllMocks();
  appMode.current = "invest";
  useInvestAccountStore.setState({
    watchlist: null,
    watchlistGroupId: "",
    watchlistError: null,
    account: null,
    accountBusy: false,
    accountError: null,
  });
  investApi.longbridgeWatchlist.mockResolvedValue(emptyView);
  investApi.longbridgeAccount.mockResolvedValue(account);
});

describe("watchlist mirror state", () => {
  it("loads the cached mirror and lands on the 'all' group", async () => {
    investApi.longbridgeWatchlist.mockResolvedValueOnce(groupView);
    await useInvestAccountStore.getState().loadCachedWatchlist();
    expect(investApi.longbridgeWatchlist).toHaveBeenCalledWith(false);
    const state = useInvestAccountStore.getState();
    expect(state.watchlist?.groups).toHaveLength(2);
    expect(state.watchlistGroupId).toBe("2");
  });

  it("reports whether a refresh changed the mirror", async () => {
    await useInvestAccountStore.getState().loadCachedWatchlist();
    investApi.longbridgeWatchlist.mockResolvedValueOnce(emptyView);
    expect(await useInvestAccountStore.getState().refreshWatchlist()).toBe(false);
    investApi.longbridgeWatchlist.mockResolvedValueOnce(groupView);
    expect(await useInvestAccountStore.getState().refreshWatchlist()).toBe(true);
    expect(useInvestAccountStore.getState().watchlistGroupId).toBe("2");
    // Clearing the watchlist is a change too (the list must reload).
    investApi.longbridgeWatchlist.mockResolvedValueOnce(emptyView);
    expect(await useInvestAccountStore.getState().refreshWatchlist()).toBe(true);
  });

  it("keeps the previous mirror and records the error when refresh fails", async () => {
    investApi.longbridgeWatchlist.mockResolvedValueOnce(groupView);
    await useInvestAccountStore.getState().loadCachedWatchlist();
    investApi.longbridgeWatchlist.mockRejectedValueOnce("AUTH_REQUIRED: login");
    expect(await useInvestAccountStore.getState().refreshWatchlist()).toBe(false);
    const state = useInvestAccountStore.getState();
    expect(state.watchlist?.groups).toHaveLength(2);
    expect(state.watchlistError).toContain("AUTH_REQUIRED");
  });
});

describe("account view state", () => {
  it("loads the account and clears busy", async () => {
    await useInvestAccountStore.getState().loadAccount(false);
    expect(investApi.longbridgeAccount).toHaveBeenCalledWith(false);
    const state = useInvestAccountStore.getState();
    expect(state.account?.assets?.net_assets).toBe(1000);
    expect(state.accountBusy).toBe(false);
    expect(state.accountError).toBeNull();
  });

  it("passes refresh through and surfaces failures", async () => {
    investApi.longbridgeAccount.mockRejectedValueOnce("AUTH_REQUIRED: login");
    await useInvestAccountStore.getState().loadAccount(true);
    expect(investApi.longbridgeAccount).toHaveBeenCalledWith(true);
    const state = useInvestAccountStore.getState();
    expect(state.accountError).toContain("AUTH_REQUIRED");
    expect(state.accountBusy).toBe(false);
  });

  it("drops a stale reply when a newer load started", async () => {
    let releaseSlow: (value: InvestAccountView) => void = () => {};
    investApi.longbridgeAccount
      .mockImplementationOnce(
        () =>
          new Promise<InvestAccountView>((resolve) => {
            releaseSlow = resolve;
          }),
      )
      .mockResolvedValueOnce({ ...account, fetched_at_text: "newer" });
    const slow = useInvestAccountStore.getState().loadAccount(false);
    const fast = useInvestAccountStore.getState().loadAccount(true);
    await fast;
    releaseSlow({ ...account, fetched_at_text: "stale" });
    await slow;
    expect(useInvestAccountStore.getState().account?.fetched_at_text).toBe("newer");
  });

  it("stays silent outside the invest mode", async () => {
    appMode.current = "notes";
    await useInvestAccountStore.getState().refreshWatchlist();
    await useInvestAccountStore.getState().loadAccount(true);
    expect(investApi.longbridgeWatchlist).not.toHaveBeenCalled();
    expect(investApi.longbridgeAccount).not.toHaveBeenCalled();
    expect(useInvestAccountStore.getState().accountBusy).toBe(false);
  });
});
