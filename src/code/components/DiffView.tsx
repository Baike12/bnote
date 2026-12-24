import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAppStore } from "@/state/appStore";
import { codeApi } from "../api";
import { changeDir, changeName, changeTotals, changesForSource, type FileChange } from "../changes";
import {
  anchoredScrollTop,
  buildDiffGroup,
  captureDiffAnchor,
  compileDiffRows,
  groupScrollTop,
  layoutDiffRows,
  visibleDiffWindow,
  type DiffAnchor,
  type DiffGroup,
  type DiffPatchSnapshot,
  type DiffVirtualRow,
} from "../diffVirtual";
import { diffStats, parseUnifiedDiff, type ParsedDiff } from "../diff";
import { useCodeStore } from "../store";
import { useDiffRowHeights, type DiffRowRegistrar } from "./useDiffRowHeights";

/** Extra rows mounted above and below the viewport: a fast wheel or a drag never shows a blank band. */
const DIFF_OVERSCAN_PX = 400;

/**
 * The diff pane: the changed files of the project, each expandable into its
 * own patch (the shape the ZCode git pane uses).
 *
 * Rows are **open by default** and fold independently: a change set is meant
 * to be read as a whole, not through a one-file accordion. The patches load lazily per row — a
 * folded row costs nothing, and only an open one reads its patch (a large
 * repository must not read every patch just to open the pane). `gitRev` is one
 * of the request's inputs, so a save, a stage or a refresh re-reads every
 * open row — no patch on screen is from before the edit.
 *
 * The backend hands over raw unified diff text per file (`git diff
 * --no-color`); parsing, colours and the side-by-side alignment are frontend
 * concerns (`src/code/diff.ts`). The list comes from the git status every save
 * refreshes, so the counts on the rows are the counts of the tree on screen.
 *
 * **Virtualized** (`src/code/diffVirtual.ts`): only the rows around the
 * viewport are mounted. Every row wraps long lines, so resizing the pane
 * re-wraps only the visible window; the rest of a large change set stays as
 * offsets and data. Each file is an absolutely positioned group whose sticky
 * header is still constrained to its own patch, exactly as when all rows were
 * in the DOM.
 */
