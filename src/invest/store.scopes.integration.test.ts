import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The invest store through the fake IPC boundary: the real store logic runs,
 * only `investApi` and the app store's vault handle are in-memory. Locks the
 * single-writer discipline (stale generations never land), the cycle switch,
 * the stock-only guards, and the toast aggregation.
 */

const openFile = vi.hoisted(() => vi.fn());
const findEditorFor = vi.hoisted(() => vi.fn());
const appMode = vi.hoisted(() => ({ current: "invest" as string }));

vi.mock("@/state/appStore", () => ({
  // The store only reads vaultPath and delegates file opening through the
  // app store (the editor owns currentFile).
  useAppStore: {
    getState: () => ({
      vaultPath: "/vault",
      homePath: "/vault/.bnote",
      mode: appMode.current,
      openFile,
    }),
  },
}));

vi.mock("@/editor/api", () => ({ findEditorFor }));

const investApi = vi.hoisted(() => ({
  listInstruments: vi.fn(),
  importData: vi.fn(),
  listSectors: vi.fn(),
  ensureScopeDocs: vi.fn(),
  listDocs: vi.fn(),
  klineQuery: vi.fn(),
  sectorBars: vi.fn(),
  snapshot: vi.fn(),
  fundFlow: vi.fn(),
  financials: vi.fn(),
  events: vi.fn(),
  readSkill: vi.fn(),
  ingestRun: vi.fn(),
  forecastReplay: vi.fn(),
  backtestRun: vi.fn(),
  snapshotRefresh: vi.fn(),
  longbridgeSync: vi.fn(),
  longbridgeKlineSync: vi.fn(),
  longbridgeAccount: vi.fn(),
  longbridgeWatchlist: vi.fn(),
  quoteOverview: vi.fn(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, investApi };
});

import { useInvestStore } from "./store";
import type { InvestBar, InvestDocInfo, InvestInstrument, InvestSector } from "./types";

function instrument(code: string, watch = false): InvestInstrument {
  return {
    code,
    market: "cn",
    name: `股票${code}`,
    industry: "测试行业",
    sector_code: null,
    sector_sub: null,
    kind: "stock",
    note: "",
    watch,
  };
}

function doc(scope: string, code: string): InvestDocInfo {
  return {
    rel_path: `${scope.startsWith("stock:") ? "stocks" : "sectors"}/${code}/README.md`,
    scope,
    kind: "readme",
    title: "README",
    mtime: 1,
  };
}

function bar(code: string): InvestBar {
  return {
    ts: `2025-01-0${code.length}`,
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: 100,
    amount: 150,
    source: "import",
  };
}

const a = instrument("600519");
const b = instrument("000001", true);
const sectors: InvestSector[] = [
  { code: "801010", name: "农林牧渔", level: 1, parent: null, summary: "" },
];

beforeEach(() => {
  vi.clearAllMocks();
  appMode.current = "invest";
  openFile.mockClear();
  investApi.listInstruments.mockResolvedValue([a, b]);
  investApi.listSectors.mockResolvedValue(sectors);
  investApi.klineQuery.mockImplementation(async (_market: string, code: string) => [bar(code)]);
  investApi.sectorBars.mockResolvedValue([bar("801010")]);
  investApi.snapshot.mockResolvedValue(null);
  investApi.fundFlow.mockResolvedValue([]);
  investApi.financials.mockResolvedValue([]);
  investApi.events.mockResolvedValue([]);
  investApi.readSkill.mockResolvedValue({
    scope: "stock:600519",
    version: 1,
    skill: "s",
    memory: "m",
    versions: [],
  });
  investApi.ensureScopeDocs.mockImplementation(async (scope: string) => [
    doc(scope, scope.split(":")[1] ?? ""),
  ]);
  investApi.snapshotRefresh.mockResolvedValue(undefined);
  investApi.longbridgeSync.mockResolvedValue({
    market: "cn",
    code: "600519",
    symbol: "600519.SH",
    name: "贵州茅台",
    price: 1700,
    snapshot: true,
    bars: 250,
    fund_flow: true,
    financials: 8,
    news: 3,
    errors: [],
    fetched_at: 1_730_000_000,
    fetched_at_text: "2024-10-27 22:13:20 UTC",
  });
  investApi.quoteOverview.mockResolvedValue([]);
  investApi.longbridgeKlineSync.mockResolvedValue({
    market: "cn",
    code: "600519",
    symbol: "600519.SH",
    mode: "incremental",
    added: 0,
    updated: 0,
    total: 1,
    factor_rebuilt: false,
    latest_ts: "2025-01-01",
    fetched_at: 1,
    fetched_at_text: "2025-01-01 00:00:00 UTC",
  });
  investApi.longbridgeWatchlist.mockResolvedValue({
    groups: [],
    synced_at: null,
    synced_at_text: null,
  });
  investApi.longbridgeAccount.mockResolvedValue({
    assets: null,
    positions: [],
    fetched_at: 1,
    fetched_at_text: "2025-01-01 00:00:00 UTC",
  });
  findEditorFor.mockReset();
  findEditorFor.mockReturnValue(null);
  // Reset the shared store to its initial shape (the module instance is
  // process-wide; each test must start from the same baseline).
  useInvestStore.setState({
    initialized: false,
    viewKind: "stocks",
    instruments: [],
    sectors: [],
    selectedScope: null,
    selectedTitle: "",
    query: "",
    docs: [],
    activeDocAbs: null,
    period: "1d",
    barsGeneration: 0,
    detailGeneration: 0,
    bars: [],
    barsLoading: false,
    snapshot: null,
    fundFlow: [],
    financials: [],
    events: [],
    skill: null,
    busy: null,
    toast: null,
    backtestTick: 0,
    importOpen: false,
    detailTabByScope: {},
    docByScope: {},
    knowledgeFocusTick: 0,
    quoteByCode: {},
  });
});

function snapshotAt(fetchedAt: number): import("./types").InvestSnapshot {
  return {
    code: "600519",
    market: "cn",
    price: 1700,
    prev_close: 1680,
    open: null,
    high: null,
    low: null,
    volume: null,
    amount: null,
    turnover: null,
    pe: null,
    pb: null,
    market_cap: null,
    float_cap: null,
    limit_up: null,
    limit_down: null,
    amplitude: null,
    volume_ratio: null,
    currency: "CNY",
    fetched_at: fetchedAt,
  };
}

function backtestRunFixture() {
  return {
    id: 1,
    scope: "stock:600519",
    skill_version: null,
    strategy: "ma_cross",
    start_date: "2025-01-01",
    end_date: "2025-02-01",
    metrics: {
      total_return: 0.08,
      annual_return: 0.2,
      sharpe: 1,
      max_drawdown: -0.03,
      win_rate: 0.5,
      profit_factor: 1.1,
      trade_count: 2,
    },
    equity: [],
    run_at: 1,
    trades: [],
  };
}

describe("the list cursor (C15)", () => {
  it("walks the watched-first visual order and wraps", async () => {
    await useInvestStore.getState().initialize(); // 000001 is watched, 600519 is not
    await useInvestStore.getState().moveListCursor(1);
    // Watched rows come first: the next row after 000001 is 600519.
    expect(useInvestStore.getState().selectedScope).toBe("stock:600519");
    await useInvestStore.getState().moveListCursor(1);
    expect(useInvestStore.getState().selectedScope).toBe("stock:000001");
  });

  it("starts at the first visible row when nothing is selected yet", async () => {
    useInvestStore.setState({
      instruments: [a, b],
      selectedScope: null,
      query: "",
    });
    await useInvestStore.getState().moveListCursor(1);
    expect(useInvestStore.getState().selectedScope).toBe("stock:000001");
  });

  it("never leaves the filtered list (the search box keeps its text)", async () => {
    useInvestStore.setState({
      instruments: [a, b],
      selectedScope: "stock:600519",
      query: "600519",
    });
    await useInvestStore.getState().moveListCursor(1);
    // The only remaining row is the selected one; it must not jump to 000001.
    expect(investApi.ensureScopeDocs).toHaveBeenLastCalledWith("stock:600519", "股票600519");
  });

  it("an empty sector filter does nothing", async () => {
    useInvestStore.setState({ viewKind: "sectors", sectors, selectedScope: null, query: "不存在" });
    await useInvestStore.getState().moveListCursor(1);
    expect(investApi.ensureScopeDocs).not.toHaveBeenCalled();
  });
});

describe("document tabs (B12/C15)", () => {
  it("openDoc remembers the tab per scope", () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    useInvestStore.getState().openDoc("stocks/600519/research.md");
    expect(useInvestStore.getState().docByScope["stock:600519"]).toBe("stocks/600519/research.md");
  });

  it("selectScope restores the remembered document of the scope", async () => {
    const research = { ...doc("stock:600519", "600519"), rel_path: "stocks/600519/research.md" };
    investApi.ensureScopeDocs.mockResolvedValue([doc("stock:600519", "600519"), research]);
    useInvestStore.setState({ docByScope: { "stock:600519": "stocks/600519/research.md" } });

    await useInvestStore.getState().selectScope("stock:600519", "贵州茅台");

    expect(useInvestStore.getState().activeDocAbs).toBe(
      "/vault/.bnote/invest/stocks/600519/research.md",
    );
    expect(openFile).toHaveBeenLastCalledWith("/vault/.bnote/invest/stocks/600519/research.md");
  });

  it("a remembered tab that no longer exists falls back to the first document", async () => {
    useInvestStore.setState({ docByScope: { "stock:600519": "stocks/600519/deleted.md" } });
    await useInvestStore.getState().selectScope("stock:600519", "贵州茅台");
    expect(useInvestStore.getState().activeDocAbs).toBe(
      "/vault/.bnote/invest/stocks/600519/README.md",
    );
  });

  it("openCurrentDoc opens the remembered tab (or the first) and is a no-op without a scope", () => {
    useInvestStore.setState({
      selectedScope: "stock:600519",
      docs: [
        doc("stock:600519", "600519"),
        { ...doc("stock:600519", "600519"), rel_path: "stocks/600519/b.md" },
      ],
      docByScope: { "stock:600519": "stocks/600519/b.md" },
    });
    useInvestStore.getState().openCurrentDoc();
    expect(openFile).toHaveBeenLastCalledWith("/vault/.bnote/invest/stocks/600519/b.md");

    openFile.mockClear();
    useInvestStore.setState({ selectedScope: null });
    useInvestStore.getState().openCurrentDoc();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("setDetailTab remembers the tab per scope", () => {
    useInvestStore.getState().setDetailTab("stock:600519", "financials");
    expect(useInvestStore.getState().detailTabByScope["stock:600519"]).toBe("financials");
  });

  it("focusKnowledge bumps the focus tick and lands on the knowledge tab", () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    const tick = useInvestStore.getState().knowledgeFocusTick;
    useInvestStore.getState().focusKnowledge();
    expect(useInvestStore.getState().knowledgeFocusTick).toBe(tick + 1);
    expect(useInvestStore.getState().detailTabByScope["stock:600519"]).toBe("knowledge");
  });

  it("focusKnowledge without a scope only bumps the tick (no empty key)", () => {
    useInvestStore.getState().focusKnowledge();
    expect(useInvestStore.getState().detailTabByScope).toEqual({});
  });

  it("a search hit jumps to its scope, then opens the hit's own document", async () => {
    useInvestStore.setState({ instruments: [a, b], selectedScope: "stock:000001" });
    const hit = {
      ...doc("stock:600519", "600519"),
      rel_path: "stocks/600519/research.md",
      snippet: "利率",
    };

    await useInvestStore.getState().openSearchHit(hit);

    expect(investApi.ensureScopeDocs).toHaveBeenCalledWith("stock:600519", "股票600519");
    expect(openFile).toHaveBeenLastCalledWith("/vault/.bnote/invest/stocks/600519/research.md");
    expect(useInvestStore.getState().docByScope["stock:600519"]).toBe("stocks/600519/research.md");
  });

  it("a non-scope hit (a skill file) only opens the file", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    await useInvestStore.getState().openSearchHit({
      rel_path: "skills/600519/v2.md",
      scope: "skill:600519",
      kind: "skill",
      title: "v2",
      mtime: 1,
      snippet: "s",
    });
    expect(investApi.ensureScopeDocs).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenLastCalledWith("/vault/.bnote/invest/skills/600519/v2.md");
    expect(useInvestStore.getState().docByScope["stock:600519"]).toBe("skills/600519/v2.md");
  });

  it("a hit already in the current scope does not re-select", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    await useInvestStore
      .getState()
      .openSearchHit({ ...doc("stock:600519", "600519"), snippet: "s" });
    expect(investApi.ensureScopeDocs).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalled();
  });
});

