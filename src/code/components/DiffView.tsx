import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { codeApi } from "../api";
import { changeDir, changeName, changeTotals, changesForSource, type FileChange } from "../changes";
import {
  alignHunk,
  diffStats,
  parseUnifiedDiff,
  revealScrollTop,
  type DiffHunk,
  type ParsedDiff,
} from "../diff";
import { useCodeStore } from "../store";

/**
 * The diff pane: the changed files of the project, each expandable into its
 * own patch (the shape the ZCode git pane uses).
 *
 * Rows are **open by default** and fold independently: a change set is meant
 * to be read as a whole (and the coding agent opens this pane when it edits),
 * not through a one-file accordion. The patches load lazily per row — a
 * folded row costs nothing, and only an open one reads its patch (a large
 * repository must not read every patch just to open the pane). `gitRev` is one
 * of the request's inputs, so a save, a stage or a refresh re-reads every
 * open row — no patch on screen is from before the edit.
 *
 * The backend hands over raw unified diff text per file (`git diff
 * --no-color`); parsing, colours and the side-by-side alignment are frontend
 * concerns (`src/code/diff.ts`). The list comes from the git status every save
 * refreshes, so the counts on the rows are the counts of the tree on screen.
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
  const patches = usePatches(root, staged, gitRev, openPaths);

  // The tree's change view and this pane are two windows on one change set:
  // naming a file in the tree brings its patch to the top here. The request
  // is consumed once, so a later re-render (a save's re-read, a fold) does
  // not move the pane under the reader.
  const diffTarget = useCodeStore((s) => s.diffTarget);
  const clearDiffTarget = useCodeStore((s) => s.clearDiffTarget);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!diffTarget) return;
    clearDiffTarget();
    const body = bodyRef.current;
    if (!body) return;
    const row = Array.from(body.querySelectorAll<HTMLElement>("[data-diff-path]")).find(
      (el) => el.dataset.diffPath === diffTarget.path,
    );
    if (!row) return;
    body.scrollTop = revealScrollTop(
      body.scrollTop,
      body.getBoundingClientRect().top,
      row.getBoundingClientRect().top,
    );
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
      <div className="code-diff-body" ref={bodyRef}>
        {!git?.isRepo && <div className="code-diff-empty">这个项目不是 git 仓库</div>}
        {git?.isRepo && changes.length === 0 && (
          <div className="code-diff-empty">{staged ? "暂存区没有改动" : "工作区没有改动"}</div>
        )}
        {changes.map((change) => (
          <ChangeRow
            key={change.path}
            change={change}
            open={!collapsed.has(change.path)}
            patch={patches.get(patchEntryKey(root, staged, change.path)) ?? null}
            sideBySide={sideBySide}
          />
        ))}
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
 */