export function DiffView() {
  const root = useCodeStore((s) => s.project?.root ?? "");
  const git = useCodeStore((s) => s.git);
  const gitRev = useCodeStore((s) => s.gitRev);
  const staged = useCodeStore((s) => s.diffStaged);
  const toggleStaged = useCodeStore((s) => s.toggleDiffStaged);
  const setDiff = useCodeStore((s) => s.setDiff);
  const refreshGit = useCodeStore((s) => s.refreshGit);
  const collapsed = useCodeStore((s) => s.diffCollapsed);
  const codeFontSize = useAppStore((s) => s.settings.codeFontSize);

  const changes = useMemo(
    () => changesForSource(git, staged ? "staged" : "worktree"),
    [git, staged],
  );
  const totals = useMemo(() => changeTotals(changes), [changes]);
  const [sideBySide, setSideBySide] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Every changed file is unfolded unless the user folded it: a change set is
  // read as a whole, so the open rows are the complement of `diffCollapsed`.
  const openPaths = useMemo(
    () => changes.filter((c) => !collapsed.has(c.path)).map((c) => c.path),
    [changes, collapsed],
  );
  const { entries: patchEntries, version: patchVersion } = usePatches(
    root,
    staged,
    gitRev,
    openPaths,
  );

  // One group per changed file; a group whose inputs did not move is reused so
  // an arriving patch or another file's fold does not re-align/re-flatten the
  // whole change set.
  const groupCache = useRef(new Map<string, { signature: string; group: DiffGroup }>());
  const groups = useMemo<DiffGroup[]>(() => {
    const nextCache = new Map<string, { signature: string; group: DiffGroup }>();
    const result: DiffGroup[] = [];
    for (const change of changes) {
      const state = patchEntries.get(patchEntryKey(root, staged, change.path));
      const open = !collapsed.has(change.path);
      const signature = [
        open ? "1" : "0",
        sideBySide ? "1" : "0",
        change.kind,
        change.added,
        change.removed,
        change.origPath ?? "",
        state ? `${state.id}:${state.error ?? ""}` : "-",
      ].join("|");
      let cached = groupCache.current.get(change.path);
      if (cached === undefined || cached.signature !== signature) {
        const snapshot: DiffPatchSnapshot | null = state
          ? {
              id: state.id,
              loading: state.loading,
              error: state.error,
              parsed: state.parsed,
              stats: state.stats,
            }
          : null;
        cached = { signature, group: buildDiffGroup(change, open, snapshot, sideBySide) };
      }
      nextCache.set(change.path, cached);
      result.push(cached.group);
    }
    groupCache.current = nextCache;
    return result;
    // `patchEntries` is a ref map that mutates in place; `patchVersion` is its change signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes, collapsed, patchVersion, patchEntries, sideBySide, root, staged]);

  const {
    measured: measuredHeights,
    version: heightsVersion,
    register: registerRow,
    prune: pruneHeights,
  } = useDiffRowHeights();
  // The flat row model (content, row order, key index, monospace columns) is
  // compiled once per group change; a width drag only re-runs the offsets.
  const rowIndex = useMemo(() => compileDiffRows(groups), [groups]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const layout = useMemo(
    () => layoutDiffRows(rowIndex, measuredHeights, codeFontSize, viewportWidth),
    // `measuredHeights` is a ref map that mutates in place; `heightsVersion` is its change signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rowIndex, measuredHeights, heightsVersion, codeFontSize, viewportWidth],
  );

  const layoutRef = useRef(layout);
  const viewportHeightRef = useRef(0);
  const viewportWidthRef = useRef(0);
  const anchorRef = useRef<DiffAnchor | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  // The visible window depends on the scrollport height, which moves with the
  // window, the terminal drawer and the pane layout; the offscreen height
  // estimates depend on its width.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const update = () => {
      const height = body.clientHeight;
      if (height !== viewportHeightRef.current) {
        viewportHeightRef.current = height;
        setViewportHeight(height);
      }
      const width = body.clientWidth;
      if (width !== viewportWidthRef.current) {
        viewportWidthRef.current = width;
        setViewportWidth(width);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  // A row height changed (width drag, wrap, expanded hunk): keep the row that
  // owns the top of the viewport at the same screen offset instead of letting
  // the browser's scroll anchoring or a plain scrollTop jump the text.
  useLayoutEffect(() => {
    layoutRef.current = layout;
    const body = bodyRef.current;
    const anchor = anchorRef.current;
    if (!body || anchor === null || viewportHeight <= 0) return;
    const next = anchoredScrollTop(layout, anchor, viewportHeight);
    if (next === null) {
      anchorRef.current = null;
      return;
    }
    if (Math.abs(body.scrollTop - next) > 0.5) {
      body.scrollTop = next;
      setScrollTop(next);
    }
  }, [layout, viewportHeight]);

  const handleScroll = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    const next = body.scrollTop;
    anchorRef.current = captureDiffAnchor(layoutRef.current, next);
    setScrollTop(next);
  }, []);

  // Measured heights of rows that are no longer in the layout (patch reloaded,
  // row folded) are dropped; their keys can never match a rendered row again.
  useEffect(() => {
    pruneHeights(layoutRef.current.index.rows);
  }, [groups, pruneHeights]);

  const visible = useMemo(
    () => visibleDiffWindow(layout, scrollTop, viewportHeight, DIFF_OVERSCAN_PX),
    [layout, scrollTop, viewportHeight],
  );

  // The tree's change view and this pane are two windows on one change set:
  // naming a file in the tree brings its patch to the top here. The request
  // is consumed once, so a later re-render (a save's re-read, a fold) does
  // not move the pane under the reader. The file's header becomes the scroll
  // anchor, so the patch arriving or wrapping after the jump keeps it pinned.
  const diffTarget = useCodeStore((s) => s.diffTarget);
  const clearDiffTarget = useCodeStore((s) => s.clearDiffTarget);
  useEffect(() => {
    if (!diffTarget) return;
    clearDiffTarget();
    const body = bodyRef.current;
    if (!body) return;
    const current = layoutRef.current;
    const top = groupScrollTop(current, diffTarget.path);
    if (top === null) return;
    const target = current.groups.find((entry) => entry.group.path === diffTarget.path);
    anchorRef.current = target ? { key: target.group.header.key, offset: 0 } : null;
    body.scrollTop = top;
    setScrollTop(body.scrollTop);
  }, [diffTarget, clearDiffTarget]);

  return (
    <div className="code-diff">
      <div className="code-diff-head">
        <span className="code-diff-title">改动</span>
        <span className="code-diff-stats">
          <span className="is-add">+{totals.added}</span>
          <span className="is-del">-{totals.removed}</span>
        </span>
        <button
          type="button"
          className="code-diff-btn"
          onClick={toggleStaged}
          title="切换工作区 / 暂存区视角"
        >
          {staged ? "暂存区" : "工作区"}
        </button>
        <button
          type="button"
          className="code-diff-btn"
          onClick={() => setSideBySide((v) => !v)}
          title="切换并排 / 统一视图"
        >
          {sideBySide ? "并排" : "统一"}
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="code-diff-icon"
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void refreshGit().finally(() => setRefreshing(false));
          }}
          title="重新读取 git 状态与改动"
          aria-label="刷新"
        >
          <RefreshIcon />
        </button>
        <button
          type="button"
          className="code-diff-icon"
          onClick={() => setDiff(false)}
          title="关闭改动列表,回到文件"
          aria-label="关闭"
        >
          <CloseIcon />
        </button>
      </div>
      <div className="code-diff-body" ref={bodyRef} onScroll={handleScroll}>
        {!git?.isRepo && <div className="code-diff-empty">这个项目不是 git 仓库</div>}
        {git?.isRepo && changes.length === 0 && (
          <div className="code-diff-empty">{staged ? "暂存区没有改动" : "工作区没有改动"}</div>
        )}
        {layout.index.rows.length > 0 && (
          <div className="code-diff-list" style={{ height: layout.totalHeight }}>
            {visible.map((entry) => {
              const groupLayout = layout.groups[entry.groupIndex];
              const group = groupLayout.group;
              const rows: ReactNode[] = [];
              for (let i = entry.bodyStart; i < entry.bodyEnd; i += 1) {
                const flat = layout.index.rows[i];
                rows.push(
                  <DiffRowView
                    key={flat.row.key}
                    row={flat.row}
                    top={layout.tops[i] - groupLayout.bodyTop}
                    register={registerRow}
                  />,
                );
              }
              return (
                <div
                  key={group.path}
                  className={`code-change${group.open ? " is-open" : ""}`}
                  data-diff-path={group.path}
                  style={{ top: groupLayout.top, height: groupLayout.height }}
                >
                  <ChangeHead
                    change={group.change}
                    open={group.open}
                    rowKey={group.header.key}
                    register={registerRow}
                  />
                  {group.open && (
                    <div className="code-change-body" style={{ height: groupLayout.bodyHeight }}>
                      {rows}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** How many patches are read at once: every row is open, so an unscaled burst
 * would start one git process per changed file in the same tick. */
const PATCH_CONCURRENCY = 4;

interface PatchState {
  /** The git revision this text was read at (`gitRev`). */
  rev: number;
  loading: boolean;
  text: string | null;
  error: string | null;
  /** Identity of the parsed content; advances whenever the text changes. */
  id: number;
  parsed: ParsedDiff | null;
  stats: { added: number; removed: number } | null;
}

/** The patch cache key: the same relative path means different text per root and side. */
function patchEntryKey(root: string, staged: boolean, path: string): string {
  return `${root}\n${staged ? "staged" : "worktree"}\n${path}`;
}

/**
 * The patches of the open rows, read `PATCH_CONCURRENCY` at a time.
 *
 * The cache is the single owner of what is on screen: an entry remembers the
 * revision it was read at, so unfolding a row later only reads that row, while
 * a save (a new `gitRev`) re-reads every open row. The previous text stays
 * while the new revision loads — a row must not blank on every save.
 *
 * Parsing happens here, once per completed read, so the row model is ready
 * before the virtual window asks for offsets (and an unchanged patch keeps its
 * parsed diff, id and measured row heights across a refresh).
 */
function usePatches(root: string, staged: boolean, gitRev: number, paths: string[]) {
  const cache = useRef(new Map<string, PatchState>());
  const nextId = useRef(1);
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  // The list's identity changes every render; the joined key is the dependency.
  const pathsKey = paths.join("\n");
  useEffect(() => {
    if (!root || pathsKey === "") return;
    let cancelled = false;
    const pending = paths.filter((path) => {
      const entry = cache.current.get(patchEntryKey(root, staged, path));
      return !entry || entry.rev !== gitRev || entry.loading;
    });
    let next = 0;
    const run = () => {
      if (cancelled || next >= pending.length) return;
      const path = pending[next];
      next += 1;
      const key = patchEntryKey(root, staged, path);
      const previous = cache.current.get(key);
      if (previous) {
        cache.current.set(key, { ...previous, rev: gitRev, loading: true });
      } else {
        cache.current.set(key, {
          rev: gitRev,
          loading: true,
          text: null,
          error: null,
          id: nextId.current++,
          parsed: null,
          stats: null,
        });
      }
      codeApi.gitDiff(root, path, staged).then(
        (text) => {
          if (cancelled) return;
          const existing = cache.current.get(key);
          if (
            existing !== undefined &&
            existing.text === text &&
            existing.parsed !== null &&
            existing.error === null
          ) {
            // Same text at a newer revision: keep the parsed patch (and its
            // row keys/heights) instead of rebuilding the whole row model.
            cache.current.set(key, { ...existing, rev: gitRev, loading: false });
          } else {
            const parsed = parseUnifiedDiff(text);
            const stats = diffStats(parsed);
            cache.current.set(key, {
              rev: gitRev,
              loading: false,
              text,
              error: null,
              id: nextId.current++,
              parsed,
              stats,
            });
            bump();
          }
          run();
        },
        (e: unknown) => {
          if (cancelled) return;
          cache.current.set(key, {
            rev: gitRev,
            loading: false,
            text: null,
            error: String(e),
            id: nextId.current++,
            parsed: null,
            stats: null,
          });
          bump();
          run();
        },
      );
    };
    for (let i = 0; i < PATCH_CONCURRENCY; i += 1) run();
    return () => {
      cancelled = true;
    };
    // `paths` is read through `pathsKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, staged, gitRev, pathsKey]);
  return { entries: cache.current, version };
}

/** One changed file's header row; it sticks to the top of the scrollport while its patch is on screen. */
const ChangeHead = memo(function ChangeHead({
  change,
  open,
  rowKey,
  register,
}: {
  change: FileChange;
  open: boolean;
  rowKey: string;
  register: DiffRowRegistrar;
}) {
  const toggleFile = useCodeStore((s) => s.toggleDiffFile);
  const ref = useCallback(
    (element: HTMLButtonElement | null) => register(rowKey, element),
    [register, rowKey],
  );
  const dir = changeDir(change.path);
  return (
    <button
      ref={ref}
      type="button"
      className="code-change-head"
      aria-expanded={open}
      title={change.origPath ? `${change.origPath} → ${change.path}` : change.path}
      onClick={() => toggleFile(change.path)}
    >
      <span className={`code-change-kind is-${change.kind}`} aria-hidden="true" />
      <span className="code-change-name">{changeName(change.path)}</span>
      {change.origPath && <span className="code-change-was">← {changeName(change.origPath)}</span>}
      {dir && <span className="code-change-dir">{dir}</span>}
      <span className="spacer" />
      <span className="code-diff-stats">
        <span className="is-add">+{change.added}</span>
        <span className="is-del">-{change.removed}</span>
      </span>
      <span className={`code-change-chevron${open ? " is-open" : ""}`} aria-hidden="true">
        ▾
      </span>
    </button>
  );
});

/** One body row of a patch (or the message standing in for a patch that has no text diff). */
const DiffRowView = memo(function DiffRowView({
  row,
  top,
  register,
}: {
  row: DiffVirtualRow;
  top: number;
  register: DiffRowRegistrar;
}) {
  const ref = useCallback(
    (element: HTMLElement | null) => register(row.key, element),
    [register, row.key],
  );
  const style = { top };
  switch (row.kind) {
    case "header":
      return null;
    case "hunk":
      return (
        <div ref={ref} className="code-hunk-head" style={style}>
          {row.label}
        </div>
      );
    case "line":
      return (
        <div ref={ref} className={`code-diff-line is-${row.line.type}`} style={style}>
          <span className="code-diff-num">{row.line.oldLine ?? ""}</span>
          <span className="code-diff-num">{row.line.newLine ?? ""}</span>
          <span className="code-diff-sign">
            {row.line.type === "add" ? "+" : row.line.type === "remove" ? "-" : " "}
          </span>
          <span className="code-diff-text">{row.line.text}</span>
        </div>
      );
    case "pair":
      return (
        <div ref={ref} className="code-diff-row" style={style}>
          <div
            className={`code-diff-cell${row.row.left ? ` is-${row.row.left.type}` : " is-empty"}`}
          >
            <span className="code-diff-num">{row.row.left?.oldLine ?? ""}</span>
            <span className="code-diff-text">{row.row.left?.text ?? ""}</span>
          </div>
          <div
            className={`code-diff-cell${row.row.right ? ` is-${row.row.right.type}` : " is-empty"}`}
          >
            <span className="code-diff-num">{row.row.right?.newLine ?? ""}</span>
            <span className="code-diff-text">{row.row.right?.text ?? ""}</span>
          </div>
        </div>
      );
    case "message":
      return (
        <div
          ref={ref}
          className={row.tone === "error" ? "code-diff-error" : "code-diff-empty"}
          style={style}
        >
          {messageCopy(row)}
        </div>
      );
  }
});

function messageCopy(row: Extract<DiffVirtualRow, { kind: "message" }>): string {
  if (row.tone === "error") return row.text;
  switch (row.reason) {
    case "loading":
      return "读取改动…";
    case "no-text-diff":
      return "这个文件没有文本差异";
    case "binary-or-large":
      return "差异只能在这里看(二进制或过大)";
  }
}

/** Refresh: a circular arrow, the action ZCode's git pane puts at the right. */
function RefreshIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 8a5 5 0 1 1-1.7-3.8" />
      <path d="M13 2.6V6h-3.4" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}