describe("scope switching when the document skeleton fails", () => {
  it("reports the document error but still loads the chart", async () => {
    investApi.ensureScopeDocs.mockRejectedValue("disk full");
    await useInvestStore.getState().selectScope("stock:600519", "贵州茅台");

    const state = useInvestStore.getState();
    expect(state.toast).toContain("文档目录创建失败");
    expect(state.docs).toEqual([]);
    expect(state.bars).toHaveLength(1);
  });
});

describe("refreshSnapshot (B14)", () => {
  it("re-fetches, reloads the detail, and echoes the fetched_at stamp", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.snapshot.mockResolvedValue(snapshotAt(1_730_000_000));

    await useInvestStore.getState().refreshSnapshot();

    expect(investApi.snapshotRefresh).toHaveBeenCalledWith("cn", "600519");
    expect(investApi.snapshot).toHaveBeenCalledWith("cn", "600519");
    expect(useInvestStore.getState().toast).toMatch(/^快照已刷新 \(/);
    expect(useInvestStore.getState().busy).toBeNull();
  });

  it("surfaces a failed refresh and clears the busy flag", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.snapshotRefresh.mockRejectedValue("upstream timeout");

    await useInvestStore.getState().refreshSnapshot();

    expect(useInvestStore.getState().toast).toContain("快照刷新失败");
    expect(useInvestStore.getState().busy).toBeNull();
  });

  it("is a no-op for a sector scope", async () => {
    useInvestStore.setState({ selectedScope: "sector:801010" });
    await useInvestStore.getState().refreshSnapshot();
    expect(investApi.snapshotRefresh).not.toHaveBeenCalled();
  });
});

