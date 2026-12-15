import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "./Modal";
import { buildSwitcherResults } from "@/lib/switcher";
import { useSwitcherChord } from "./useSwitcherChord";
import { inputGuards } from "@/lib/inputGuards";
import { useHoverSelect } from "@/lib/hoverSelect";
import { useAppStore } from "@/state/appStore";
import { openNote } from "@/app/actions";
import { joinPath } from "@/lib/path";
import { imeApply, imeSyncToEditor } from "@/editor/imeSwitch";

export function QuickSwitcher() {
  const open = useAppStore((s) => s.modal === "switcher");
  const setModal = useAppStore((s) => s.setModal);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const flatFiles = useAppStore((s) => s.flatFiles);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const currentFile = useAppStore((s) => s.currentFile);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const hover = useHoverSelect(setIndex);

  // Mirrors for the keyup/keydown listeners registered once per open.
  const resultsRef = useRef<{ item: string; positions: number[] }[]>([]);
  const indexRef = useRef(index);

  // IME follow: file search is ASCII typing — switch to the English source
  // while the switcher is open, hand it back on close. Routed through the
  // shared IME scope so leaving bnote mid-search restores the user's source.
  useEffect(() => {
    if (!open) return;
    const { settings } = useAppStore.getState();
    if (!settings.ime.enabled) return;
    imeApply(settings.ime.normalSource);
    return () => imeSyncToEditor();
  }, [open]);

  const results = useMemo(
    () => buildSwitcherResults(flatFiles, recentFiles, vaultPath, query, currentFile),
    [flatFiles, recentFiles, vaultPath, query, currentFile],
  );
  resultsRef.current = results;
  indexRef.current = index;

  const close = () => {
    setModal(null);
    setQuery("");
    setIndex(0);
  };

  const choose = (i: number) => {
    const rel = resultsRef.current[i]?.item;
    if (!rel || !vaultPath) return;
    close();
    void openNote(joinPath(vaultPath, rel));
  };

  // Hold-the-modifier cycling: the opening chord (e.g. ⌘O) repeats move the
  // selection, and Shift+chord moves it back (alt-tab semantics); releasing
  // the modifier then jumps to the selection.
  useSwitcherChord(
    open,
    results.length,
    (dir) => setIndex((i) => (i + dir + results.length) % results.length),
    () => choose(indexRef.current),
  );

  return (
    <Modal open={open} onClose={close} width={620}>
      <div className="switcher">
        <input
          ref={inputRef}
          autoFocus
          className="switcher-input"
          placeholder="搜索文件或文件夹…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(results.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(index);
            }
          }}
          {...inputGuards}
        />
        <div className="switcher-results">
          {results.map(({ item: rel }, i) => (
            <div
              key={rel}
              className={`switcher-row${i === index ? " active" : ""}`}
              onPointerMove={() => hover(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(i);
              }}
            >
              <span className="switcher-name">
                {rel
                  .split("/")
                  .pop()
                  ?.replace(/\.(md|markdown|txt)$/i, "")}
              </span>
              <span className="switcher-path">
                {rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""}
              </span>
            </div>
          ))}
          {results.length === 0 && <div className="switcher-empty">无匹配文件</div>}
        </div>
      </div>
    </Modal>
  );
}
