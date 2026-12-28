import { useEffect, useRef } from "react";
import { AgentSlot } from "@/components/agent/AgentWorkspace";
import { EditorPane } from "@/components/EditorPane";
import { JsonFilePane } from "@/components/JsonFilePane";
import { startSplitDrag } from "@/components/splitDrag";
import { InstrumentList } from "@/components/invest/InstrumentList";
import { KlinePane } from "@/components/invest/KlinePane";
import { DetailTabs, SECTOR_TABS, STOCK_TABS } from "@/components/invest/DetailTabs";
import { DocTabs } from "@/components/invest/DocTabs";
import { ImportPanel } from "@/components/invest/ImportPanel";
import { AccountPane } from "@/components/invest/AccountPane";
import { setActiveKeyRegion } from "@/commands/globalKeys";
import { selectMainColumn, useAppStore } from "@/state/appStore";
import { useInvestStore } from "@/invest/store";
import { useInvestAccountStore } from "@/invest/accountStore";
import { investFocusedClass } from "@/study/layoutModel";
import { columnsInOrder } from "../layoutColumns";
import {
  cycleIndex,
  detailDividerHeight,
  investListDividerWidth,
  leftDividerWidths,
  middleDividerWidth,
  normalizeInvestWidth,
  scopeFor,
  DEFAULT_INVEST_AGENT_WIDTH,
  DEFAULT_INVEST_DETAIL_HEIGHT,
  DEFAULT_INVEST_LIST_WIDTH,
  DEFAULT_INVEST_CONTENT_WIDTH,
} from "@/invest/layoutModel";
import { isJsonPath } from "@/lib/path";

/** Switches the list rail between the stock list and the sector list and
 * lands on the first row of the new view (the middle column always shows
 * something). Shared by the header toggle and ⌘⌥S. */
function toggleInvestView() {
  const state = useInvestStore.getState();
  const nextKind = state.viewKind === "stocks" ? "sectors" : "stocks";
  state.setViewKind(nextKind);
  const first =
    nextKind === "stocks"
      ? (state.instruments.find((i) => i.watch) ?? state.instruments[0])
      : state.sectors[0];
  if (first) {
    const scope =
      nextKind === "stocks" ? scopeFor("stock", first.code) : scopeFor("sector", first.code);
    void state.selectScope(scope, first.name);
  }
}

/** Toggles the middle column's account view; leaving it returns to the chart
 * (landing on the first watched stock when nothing was selected yet). */
function toggleAccountView() {
  const state = useInvestStore.getState();
  if (state.viewKind === "account") {
    state.setViewKind("stocks");
    if (!state.selectedScope) {
      const first = state.instruments.find((i) => i.watch) ?? state.instruments[0];
      if (first) void state.selectScope(scopeFor("stock", first.code), first.name);
    }
  } else {
    state.setViewKind("account");
  }
}

/**
 * Invest-mode four-column layout: instrument-list rail (leftmost, flat like
 * the code projects rail) | agent analysis | K-line + details | notes, with
 * draggable dividers between the columns. The column-width model is the study
 * layout's (columns own widths in px; the notes column takes the rest; drags
 * write CSS variables per frame and commit once on pointerup).
 *
 * The agent column is permanent instead of a list/agent toggle: the user sees
 * the instrument list, the analysis and the chart at the same time. Working in
 * the agent takes the middle column (the chart moves left, the list rail and
 * the notes stay put), the same arrangement contract as study and code; the
 * widths belong to the columns, so a moved pane takes the column it landed
 * in (see mainColumn / investFocusedClass).
 */