describe("syncLongbridge", () => {
  it("syncs the scope's market and code, reloads the detail and sums the parts", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.snapshot.mockResolvedValue(snapshotAt(1_730_000_000));

    await useInvestStore.getState().syncLongbridge();

    expect(investApi.longbridgeSync).toHaveBeenCalledWith("cn", "600519");
    expect(investApi.snapshot).toHaveBeenCalledWith("cn", "600519");
    expect(useInvestStore.getState().toast).toBe(
      "长桥已同步: K线 250、财务 8 期、新闻 3、资金流、快照",
    );
    expect(useInvestStore.getState().busy).toBeNull();
  });

  it("names partial failures in the toast", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.longbridgeSync.mockResolvedValueOnce({
      market: "cn",
      code: "600519",
      symbol: "600519.SH",
      name: "贵州茅台",
      price: 1700,
      snapshot: true,
      bars: 0,
      fund_flow: false,
      financials: 0,
      news: 0,
      errors: ["财务 IS: rate limit"],
      fetched_at: 1_730_000_000,
      fetched_at_text: "2024-10-27 22:13:20 UTC",
    });

    await useInvestStore.getState().syncLongbridge();

    expect(useInvestStore.getState().toast).toBe("长桥已同步: 快照，1 项失败");
  });

  it("surfaces a missing longbridge CLI and clears the busy flag", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.longbridgeSync.mockRejectedValueOnce("LONGBRIDGE_UNAVAILABLE: 未找到 longbridge CLI");

    await useInvestStore.getState().syncLongbridge();

    expect(useInvestStore.getState().toast).toContain("长桥同步失败");
    expect(useInvestStore.getState().toast).toContain("LONGBRIDGE_UNAVAILABLE");
    expect(useInvestStore.getState().busy).toBeNull();
  });

  it("is a no-op for a sector scope", async () => {
    useInvestStore.setState({ selectedScope: "sector:801010" });
    await useInvestStore.getState().syncLongbridge();
    expect(investApi.longbridgeSync).not.toHaveBeenCalled();
  });
});

