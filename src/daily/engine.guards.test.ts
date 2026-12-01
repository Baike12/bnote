import {
  dailyText,
  deps,
  makeDocView,
  makeLink,
  memIO,
  sync,
  DAILY,
  VAULT,
} from "@/test/engineHarness";
import "@/test/engineHarness";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { toggleTodo } from "@/editor/ops";
import { registerEditorView, unregisterEditorView } from "@/editor/api";
import {
  applyIntents,
  dailyScaffoldWithRollover,
  dedupeIntents,
  intentsForRange,
  sendTodoToDaily,
  withFileLock,
  type DailyIO,
} from "./engine";
import { LinkStore } from "./links";
import { dailyScaffold } from "./model";

/** Where the metadata lands: the real API has no IPC in the test environment, so only the written bytes are intercepted. */

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 8, 23, 10, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("write discipline: the other side may be open in an editor", () => {
  it("when the other side is open in an editor the mirror patches that editor and writes no file", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const src = makeDocView("- [ ] 任务甲\n", "/vault/p.md");
    registerEditorView(src.view);
    try {
      const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [0]);
      const line = view.state.doc.line(3);
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: "- [x] 任务甲 ✅ 2026-09-23" },
      });
      await sync(view, DAILY, transactions, io, store);
      expect(src.view.state.doc.toString()).toBe("- [x] 任务甲 ✅ 2026-09-23\n");
      // The open editor is the newest baseline: writing the stale disk text would
      // be overwritten by the next autosave, so nothing lands on disk
      expect(files.has("/vault/p.md")).toBe(false);
    } finally {
      unregisterEditorView(src.view);
    }
  });

  it("sending while today's daily note is open in an editor patches that editor and writes no file", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const daily = makeDocView("# 2026-09-23\n", DAILY);
    registerEditorView(daily.view);
    try {
      const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
      await sendTodoToDaily(view, deps(io), store);
      expect(daily.view.state.doc.toString()).toBe(dailyText(["- [ ] 甲"]));
      expect(files.has(DAILY)).toBe(false);
    } finally {
      unregisterEditorView(daily.view);
    }
  });
});

describe("auto sync guards (stale intents and existing entries)", () => {
  it("a send intent whose block vanished before apply time writes nothing", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view } = makeDocView("- [ ] 别的\n", "/vault/p.md", [0]);
    await applyIntents(
      view,
      "/vault/p.md",
      [{ type: "send", rootHint: 1, text: "已删除" }],
      deps(io),
      store,
    );
    expect(files.size).toBe(0);
    expect(store.all()).toHaveLength(0);
  });

  it("a send intent does not append twice when a link for the text already exists", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "a1", kind: "auto", text: "甲" }));
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await applyIntents(
      view,
      "/vault/p.md",
      [{ type: "send", rootHint: 1, text: "甲" }],
      deps(io),
      store,
    );
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [ ] 甲\n");
    expect(store.all()).toHaveLength(1);
  });

  it("auto sync claims an entry today's note already holds instead of appending a duplicate", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 甲\n");
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [ ] 甲\n");
    expect(store.all()).toMatchObject([{ kind: "auto", text: "甲", dailyLine: 3 }]);
  });

  it("the daily entry deleted by hand: touching the source todo only unlinks, it is not resurrected", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "- [x] 任务甲 ✅ 2026-09-23" },
    });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("the source todo disappeared: editing the daily entry removes it locally and unlinks", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "- [ ] 别的\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [0]);
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.to, insert: "\n  - [ ] 新子项" } });
    await sync(view, DAILY, transactions, io, store);
    // The whole local block goes (the source it mirrored is gone) and the link is dropped
    expect(view.state.doc.toString()).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });
});

describe("send command: input guards and multi-cursor semantics", () => {
  it("no vault is open: a toast is shown and nothing is written", async () => {
    const { files, io } = memIO();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, { ...deps(io, toasts), vaultRoot: () => null }, new LinkStore());
    expect(toasts).toEqual(["没有打开仓库"]);
    expect(files.size).toBe(0);
  });

  it("the editor holds no file: a toast is shown and nothing is written", async () => {
    const { files, io } = memIO();
    const toasts: string[] = [];
    const state = EditorState.create({ doc: "- [ ] 甲\n" });
    const view = {
      get state() {
        return state;
      },
      get dom() {
        return { isConnected: true };
      },
      dispatch: () => {},
    } as unknown as EditorView;
    await sendTodoToDaily(view, deps(io, toasts), new LinkStore());
    expect(toasts).toEqual(["没有打开的笔记"]);
    expect(files.size).toBe(0);
  });

  it("multiple cursors send one entry per distinct line in document order, the plural toast counts them", async () => {
    const { files, io } = memIO();
    const doc = "- [ ] 甲\n- [ ] 乙\n";
    const toasts: string[] = [];
    const { view } = makeDocView(doc, "/vault/p.md", [0, doc.indexOf("乙"), doc.indexOf("乙")]);
    await sendTodoToDaily(view, deps(io, toasts), new LinkStore());
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲", "- [ ] 乙"]));
    expect(toasts).toEqual(["已发送 2 条到今日日记"]);
  });

  it("a line that is not a todo between two todo cursors is skipped, the todos still go", async () => {
    const { files, io } = memIO();
    const doc = "- [ ] 甲\n普通文字\n- [ ] 乙\n";
    const toasts: string[] = [];
    const { view } = makeDocView(doc, "/vault/p.md", [0, doc.indexOf("普通"), doc.indexOf("乙")]);
    await sendTodoToDaily(view, deps(io, toasts), new LinkStore());
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲", "- [ ] 乙"]));
    expect(toasts).toEqual(["已发送 2 条到今日日记"]);
  });

  it("the prepend position puts the entry at the front of the todo region", async () => {
    const { files, io } = memIO();
    files.set(DAILY, dailyText(["- [ ] 已有"]));
    const { view } = makeDocView("- [ ] 新的\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io), new LinkStore(), "prepend");
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 新的", "- [ ] 已有"]));
  });
});

