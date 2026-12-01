import { dailyText, deps, makeDocView, makeLink, memIO, sync, DAILY } from "@/test/engineHarness";
import "@/test/engineHarness";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toggleTodo } from "@/editor/ops";
import { sendTodoToDaily } from "./engine";
import { LinkStore } from "./links";

/** Where the metadata lands: the real API has no IPC in the test environment, so only the written bytes are intercepted. */

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 8, 23, 10, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the send command", () => {
  it("sending a top-level todo with its subtree: the daily note file is created automatically, the mapping persists", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView(
      "# 项目\n\n- [ ] 写章节\n  - [ ] 查资料\n",
      "/vault/proj.md",
      [13],
    );
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 写章节", "  - [ ] 查资料"]));
    expect(store.all()).toHaveLength(1);
    expect(store.all()[0]).toMatchObject({
      kind: "copied",
      text: "写章节",
      srcLine: 3,
      dailyLine: 6,
    });
    expect(toasts).toEqual(["已发送到今日日记"]);
  });

  it("the daily note does not exist at send time: the created file first carries the unfinished todos of the previous note, the sent entry follows", async () => {
    const { files, io } = memIO();
    files.set(
      "/vault/Daily/2026-09-22.md",
      "# 2026-09-22\n\n- [x] 昨天做完 ✅ 2026-09-22\n- [ ] 昨天没做完\n",
    );
    const store = new LinkStore();
    const { view } = makeDocView("- [ ] 新任务\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 新任务"], ["- [ ] 昨天没做完"]));
  });

  it("a second send is appended after the existing entries in chronological order", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view: v1 } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(v1, deps(io), store);
    const { view: v2 } = makeDocView("- [ ] 乙\n", "/vault/p.md", [0]);
    await sendTodoToDaily(v2, deps(io), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲", "- [ ] 乙"]));
  });

  it("pressed on a child todo line: the child todo becomes a top-level entry, its own subtree keeps the hierarchy", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view } = makeDocView("- [ ] 父\n  - [ ] 子\n    - [ ] 孙\n", "/vault/p.md", [8]);
    await sendTodoToDaily(view, deps(io), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 子", "  - [ ] 孙"]));
    expect(store.all()[0]).toMatchObject({ text: "子", srcLine: 2 });
  });

  it("pressing the shortcut again does not send twice", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲"]));
    expect(store.all()).toHaveLength(1);
    expect(toasts[1]).toBe("已在今日日记中,自动保持同步");
  });

  it("when the block root is already linked, pressing on its child todo also reports that it is already synced", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 父\n  - [ ] 子\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    const { view: v2 } = makeDocView("- [ ] 父\n  - [ ] 子\n", "/vault/p.md", [8]);
    await sendTodoToDaily(v2, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 父", "  - [ ] 子"]));
    expect(store.all()).toHaveLength(1);
    expect(toasts[1]).toBe("已在今日日记中,自动保持同步");
  });

  it("an explicit send upgrades the recorded link into a real mapping", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r1", kind: "recorded" }));
    files.set(DAILY, "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    expect(store.getById("r1")?.kind).toBe("copied");
    expect(toasts).toEqual(["已在今日日记中,自动保持同步"]);
  });

  it("when the daily note already has an entry with the same text, it is claimed instead of appended twice", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 手写的\n\n正文\n");
    const store = new LinkStore();
    const { view } = makeDocView("- [ ] 手写的\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io), store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [ ] 手写的\n\n正文\n");
    expect(store.all()[0]).toMatchObject({ text: "手写的", dailyLine: 3 });
  });

  it("after today's daily note file was deleted, sending again rebuilds the file", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    files.delete(DAILY);
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲"]));
    expect(store.all()).toHaveLength(1);
    expect(toasts[1]).toBe("已发送到今日日记");
  });

  it("after an entry in today's daily note was deleted by hand, sending again appends it again", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    files.set(DAILY, "# 2026-09-23\n");
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 甲"]));
    expect(toasts[1]).toBe("已发送到今日日记");
  });

  it("the daily note entry of the ancestor mapping is gone too: pressing on the child todo sends it again", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("- [ ] 父\n  - [ ] 子\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    files.set(DAILY, "# 2026-09-23\n");
    const { view: v2 } = makeDocView("- [ ] 父\n  - [ ] 子\n", "/vault/p.md", [8]);
    await sendTodoToDaily(v2, deps(io, toasts), store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 子"]));
    expect(toasts[1]).toBe("已发送到今日日记");
  });

  it("yesterday's mapping does not block today's send (per-day ownership)", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const yesterday = "/vault/Daily/2026-09-22.md";
    store.upsert(makeLink({ id: "y1", day: "2026-09-22", dailyPath: yesterday }));
    files.set(yesterday, "# 2026-09-22\n\n- [ ] 任务甲\n");
    const { view } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    // The rollover carried the unfinished todo into 历史待办 already, and an
    // entry with the same text is claimed instead of being listed twice.
    expect(files.get(DAILY)).toBe(dailyText([], ["- [ ] 任务甲"]));
    expect(files.get(yesterday)).toBe("# 2026-09-22\n\n- [ ] 任务甲\n"); // the link of yesterday is kept
    expect(store.all()).toHaveLength(2);
    expect(toasts[0]).toBe("已发送到今日日记");
  });

  it("a non-todo line / the daily note file itself: a toast is shown and nothing is written to disk", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const toasts: string[] = [];
    const { view } = makeDocView("普通文字\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io, toasts), store);
    expect(toasts).toEqual(["光标行不是待办"]);
    const { view: v2 } = makeDocView("- [ ] 甲\n", DAILY, [0]);
    await sendTodoToDaily(v2, deps(io, toasts), store);
    expect(toasts[1]).toBe("当前就是日记,无需发送");
    expect(files.size).toBe(0);
  });
});