describe("forecast replay", () => {
  it("reports the direction and expected move", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.forecastReplay.mockResolvedValue({
      direction: "up",
      expected_move: 0.023,
      as_of: "2025-01-02",
    });

    await useInvestStore.getState().runForecastReplay();

    expect(useInvestStore.getState().toast).toBe("已回放预测: up 2.3%（截至 2025-01-02）");
    expect(useInvestStore.getState().busy).toBeNull();
  });

  it("surfaces a failed replay", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    investApi.forecastReplay.mockRejectedValue("no data");
    await useInvestStore.getState().runForecastReplay();
    expect(useInvestStore.getState().toast).toContain("预测回放失败");
    expect(useInvestStore.getState().busy).toBeNull();
  });
});

describe("backtest in-flight guard (H6)", () => {
  it("a second click while a run is in flight starts no second run", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519", instruments: [a] });
    let resolveRun!: (value: unknown) => void;
    investApi.backtestRun.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );
    const before = useInvestStore.getState().backtestTick;

    const first = useInvestStore.getState().runBacktest();
    const second = useInvestStore.getState().runBacktest();
    expect(investApi.backtestRun).toHaveBeenCalledTimes(1);

    resolveRun(backtestRunFixture());
    await Promise.all([first, second]);

    expect(useInvestStore.getState().backtestTick).toBe(before + 1);
    expect(useInvestStore.getState().busy).toBeNull();
  });
});