describe("intent extraction and merging", () => {
  const start = (t: string) => EditorState.create({ doc: t }).doc;
  const link = makeLink({ id: "L", text: "甲" });

  it("touching an unlinked todo produces a send intent; an already linked one becomes a mirror", () => {
    const s = start("- [ ] 甲\n");
    const e = start("- [x] 甲 ✅ 2026-09-23\n");
    expect(intentsForRange(s, e, 0, s.length, 0, e.length, [], true)).toEqual([
      { type: "send", rootHint: 1, text: "甲" },
    ]);
    expect(intentsForRange(s, e, 0, s.length, 0, e.length, [link], true)).toEqual([
      { type: "mirror", linkId: "L", rootHint: 1, renamedTo: "甲" },
    ]);
  });

  it("touching a nested todo: the send anchor is the block root, not the child line itself", () => {
    const s = start("- [ ] 父\n  - [ ] 子\n");
    const e = start("- [ ] 父\n  - [x] 子\n");
    expect(intentsForRange(s, e, 0, s.length, 0, e.length, [], true)).toEqual([
      { type: "send", rootHint: 1, text: "父" },
    ]);
  });

  it("an empty-text todo is not sent automatically (still typing); a plain text line is not a todo and is not sent either", () => {
    const s = start("");
    const e = start("- [ ] \n");
    expect(intentsForRange(s, e, 0, 0, 0, e.length, [], true)).toEqual([]);
    const s2 = start("正文\n");
    const e2 = start("正文改\n");
    expect(intentsForRange(s2, e2, 0, s2.length, 0, e2.length, [], true)).toEqual([]);
  });

  it("a rename carries the new text; when the root turns into plain text the hint is empty", () => {
    const s = start("- [ ] 旧名\n");
    const e = start("- [ ] 新名\n");
    expect(
      intentsForRange(s, e, 0, s.length, 0, e.length, [makeLink({ id: "L", text: "旧名" })], true),
    ).toEqual([{ type: "mirror", linkId: "L", rootHint: 1, renamedTo: "新名" }]);
    const e2 = start("旧名\n");
    expect(
      intentsForRange(
        s,
        e2,
        0,
        s.length,
        0,
        e2.length,
        [makeLink({ id: "L", text: "旧名" })],
        true,
      ),
    ).toEqual([{ type: "mirror", linkId: "L", rootHint: null, renamedTo: null }]);
  });

  it("paste/drop transactions produce no send intent (allowSend=false)", () => {
    const s = start("- [ ] 甲\n");
    const e = start("- [x] 甲 ✅ 2026-09-23\n");
    expect(intentsForRange(s, e, 0, s.length, 0, e.length, [], false)).toEqual([]);
  });

  it("dedupeIntents: mirrors merge by link, sends merge by text", () => {
    const out = dedupeIntents([
      { type: "mirror", linkId: "L", rootHint: null, renamedTo: null },
      { type: "mirror", linkId: "L", rootHint: 3, renamedTo: null },
      { type: "send", rootHint: 5, text: "甲" },
      { type: "send", rootHint: 9, text: "甲" },
    ]);
    expect(out).toEqual([
      { type: "mirror", linkId: "L", rootHint: 3, renamedTo: null },
      { type: "send", rootHint: 5, text: "甲" },
    ]);
  });
});

describe("failure isolation", () => {
  it("a failed file operation does not poison later operations on the same path", async () => {
    const first = withFileLock("/vault/x.md", async () => {
      throw new Error("disk");
    });
    await expect(first).rejects.toThrow("disk");
    // The chain must settle to a resolved state even after a rejection.
    await expect(withFileLock("/vault/x.md", async () => "ok")).resolves.toBe("ok");
  });

  it("an unreadable Daily directory still yields today's bare scaffold, never a throw", async () => {
    const io: DailyIO = {
      readFile: async () => null,
      writeFile: async () => {},
      readDir: async () => {
        throw new Error("EACCES");
      },
    };
    await expect(dailyScaffoldWithRollover(io, VAULT, "2026-09-23")).resolves.toBe(
      dailyScaffold("2026-09-23"),
    );
  });

  it("a Daily directory that cannot be listed (null) also falls back to the bare scaffold", async () => {
    const io: DailyIO = {
      readFile: async () => null,
      writeFile: async () => {},
      readDir: async () => null,
    };
    await expect(dailyScaffoldWithRollover(io, VAULT, "2026-09-23")).resolves.toBe(
      dailyScaffold("2026-09-23"),
    );
  });
});