function usePatches(root: string, staged: boolean, gitRev: number, paths: string[]) {
  const cache = useRef(new Map<string, PatchState>());
  const [, bump] = useReducer((n: number) => n + 1, 0);
  // The list's identity changes every render; the joined key is the dependency.
  const pathsKey = paths.join("\n");
  useEffect(() => {
    if (!root || pathsKey === "") return;
    let cancelled = false;
    const pending = paths.filter((path) => {
      const entry = cache.current.get(patchEntryKey(root, staged, path));
      return !entry || entry.rev !== gitRev;
    });
    let next = 0;
    const run = () => {
      if (cancelled || next >= pending.length) return;
      const path = pending[next];
      next += 1;
      const key = patchEntryKey(root, staged, path);
      const previous = cache.current.get(key);
      cache.current.set(key, {
        rev: gitRev,
        loading: true,
        text: previous?.text ?? null,
        error: null,
      });
      bump();
      codeApi.gitDiff(root, path, staged).then(
        (text) => {
          if (cancelled) return;
          cache.current.set(key, { rev: gitRev, loading: false, text, error: null });
          bump();
          run();
        },
        (e: unknown) => {
          if (cancelled) return;
          cache.current.set(key, { rev: gitRev, loading: false, text: null, error: String(e) });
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
  return cache.current;
}

/** One changed file: a header row (name, path, counts) and its patch when open. */
const ChangeRow = memo(function ChangeRow({
  change,
  open,
  patch,
  sideBySide,
}: {
  change: FileChange;
  open: boolean;
  patch: PatchState | null;
  sideBySide: boolean;
}) {
  const toggleFile = useCodeStore((s) => s.toggleDiffFile);
  const parsed = useMemo<ParsedDiff | null>(
    () => (patch?.text != null ? parseUnifiedDiff(patch.text) : null),
    [patch?.text],
  );
  const stats = useMemo(() => (parsed ? diffStats(parsed) : null), [parsed]);
  const hunks = useMemo(() => parsed?.files.flatMap((file) => file.hunks) ?? [], [parsed]);
  const dir = changeDir(change.path);

  return (
    <div className={`code-change${open ? " is-open" : ""}`} data-diff-path={change.path}>
      <button
        type="button"
        className="code-change-head"
        aria-expanded={open}
        title={change.origPath ? `${change.origPath} → ${change.path}` : change.path}
        onClick={() => toggleFile(change.path)}
      >
        <span className={`code-change-kind is-${change.kind}`} aria-hidden="true" />
        <span className="code-change-name">{changeName(change.path)}</span>
        {change.origPath && (
          <span className="code-change-was">← {changeName(change.origPath)}</span>
        )}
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
      {open && (
        <div className="code-change-body">
          {!parsed && !patch?.error && <div className="code-diff-empty">读取改动…</div>}
          {patch?.error && <div className="code-diff-error">{patch.error}</div>}
          {parsed && hunks.length === 0 && stats && (
            <div className="code-diff-empty">
              {stats.added === 0 && stats.removed === 0
                ? "这个文件没有文本差异"
                : "差异只能在这里看(二进制或过大)"}
            </div>
          )}
          {hunks.map((hunk, index) =>
            sideBySide ? (
              <SideBySideHunk key={index} hunk={hunk} />
            ) : (
              <UnifiedHunk key={index} hunk={hunk} />
            ),
          )}
        </div>
      )}
    </div>
  );
});

function UnifiedHunk({ hunk }: { hunk: DiffHunk }) {
  return (
    <div className="code-hunk">
      <div className="code-hunk-head">
        @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@ {hunk.section}
      </div>
      {hunk.lines.map((line, i) => (
        <div key={i} className={`code-diff-line is-${line.type}`}>
          <span className="code-diff-num">{line.oldLine ?? ""}</span>
          <span className="code-diff-num">{line.newLine ?? ""}</span>
          <span className="code-diff-sign">
            {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
          </span>
          <span className="code-diff-text">{line.text}</span>
        </div>
      ))}
    </div>
  );
}

function SideBySideHunk({ hunk }: { hunk: DiffHunk }) {
  const rows = useMemo(() => alignHunk(hunk), [hunk]);
  return (
    <div className="code-hunk is-side">
      <div className="code-hunk-head">
        @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@ {hunk.section}
      </div>
      {rows.map((row, i) => (
        <div key={i} className="code-diff-row">
          <div className={`code-diff-cell${row.left ? ` is-${row.left.type}` : " is-empty"}`}>
            <span className="code-diff-num">{row.left?.oldLine ?? ""}</span>
            <span className="code-diff-text">{row.left?.text ?? ""}</span>
          </div>
          <div className={`code-diff-cell${row.right ? ` is-${row.right.type}` : " is-empty"}`}>
            <span className="code-diff-num">{row.right?.newLine ?? ""}</span>
            <span className="code-diff-text">{row.right?.text ?? ""}</span>
          </div>
        </div>
      ))}
    </div>
  );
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
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}
