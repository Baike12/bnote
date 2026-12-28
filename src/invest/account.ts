import { filterInstruments } from "./layoutModel";
import type {
  InvestInstrument,
  InvestWatchlistGroup,
  InvestWatchlistView,
  InvestWatchlistItem,
} from "./types";

/** A stable signature of the mirrored groups (ignores the refresh time). */
export function watchlistSignature(view: InvestWatchlistView | null): string {
  if (!view) return "";
  return JSON.stringify(
    view.groups.map((group) => [
      group.id,
      group.name,
      group.items.map((item) => [item.market, item.code, item.symbol, item.name]),
    ]),
  );
}

/** Whether a refresh changed the mirror enough to re-read the instrument list. */
export function watchlistChanged(
  previous: InvestWatchlistView | null,
  next: InvestWatchlistView,
): boolean {
  return watchlistSignature(previous) !== watchlistSignature(next);
}

/** Prefers the Longbridge "all" group, then the remembered one, then the first. */
export function pickWatchlistGroup(view: InvestWatchlistView | null, current: string): string {
  const groups = view?.groups ?? [];
  if (groups.length === 0) return "";
  if (current && groups.some((group) => group.id === current)) return current;
  return groups.find((group) => group.name === "all")?.id ?? groups[0].id;
}

export function findWatchlistGroup(
  view: InvestWatchlistView | null,
  groupId: string,
): InvestWatchlistGroup | null {
  if (!view || view.groups.length === 0) return null;
  return view.groups.find((group) => group.id === groupId) ?? view.groups[0] ?? null;
}

function synthesizedInstrument(item: InvestWatchlistItem): InvestInstrument {
  return {
    code: item.code,
    market: item.market,
    name: item.name || item.code,
    industry: "",
    sector_code: null,
    sector_sub: null,
    kind: "stock",
    note: "",
    watch: true,
  };
}

/** Maps one watchlist group onto instrument rows (synthesizing rows the local
 * master has not seen yet so a click can still select them). */
export function watchlistGroupInstruments(
  group: InvestWatchlistGroup | null,
  instruments: InvestInstrument[],
): InvestInstrument[] {
  if (!group) return [];
  return group.items.map(
    (item) =>
      instruments.find((inst) => inst.market === item.market && inst.code === item.code) ??
      synthesizedInstrument(item),
  );
}

/**
 * The list rail's visible stock order in every view kind: the Longbridge
 * watchlist group's rows first (falling back to the local watch flag when no
 * mirror exists), then the rest of the library. The keyboard cursor and the
 * rendered list share this one ordering.
 */
export function visibleStockInstruments(
  instruments: InvestInstrument[],
  view: InvestWatchlistView | null,
  groupId: string,
  query: string,
): { watched: InvestInstrument[]; rest: InvestInstrument[] } {
  const group = findWatchlistGroup(view, groupId);
  if (group) {
    const watched = filterInstruments(watchlistGroupInstruments(group, instruments), query);
    const watchedKeys = new Set(watched.map((inst) => `${inst.market}:${inst.code}`));
    const rest = filterInstruments(instruments, query).filter(
      (inst) => !watchedKeys.has(`${inst.market}:${inst.code}`),
    );
    return { watched, rest };
  }
  const filtered = filterInstruments(instruments, query);
  return {
    watched: filtered.filter((inst) => inst.watch),
    rest: filtered.filter((inst) => !inst.watch),
  };
}
