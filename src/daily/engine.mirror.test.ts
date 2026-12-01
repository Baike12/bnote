import {
  dailyText,
  deps,
  makeDocView,
  makeLink,
  memIO,
  sync,
  writtenBytes,
  DAILY,
  VAULT,
} from "@/test/engineHarness";
import "@/test/engineHarness";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendTodoToDaily } from "./engine";
import { ensureLinks, flushLinksPersist, hasPendingLinksPersist, LinkStore } from "./links";

/** Where the metadata lands: the real API has no IPC in the test environment, so only the written bytes are intercepted. */

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 8, 23, 10, 0, 0) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("two-way mirroring", () => {
  it("completing a copied todo on the source side: the daily note entry is checked in sync, the entry is kept", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    const { view, transactions } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io), store); // establish the link
    const line = view.state.doc.line(1);
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "- [x] 任务甲 ✅ 2026-09-23" },
    });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe(dailyText(["- [x] 任务甲 ✅ 2026-09-23"]));
    expect(store.all()).toHaveLength(1);
  });

  it("uncompleting a copied todo on the source side: both sides go back to unchecked, the entry is kept", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    files.set(DAILY, "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    const { view, transactions } = makeDocView("- [x] 任务甲 ✅ 2026-09-23\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [ ] 任务甲\n");
    expect(store.all()).toHaveLength(1); // kind "copied": the entry stays
  });

  it("checking on the daily note side: mirrored back to the source file with a ✅ stamp", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "- [ ] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [14]);
    const line = view.state.doc.line(3);
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "- [x] 任务甲 ✅ 2026-09-23" },
    });
    await sync(view, DAILY, transactions, io, store);
    expect(files.get("/vault/p.md")).toBe("- [x] 任务甲 ✅ 2026-09-23\n");
  });

  it("adding a child todo on the daily note side: mirrored back to the source and the source root indentation is restored", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "  - [ ] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [14]);
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.to, insert: "\n  - [ ] 新子项" } });
    await sync(view, DAILY, transactions, io, store);
    expect(files.get("/vault/p.md")).toBe("  - [ ] 任务甲\n    - [ ] 新子项\n");
  });

  it("renaming on the source side: the daily note entry follows, the link anchor moves to the new text", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1", text: "旧名" }));
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 旧名\n");
    const { view, transactions } = makeDocView("- [ ] 旧名\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 新名" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n\n- [ ] 新名\n");
    expect(store.getById("c1")).toMatchObject({ text: "新名" });
  });

  it("the source root turns into plain text (the todo is cancelled): the daily note entry is deleted and the link is dropped", async () => {
    const { files, io } = memIO();
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 任务甲\n");
    const { view, transactions } = makeDocView("- [ ] 任务甲\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "任务甲" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("the daily note entry was deleted by the user: only the link is dropped, the source todo is kept", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "- [ ] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView(
      "# 2026-09-23\n\n- [ ] 任务甲\n\n正文\n",
      DAILY,
      [0],
    );
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.from, to: line.to + 1, insert: "" } });
    await sync(view, DAILY, transactions, io, store);
    expect(files.get("/vault/p.md")).toBe("- [ ] 任务甲\n");
    expect(store.all()).toHaveLength(0);
  });

  it("the daily note side root turns into plain text: only the link is dropped, the source is untouched", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "- [ ] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [14]);
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "任务甲" } });
    await sync(view, DAILY, transactions, io, store);
    expect(files.get("/vault/p.md")).toBe("- [ ] 任务甲\n");
    expect(store.all()).toHaveLength(0);
  });

  it("the file on the other side is unreadable (deleted/renamed): the link is dropped without crashing", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [ ] 任务甲\n"); // the source file p.md is not there
    const store = new LinkStore();
    store.upsert(makeLink({ id: "c1" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [ ] 任务甲\n", DAILY, [14]);
    const line = view.state.doc.line(3);
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: "- [x] 任务甲 ✅ 2026-09-23" },
    });
    await sync(view, DAILY, transactions, io, store);
    expect(store.all()).toHaveLength(0);
  });
});

describe("link map persistence", () => {
  it("the mapping created by a send is written to disk; a repeated send of an already synced todo writes no metadata again", async () => {
    const { io } = memIO();
    const store = await ensureLinks(VAULT);
    const { view } = makeDocView("- [ ] 甲\n", "/vault/p.md", [0]);
    await sendTodoToDaily(view, deps(io), store);
    expect(hasPendingLinksPersist()).toBe(true);
    flushLinksPersist();
    expect(writtenBytes().map(([p]) => p)).toEqual(["/vault/.bnote/daily-links.json"]);
    expect(LinkStore.fromJSON(writtenBytes()[0]?.[1] ?? "").all()).toMatchObject([
      { kind: "copied", text: "甲", srcPath: "/vault/p.md" },
    ]);

    writtenBytes().length = 0;
    await sendTodoToDaily(view, deps(io), store); // already in today's daily note, nothing happens
    expect(hasPendingLinksPersist()).toBe(false);
    expect(writtenBytes()).toHaveLength(0);
  });
});

describe("recorded links: unchecking on the daily side flips the source back", () => {
  it("unchecking a recorded entry inside the daily note flips the source todo back and drops the link", async () => {
    const { files, io } = memIO();
    files.set("/vault/p.md", "- [x] 任务甲\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r1", kind: "recorded" }));
    const { view, transactions } = makeDocView("# 2026-09-23\n\n- [x] 任务甲\n", DAILY, [0]);
    const line = view.state.doc.line(3);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, DAILY, transactions, io, store);
    // The source side is written back unfinished
    expect(files.get("/vault/p.md")).toBe("- [ ] 任务甲\n");
    // The journal entry itself is removed from the daily note, the link is gone
    expect(view.state.doc.toString()).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("unchecking a recorded todo on the source side deletes the daily entry (the link holds whichever side fired)", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n\n- [x] 任务甲 ✅ 2026-09-23\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r1", kind: "recorded" }));
    const { view, transactions } = makeDocView("- [x] 任务甲 ✅ 2026-09-23\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });

  it("a recorded link whose daily entry is already gone: unchecking writes nothing and only unlinks", async () => {
    const { files, io } = memIO();
    files.set(DAILY, "# 2026-09-23\n");
    const store = new LinkStore();
    store.upsert(makeLink({ id: "r1", kind: "recorded" }));
    const { view, transactions } = makeDocView("- [x] 任务甲 ✅ 2026-09-23\n", "/vault/p.md", [0]);
    const line = view.state.doc.line(1);
    view.dispatch({ changes: { from: line.from, to: line.to, insert: "- [ ] 任务甲" } });
    await sync(view, "/vault/p.md", transactions, io, store);
    expect(files.get(DAILY)).toBe("# 2026-09-23\n");
    expect(store.all()).toHaveLength(0);
  });
});