export function InvestLayout() {
  const sideWidth = useAppStore((s) => s.settings.investListWidth);
  const agentWidth = useAppStore((s) => s.settings.investAgentWidth);
  const contentWidth = useAppStore((s) => s.settings.investContentWidth);
  const detailHeight = useAppStore((s) => s.settings.investDetailHeight);
  const mainColumn = useAppStore(selectMainColumn);
  const setMainColumn = useAppStore((s) => s.setMainColumn);
  const patchSettings = useAppStore((s) => s.patchSettings);
  const focused = investFocusedClass(mainColumn);
  const currentFile = useAppStore((s) => s.currentFile);
  const viewKind = useInvestStore((s) => s.viewKind);
  const accountBusy = useInvestAccountStore((s) => s.accountBusy);
  const selectedTitle = useInvestStore((s) => s.selectedTitle);
  const selectedScope = useInvestStore((s) => s.selectedScope);
  const refreshSnapshot = useInvestStore((s) => s.refreshSnapshot);
  const syncLongbridge = useInvestStore((s) => s.syncLongbridge);
  const initialize = useInvestStore((s) => s.initialize);
  const toast = useInvestStore((s) => s.toast);
  const clearToast = useInvestStore((s) => s.clearToast);
  const busy = useInvestStore((s) => s.busy);
  const importOpen = useInvestStore((s) => s.importOpen);
  const openImport = useInvestStore((s) => s.openImport);
  const runIngest = useInvestStore((s) => s.runIngest);
  const hostRef = useRef<HTMLDivElement>(null);

  // First entry into the mode loads the local library and lands on the first
  // watched instrument (idempotent — re-entry is a no-op).
  useEffect(() => {
    // Entering the mode claims the invest region for the keyboard (the same
    // claim the projects view makes on mount): otherwise the fallback order
    // would hand the chords to the notes column until the user happens to
    // click an invest pane first, and ⌘⌥←/→ would silently do nothing.
    setActiveKeyRegion("invest");
    void initialize();
  }, [initialize]);

  // The command layer signals through window events (the same split of duties
  // as the project commands): the store owns the state, this layout — the only
  // place mounted in invest mode — runs the actions.
  useEffect(() => {
    const store = () => useInvestStore.getState();
    const onCycle = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail === -1 ? -1 : 1;
      void store().cycleInstrument(delta);
    };
    const onDoc = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail === -1 ? -1 : 1;
      const { docs, activeDocAbs } = store();
      if (docs.length === 0) return;
      const index = docs.findIndex((d) => activeDocAbs?.endsWith(d.rel_path));
      const next = docs[cycleIndex(index < 0 ? 0 : index, docs.length, delta)];
      if (next) store().openDoc(next.rel_path);
    };
    const onToggleView = () => toggleInvestView();
    const onPeriod = (e: Event) => {
      const period = (e as CustomEvent<string>).detail;
      if (period === "1d" || period === "1w" || period === "1M") void store().setPeriod(period);
    };
    const onForecast = () => void store().runForecastReplay();
    const onBacktest = () => void store().runBacktest();
    const onImport = () => store().openImport();
    // The list rail and the agent are permanent columns now; the chords
    // (⌘⌥R list / ⌘⌥A analysis) move focus into their inputs.
    const onFocusList = () => {
      hostRef.current?.querySelector<HTMLInputElement>(".invest-list-search input")?.focus();
      setActiveKeyRegion("invest");
    };
    const onFocusAgent = () => {
      setActiveKeyRegion("agent");
      // The assistant takes the middle column, exactly like ⌘⌥A in the other
      // three-column layouts: the command's meaning cannot depend on whether
      // the panel input happened to fire a focusin.
      useAppStore.getState().setMainColumn("agent");
      useAppStore.getState().runAgentPanelCommand("focus-input");
    };
    // ⌘⌥P: land the detail tabs on knowledge and focus its search box.
    const onKnowledge = () => store().focusKnowledge();
    // C15: bare ↑/↓ walk the filtered list; Enter opens the scope's document.
    const onListMove = (e: Event) => {
      const delta = (e as CustomEvent<number>).detail === -1 ? -1 : 1;
      void store().moveListCursor(delta);
    };
    const onOpenDoc = () => store().openCurrentDoc();
    // C18: ⌘⌥1..7 land on the Nth tab of the current scope kind's tab set.
    const onDetailTab = (e: Event) => {
      const n = (e as CustomEvent<number>).detail;
      const { selectedScope } = store();
      if (!selectedScope) return;
      const tabs = selectedScope.startsWith("stock:") ? STOCK_TABS : SECTOR_TABS;
      const tab = tabs[(n ?? 1) - 1];
      if (tab) store().setDetailTab(selectedScope, tab);
    };
    window.addEventListener("bnote:invest-cycle", onCycle);
    window.addEventListener("bnote:invest-doc", onDoc);
    window.addEventListener("bnote:invest-toggle-view", onToggleView);
    window.addEventListener("bnote:invest-period", onPeriod);
    window.addEventListener("bnote:invest-forecast", onForecast);
    window.addEventListener("bnote:invest-backtest", onBacktest);
    window.addEventListener("bnote:invest-import", onImport);
    window.addEventListener("bnote:invest-focus-list", onFocusList);
    window.addEventListener("bnote:invest-focus-agent", onFocusAgent);
    window.addEventListener("bnote:invest-knowledge", onKnowledge);
    window.addEventListener("bnote:invest-list-move", onListMove);
    window.addEventListener("bnote:invest-open-doc", onOpenDoc);
    window.addEventListener("bnote:invest-detail-tab", onDetailTab);
    return () => {
      window.removeEventListener("bnote:invest-cycle", onCycle);
      window.removeEventListener("bnote:invest-doc", onDoc);
      window.removeEventListener("bnote:invest-toggle-view", onToggleView);
      window.removeEventListener("bnote:invest-period", onPeriod);
      window.removeEventListener("bnote:invest-forecast", onForecast);
      window.removeEventListener("bnote:invest-backtest", onBacktest);
      window.removeEventListener("bnote:invest-import", onImport);
      window.removeEventListener("bnote:invest-focus-list", onFocusList);
      window.removeEventListener("bnote:invest-focus-agent", onFocusAgent);
      window.removeEventListener("bnote:invest-knowledge", onKnowledge);
      window.removeEventListener("bnote:invest-list-move", onListMove);
      window.removeEventListener("bnote:invest-open-doc", onOpenDoc);
      window.removeEventListener("bnote:invest-detail-tab", onDetailTab);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(clearToast, 4000);
    return () => clearTimeout(timer);
  }, [toast, clearToast]);

  function startDrag(
    event: React.PointerEvent<HTMLDivElement>,
    variables: string[],
    stored: Record<string, number>,
    compute: (dx: number) => Record<string, number>,
    commit: (values: Record<string, number>) => void,
    onReset: () => void,
  ) {
    startSplitDrag({ event, host: hostRef.current, variables, stored, compute, commit, onReset });
  }

  /** The list|agent divider edits only the rail; the columns to its right keep
   * their widths (agent + content are reserved so the notes column keeps its
   * floor). */
  function startListDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    const hostRect = host.getBoundingClientRect();
    const list = host.querySelector(".invest-list-col");
    const [leftColumn, middleColumn] = columnsInOrder(host);
    if (!list || !leftColumn || !middleColumn) return;
    const listWidthNow = list.getBoundingClientRect().width;
    const reserved =
      leftColumn.getBoundingClientRect().width + middleColumn.getBoundingClientRect().width;
    startDrag(
      event,
      ["--invest-list-src"],
      { "--invest-list-src": sideWidth },
      (dx) => ({
        "--invest-list-src": investListDividerWidth(
          { listWidth: listWidthNow, hostWidth: hostRect.width, reservedWidth: reserved },
          dx,
        ),
      }),
      (values) => patchSettings({ investListWidth: values["--invest-list-src"] }),
      resetList,
    );
  }

  /** The left|middle divider (the agent|chart seam by default): it transfers
   * width between the two adjacent columns; the list rail and the notes
   * column stay put. The widths belong to the columns, so the drag measures
   * them in visual order (the focused arrangement only changes which pane
   * occupies which column). */
  function startSideDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    const [leftColumn, middleColumn] = columnsInOrder(host);
    if (!leftColumn || !middleColumn) return;
    const hostRect = host.getBoundingClientRect();
    const leftWidth = leftColumn.getBoundingClientRect().width;
    const middleWidth = middleColumn.getBoundingClientRect().width;
    startDrag(
      event,
      ["--invest-agent-src", "--invest-content-src"],
      { "--invest-agent-src": agentWidth, "--invest-content-src": contentWidth },
      (dx) => {
        const widths = leftDividerWidths({ leftWidth, middleWidth, hostWidth: hostRect.width }, dx);
        return {
          "--invest-agent-src": widths.left,
          "--invest-content-src": widths.middle,
        };
      },
      (values) =>
        patchSettings({
          investAgentWidth: values["--invest-agent-src"],
          investContentWidth: values["--invest-content-src"],
        }),
      resetAgent,
    );
  }

  function startContentDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    // The middle column is the second in visual order; it never moves while
    // dragging (see startSideDrag).
    const middle = columnsInOrder(host)[1];
    if (!middle) return;
    const hostRect = host.getBoundingClientRect();
    const middleRect = middle.getBoundingClientRect();
    const subjectLeft = middleRect.left - hostRect.left;
    startDrag(
      event,
      ["--invest-content-src"],
      { "--invest-content-src": contentWidth },
      (dx) => ({
        "--invest-content-src": middleDividerWidth(
          {
            middleLeft: subjectLeft,
            middleWidth: middleRect.width,
            hostWidth: hostRect.width,
          },
          dx,
        ),
      }),
      (values) => patchSettings({ investContentWidth: values["--invest-content-src"] }),
      resetMiddle,
    );
  }

  function resetList() {
    patchSettings({
      investListWidth: normalizeInvestWidth(DEFAULT_INVEST_LIST_WIDTH, window.innerWidth),
    });
  }

  function resetAgent() {
    patchSettings({
      investAgentWidth: normalizeInvestWidth(
        DEFAULT_INVEST_AGENT_WIDTH,
        window.innerWidth,
        DEFAULT_INVEST_AGENT_WIDTH,
      ),
    });
  }

  function resetMiddle() {
    patchSettings({
      investContentWidth: normalizeInvestWidth(DEFAULT_INVEST_CONTENT_WIDTH, window.innerWidth),
    });
  }

  /**
   * Drag the horizontal divider between the chart and the detail panel. Same
   * discipline as the column dividers: only `--invest-detail-h` moves per
   * frame, the preference commits once on release, and the bounds come from
   * the pure `detailDividerHeight` model. Dragging upwards grows the detail.
   */
  function startDetailDrag(event: React.PointerEvent<HTMLDivElement>) {
    const host = hostRef.current;
    if (!host) return;
    const market = host.querySelector(".invest-market");
    const detail = host.querySelector(".invest-detail");
    if (!market || !detail) return;
    const marketHeight = market.getBoundingClientRect().height;
    const startHeight = detail.getBoundingClientRect().height;
    startSplitDrag({
      event,
      host,
      axis: "y",
      variables: ["--invest-detail-h"],
      stored: { "--invest-detail-h": detailHeight > 0 ? detailHeight : Math.round(startHeight) },
      compute: (dy) => ({
        "--invest-detail-h": detailDividerHeight({ marketHeight, startHeight }, dy),
      }),
      commit: (values) => patchSettings({ investDetailHeight: values["--invest-detail-h"] }),
      onReset: resetDetail,
    });
  }

  function resetDetail() {
    // The drag writes the variable straight onto the layout host; removing it
    // hands the split back to the CSS golden-ratio default.
    hostRef.current?.style.removeProperty("--invest-detail-h");
    patchSettings({ investDetailHeight: DEFAULT_INVEST_DETAIL_HEIGHT });
  }

  return (
    <div
      className={`study-layout invest-layout${focused ? ` ${focused}` : ""}`}
      ref={hostRef}
      // The arrangement follows a completed click on the content column (the
      // chart), the same rule StudyLayout and CodeLayout follow: working in
      // the chart puts it back in the middle and returns the agent to the
      // left column. The agent claims the middle from its own panel
      // (AgentPanelView's click capture); the list rail and the notes never
      // claim it.
      onClickCapture={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest(".content-pane")) setMainColumn("content");
      }}
      style={
        {
          "--invest-list-src": `${sideWidth}px`,
          "--invest-agent-src": `${agentWidth}px`,
          "--invest-content-src": `${contentWidth}px`,
          ...(detailHeight > 0 ? { "--invest-detail-h": `${detailHeight}px` } : {}),
        } as React.CSSProperties
      }
    >
      <div className="invest-list-col">
        <div className="invest-list-head" data-tauri-drag-region="deep">
          <button
            className="invest-view-btn"
            onClick={toggleInvestView}
            title="切换标的 / 板块视图 (⌘⌥S)"
          >
            {viewKind === "sectors" ? "板块" : "标的"}
          </button>
          <button
            className={`invest-view-btn invest-account-btn${viewKind === "account" ? " active" : ""}`}
            data-testid="invest-account-btn"
            onClick={toggleAccountView}
            title="长桥账户：资产与持仓"
          >
            账户
          </button>
          <span className="invest-list-spacer" />
          <button
            className="invest-ingest-btn"
            title="导入标的 / K 线 / 财务 / 资金流（akshare 导出的 JSON）"
            onClick={openImport}
          >
            导入
          </button>
          <button
            className="invest-ingest-btn"
            title="从已配置的信息源抓取今日热点(YAML: ~/.bnote/invest/sources.yaml)"
            disabled={busy === "ingest"}
            onClick={() => void runIngest()}
          >
            {busy === "ingest" ? "摄取中…" : "摄取"}
          </button>
        </div>
        <InstrumentList />
      </div>
      <div
        className="study-resizer resizer-invest-list"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整标的列表宽度"
        title="拖动调整标的列表宽度,双击恢复默认"
        onPointerDown={startListDrag}
      />
      <div className="study-left">
        <AgentSlot kind="invest" />
      </div>
      <div
        className="study-resizer resizer-agent"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整分析栏宽度"
        title="拖动调整分析栏宽度,双击恢复默认"
        onPointerDown={startSideDrag}
      />
      <div className="invest-center content-pane">
        <div className="invest-center-head" data-tauri-drag-region="deep">
          {/* Subscribed, not getState(): a render-time read would freeze the
             title at whatever was selected on mount. */}
          <span className="invest-center-title">
            {viewKind === "account" ? "长桥账户" : selectedTitle || "未选择标的"}
          </span>
          {viewKind === "account" ? (
            <button
              className="invest-center-refresh"
              data-testid="invest-account-refresh"
              disabled={accountBusy}
              title="重新读取长桥账户资产、持仓与实时报价"
              onClick={() => void useInvestAccountStore.getState().loadAccount(true)}
            >
              {accountBusy ? "刷新中…" : "刷新账户"}
            </button>
          ) : selectedScope?.startsWith("stock:") ? (
            <>
              <button
                className="invest-center-refresh"
                data-testid="invest-snapshot-refresh"
                disabled={busy === "snapshot"}
                title="重新抓取当前标的的实时快照（行情源可在 ~/.bnote/invest/quotes.yaml 配置）"
                onClick={() => void refreshSnapshot()}
              >
                {busy === "snapshot" ? "刷新中…" : "刷新快照"}
              </button>
              {/* Explicit Longbridge sync: pulls bars, financials, fund flow
                 and news into the local DB via the installed longbridge CLI. */}
              <button
                className="invest-center-refresh"
                data-testid="invest-longbridge-sync"
                disabled={busy === "longbridge"}
                title="用长桥同步当前标的的行情、K线、财务、资金流与新闻到本地库（需要已安装并登录 longbridge CLI）"
                onClick={() => void syncLongbridge()}
              >
                {busy === "longbridge" ? "同步中…" : "长桥同步"}
              </button>
            </>
          ) : null}
        </div>
        <div className="invest-center-content">
          {viewKind === "account" ? (
            <AccountPane />
          ) : (
            /* The market pane claims the invest region: the chart has no
             focusable element of its own, so without the attribute a click
             on the chart never hands the keyboard to the invest bindings
             and the ⌘⌥←/→ instrument switch dies after it. */
            <div className="invest-market" data-key-region="invest">
              <KlinePane />
              <div
                className="invest-splitter"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize chart and detail height"
                title="Drag to resize the chart and detail panes; double-click to restore the default split"
                data-testid="invest-detail-resizer"
                onPointerDown={startDetailDrag}
              />
              <DetailTabs />
            </div>
          )}
        </div>
      </div>
      <div
        className="study-resizer resizer-content"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整中间栏宽度"
        title="拖动调整中间栏宽度,双击恢复默认"
        onPointerDown={startContentDrag}
      />
      <div className="study-right">
        <div className="study-notes-head" data-tauri-drag-region="deep">
          <span className="study-notes-title">
            {currentFile ? fileNameOf(currentFile) : "笔记"}
          </span>
        </div>
        <DocTabs />
        {isJsonPath(currentFile) ? <JsonFilePane /> : <EditorPane />}
      </div>
      {toast ? <div className="invest-toast">{toast}</div> : null}
      {importOpen ? <ImportPanel /> : null}
    </div>
  );
}

function fileNameOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.(md|markdown|txt)$/i, "");
}