describe("import and quotes", () => {
  it("reloadQuotes keeps only priced rows and keeps the old map when the query fails", async () => {
    investApi.quoteOverview.mockResolvedValue([
      { code: "600519", price: 1700, prev_close: 1680 },
      { code: "000001", price: null, prev_close: null },
    ]);
    await useInvestStore.getState().reloadQuotes();
    expect(useInvestStore.getState().quoteByCode).toEqual({
      "600519": { price: 1700, prev_close: 1680 },
    });

    investApi.quoteOverview.mockRejectedValue("offline");
    await useInvestStore.getState().reloadQuotes();
    expect(useInvestStore.getState().quoteByCode).toEqual({
      "600519": { price: 1700, prev_close: 1680 },
    });
  });

  it("refreshLibrary re-reads an empty library and lands on the first watch row", async () => {
    // The scenario the refresh button exists for: the DB was written outside
    // the app after the first load already cached an empty list.
    useInvestStore.setState({
      initialized: true,
      instruments: [],
      sectors: [],
      selectedScope: null,
      selectedTitle: "",
    });

    await useInvestStore.getState().refreshLibrary();

    const state = useInvestStore.getState();
    expect(state.instruments).toEqual([a, b]);
    expect(state.selectedScope).toBe("stock:000001");
    expect(state.selectedTitle).toBe("股票000001");
    expect(state.toast).toContain("已刷新");
    expect(state.busy).toBeNull();
  });

  it("refreshLibrary keeps the current selection and reports a failure without wiping the list", async () => {
    useInvestStore.setState({ initialized: true, instruments: [a], sectors });
    investApi.listInstruments.mockRejectedValue("db gone");

    await useInvestStore.getState().refreshLibrary();

    const state = useInvestStore.getState();
    expect(state.instruments).toEqual([a]);
    expect(state.sectors).toEqual(sectors);
    expect(state.toast).toContain("列表刷新失败");
    expect(state.busy).toBeNull();
    expect(investApi.ensureScopeDocs).not.toHaveBeenCalled();
  });

  it("a failed list reload after an import keeps the previous lists", async () => {
    useInvestStore.setState({ instruments: [a], sectors });
    investApi.listInstruments.mockRejectedValue("db gone");

    await useInvestStore.getState().reloadAfterImport();

    expect(useInvestStore.getState().instruments).toEqual([a]);
    expect(useInvestStore.getState().sectors).toEqual(sectors);
  });

  it("a failed import propagates to the caller (the dialog shows the error)", async () => {
    investApi.importData.mockRejectedValue("INVALID_BAR: ohlc");
    await expect(
      useInvestStore.getState().applyImport({ code: "600519", bars: [] }),
    ).rejects.toThrow("INVALID_BAR");
  });

  it("toggles the import dialog", () => {
    useInvestStore.getState().openImport();
    expect(useInvestStore.getState().importOpen).toBe(true);
    useInvestStore.getState().closeImport();
    expect(useInvestStore.getState().importOpen).toBe(false);
  });

  it("appendQuery appends to the current query (a burst of keystrokes loses nothing)", () => {
    useInvestStore.getState().setQuery("60");
    useInvestStore.getState().appendQuery("0");
    useInvestStore.getState().appendQuery("5");
    expect(useInvestStore.getState().query).toBe("6005");
    useInvestStore.getState().setViewKind("sectors");
    expect(useInvestStore.getState().viewKind).toBe("sectors");
  });
});

