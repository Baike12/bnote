import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The run panel's backend subscriptions are best-effort: in the browser
 * harness (no Tauri event source) a rejected `listen` must leave the run
 * itself working and be retried on the next entry point, instead of being
 * marked installed forever. A run started after the failed subscription still
 * reaches the backend.
 */

const app = vi.hoisted(() => ({
  currentFile: "C:/vault/note.md" as string | null,
  toast: vi.fn(),
}));
const editor = vi.hoisted(() => ({ view: null as unknown }));
const apiMock = vi.hoisted(() => ({
  pythonRun: vi.fn(),
  pythonRunCancel: vi.fn(),
  pythonUvCreate: vi.fn(),
}));
const listenMock = vi.hoisted(() => vi.fn(async () => Promise.reject(new Error("no tauri"))));

vi.mock("@/state/appStore", () => ({
  useAppStore: {
    getState: () => ({ currentFile: app.currentFile, showToast: app.toast }),
  },
}));
vi.mock("@/editor/api", () => ({ editorApi: editor }));
vi.mock("@/lib/tauri", () => ({ api: apiMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { runCurrentNote } from "./run";

const DOC = "# demo\n\n```python\nprint(1)\n```\n";

beforeEach(() => {
  app.currentFile = "C:/vault/note.md";
  app.toast.mockReset();
  listenMock.mockClear();
  apiMock.pythonRun.mockReset();
  apiMock.pythonRun.mockResolvedValue({
    runId: 1,
    command: "python3 note.py",
    envKind: "system",
    program: "python3",
    cwd: "/v",
  });
  editor.view = { state: { doc: { toString: () => DOC } } };
});

describe("a rejected event subscription", () => {
  it("does not stop the run and is retried on the next run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runCurrentNote();
      expect(apiMock.pythonRun).toHaveBeenCalledTimes(1);
      expect(app.toast).not.toHaveBeenCalled();
      // The first channel rejected: the guard is reset, so the next entry
      // point subscribes again instead of believing it already did.
      expect(listenMock).toHaveBeenCalledTimes(1);

      await runCurrentNote();
      expect(apiMock.pythonRun).toHaveBeenCalledTimes(2);
      expect(listenMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