describe("auto sync (touch sends)", () => {
  it("checking an unmapped todo → sent to today's daily note (with a ✅ stamp, the checked state travels with the line)", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 任务甲\n- [ ] 任务乙\n", "/vault/p.md", [0]);
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(dailyText(["- [x] 任务甲 ✅ 2026-09-23"]));
    expect(store.all()[0]).toMatchObject({ kind: "auto", text: "任务甲", srcLine: 1 });
  });

  it("editing an unchecked todo also syncs automatically (existence is enough, checking first is not required)", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 新任务\n", "/vault/p.md", [6]);
    view.dispatch({ changes: { from: 9, to: 9, insert: "!" } }); // a plain text edit, nothing checked
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 新任务!"]));
    expect(store.all()[0]).toMatchObject({ kind: "auto", text: "新任务!" });
  });

  it("the send is appended after the existing entries (chronological order)", async () => {
    const { files, io } = memIO();
    files.set(DAILY, dailyText(["- [ ] 早上的事"]));
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(dailyText(["- [ ] 早上的事", "- [x] 任务甲 ✅ 2026-09-23"]));
  });

  it("the send also follows when it creates the daily note: the unfinished todos of the previous note come first, the sent entry after them", async () => {
    const { files, io } = memIO();
    files.set("/vault/Daily/2026-09-22.md", "# 2026-09-22\n\n- [ ] 昨天没做完\n");
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(dailyText(["- [x] 任务甲 ✅ 2026-09-23"], ["- [ ] 昨天没做完"]));
  });

  it("unchecking a recorded todo again: the daily note entry is removed, the link is dropped", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r1", kind: "recorded" }));
    files.set(DAILY, "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    const { view, transactions } = makeDocView("- [x] 任务甲 ✅ 2026-09-23\n", "/vault/p.md", [0]);
    // Same as a click on the checkbox: the box flips back and the stamp is stripped
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("unchecking a stamped recorded entry on the daily side: the source todo keeps its full text (boxLen, not a hard-coded 3)", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r2", kind: "recorded" }));
    files.set(DAILY, "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    files.set("/vault/p.md", "- [x] 任务甲 ✅ 2026-09-23\n");
    const { view, transactions } = makeDocView(
      "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n",
      DAILY,
      [0],
    );
    // Same as a click on the daily side checkbox: box flips back, stamp stripped.
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, DAILY, transactions, io, store);
    // The regression: a hard-coded `markFrom + 3` cut one char deeper because
    // BOX_RE consumes the separator space too, writing back a truncated text.
    expect(files.get("/vault/p.md")).toBe("- [ ] 任务甲\n");
    // The daily side edits its own view doc; only the source file is written back.
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("unchecking a stamped recorded entry without a separator space also keeps the text intact", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r3", kind: "recorded" }));
    files.set(DAILY, "# 2026-09-23\n\n- [x]任务甲 ✅ 2026-09-23\n");
    files.set("/vault/p.md", "- [x]任务甲 ✅ 2026-09-23\n");
    const { view, transactions } = makeDocView(
      "# 2026-09-23\n\n- [x]任务甲 ✅ 2026-09-23\n",
      DAILY,
      [0],
    );
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ]任务甲" } });
    await sync(view, DAILY, transactions, io, store);
    expect(files.get("/vault/p.md")).toBe("- [ ]任务甲\n");
  });

  it("touching a child todo (parent not linked): the whole block is sent with the root, the mirror semantics keep the original hierarchy", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view, transactions } = makeDocView(
      "- [ ] 父\n  - [ ] 子\n    - [ ] 孙\n",
      "/vault/p.md",
      [8],
    );
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(
      dailyText(["- [ ] 父", "  - [x] 子 ✅ 2026-09-23", "    - [ ] 孙"]),
    );
    expect(store.all()[0]).toMatchObject({ kind: "auto", text: "父" });
  });

  it("touching a child todo (parent already linked): mirrored to the daily note with the block, not sent twice", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "p1", text: "父", srcLine: 1, dailyLine: 3 }));
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 父\n  - [ ] 子\n    - [ ] 孙\n");
    const { view, transactions } = makeDocView(
      "- [ ] 父\n  - [ ] 子\n    - [ ] 孙\n",
      "/vault/p.md",
      [8],
    );
    toggleTodo(view);
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(
      "# 2026-09-23\n\n- [ ] 父\n  - [x] 子 ✅ 2026-09-23\n    - [ ] 孙\n",
    );
    expect(store.all()).toHaveLength(1); // no new link was created for the child
  });
});