describe("insertSnapshotToNote (G27)", () => {
  const abs = "/vault/.bnote/invest/stocks/600519/README.md";

  it("appends the snapshot table inside the active document", () => {
    useInvestStore.setState({
      snapshot: snapshotAt(1_730_000_000),
      fundFlow: [],
      selectedTitle: "贵州茅台",
      selectedScope: "stock:600519",
      activeDocAbs: abs,
    });
    const dispatch = vi.fn();
    findEditorFor.mockReturnValue({ state: { doc: { length: 12 } }, dispatch } as never);

    useInvestStore.getState().insertSnapshotToNote();

    expect(findEditorFor).toHaveBeenCalledWith(abs);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const spec = dispatch.mock.calls[0][0] as {
      changes: { from: number; insert: string };
    };
    expect(spec.changes.from).toBe(12);
    expect(spec.changes.insert).toContain("## 贵州茅台 600519 快照");
    expect(useInvestStore.getState().toast).toContain("已插入");
  });

  it("refuses without a snapshot, without an open document, or without a live editor", () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    useInvestStore.getState().insertSnapshotToNote();
    expect(useInvestStore.getState().toast).toBe("没有快照可插入");

    useInvestStore.setState({ snapshot: snapshotAt(1) });
    useInvestStore.getState().insertSnapshotToNote();
    expect(useInvestStore.getState().toast).toBe("先打开该标的的文档（右栏）再插入");

    useInvestStore.setState({ activeDocAbs: abs });
    useInvestStore.getState().insertSnapshotToNote();
    expect(useInvestStore.getState().toast).toBe("文档编辑器未就绪");
  });
});

describe("initialize with an empty library", () => {
  it("leaves the selection empty instead of selecting a missing row", async () => {
    investApi.listInstruments.mockResolvedValue([]);
    investApi.listSectors.mockResolvedValue([]);
    await useInvestStore.getState().initialize();
    expect(useInvestStore.getState().initialized).toBe(true);
    expect(useInvestStore.getState().selectedScope).toBeNull();
    expect(investApi.ensureScopeDocs).not.toHaveBeenCalled();
  });
});

describe("sector navigation and search", () => {
  const twoSectors: InvestSector[] = [
    { code: "801010", name: "农林牧渔", level: 1, parent: null, summary: "" },
    { code: "801120", name: "食品饮料", level: 1, parent: null, summary: "" },
  ];

  it("moveListCursor walks the filtered sector list", async () => {
    useInvestStore.setState({
      viewKind: "sectors",
      sectors: twoSectors,
      selectedScope: "sector:801010",
      query: "食品",
    });
    await useInvestStore.getState().moveListCursor(1);
    expect(useInvestStore.getState().selectedScope).toBe("sector:801120");
  });

  it("a sector search hit takes its title from the sector list", async () => {
    useInvestStore.setState({ instruments: [a], sectors: twoSectors, selectedScope: null });
    await useInvestStore.getState().openSearchHit({
      ...doc("sector:801120", "801120"),
      scope: "sector:801120",
      snippet: "饮料",
    });
    expect(investApi.ensureScopeDocs).toHaveBeenCalledWith("sector:801120", "食品饮料");
  });

  it("a failed document-list refresh surfaces a toast", async () => {
    useInvestStore.setState({ selectedScope: "stock:600519" });
    investApi.listDocs.mockRejectedValue("disk error");
    await useInvestStore.getState().refreshDocs();
    expect(useInvestStore.getState().toast).toContain("文档列表刷新失败");
  });
});
