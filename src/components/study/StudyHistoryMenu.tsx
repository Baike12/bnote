import { useEffect, useRef, useState } from "react";
import { materialKey, urlTitle, type StudyMaterial, type StudyUrlEntry } from "@/study/history";
import { bindingLabel } from "@/study/previewScript";
import { RenameInput } from "@/components/RenameInput";

interface StudyHistoryMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The title is the dropdown trigger: clicking the file name expands the materials list. */
  title: string;
  /** The three kinds in one list, newest first (see recentMaterials). */
  materials: StudyMaterial[];
  /** The identity of the material in the middle column, marked "当前". */
  currentKey: string | null;
  onOpen: (material: StudyMaterial) => void;
  onRenameUrl: (entry: StudyUrlEntry, name: string) => void;
  /** Deletes the page and everything saved with it (annotations, sessions). */
  onDeleteUrl: (entry: StudyUrlEntry) => void;
  onOpenShelf: () => void;
  onImportPdf: () => void;
}

/** The subtitle of a book shows only the time: the tail of a reader URL is a hash and carries no information for a human. */
function formatWhen(at: number): string {
  if (!at) return "";
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

const KIND_LABEL: Record<StudyMaterial["kind"], string> = {
  pdf: "PDF",
  url: "网页",
  weread: "微信读书",
};

/** The second line: where the material lives, or when a book was last read. */
function materialDetail(material: StudyMaterial): string {
  if (material.kind === "pdf") return material.relPath;
  if (material.kind === "url") return material.url;
  return formatWhen(material.at);
}

/**
 * Middle column header: the file name itself is the "materials" dropdown.
 *
 * One list ordered by the last open, whatever the kind — the user returns to
 * "the thing I read before", which may be a PDF, a page or a book. The kind is
 * a tag on the row, not a tab: a tab would have to be guessed first and would
 * hide the very row the user came back for. The current material is pinned at
 * the top and tagged, the same shape as the code project switcher.
 *
 * The list is reachable from the keyboard: the reading region's switch
 * shortcut opens it and puts the focus on the first row, ↑/↓ walk the rows,
 * Enter opens one, Escape closes and hands the focus back to the title button.
 */
export function StudyHistoryMenu({
  open,
  onOpenChange,
  title,
  materials,
  currentKey,
  onOpen,
  onRenameUrl,
  onDeleteUrl,
  onOpenShelf,
  onImportPdf,
}: StudyHistoryMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  /** The web page whose title is being edited (its URL); null when nothing is. */
  const [renaming, setRenaming] = useState<string | null>(null);

  const current = currentKey
    ? (materials.find((m) => materialKey(m) === currentKey) ?? null)
    : null;
  // The current material leads the list even if its record is older than the
  // newest one (a hand-edited config): the row the user is on is the anchor.
  const rows = current ? [current, ...materials.filter((m) => m !== current)] : materials;

  // Opening the list puts the keyboard on it: a row is a menu item, not a
  // mouse target. With nothing to switch to, the import action takes the
  // focus instead, so Escape still reaches the list's own handler.
  useEffect(() => {
    if (!open) return;
    popRef.current
      ?.querySelector<HTMLElement>("[data-material-row], .study-history-action")
      ?.focus();
  }, [open]);

  // Closing by pointer and by Escape. `pointerdown` (not `click`) so the list
  // is gone before the click lands on whatever is underneath. Escape is
  // handled here as well as on the list itself: the list's handler also hands
  // the focus back, and this one covers the case where the focus left the
  // list (the chord opened it while the caret sat elsewhere).
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && !root.contains(event.target as Node)) onOpenChange(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onOpenChange]);

  const moveFocus = (direction: 1 | -1) => {
    const items = Array.from(
      popRef.current?.querySelectorAll<HTMLElement>("[data-material-row]") ?? [],
    );
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      at < 0
        ? direction > 0
          ? 0
          : items.length - 1
        : (at + direction + items.length) % items.length;
    items[next].focus();
    // jsdom has no layout: the optional call keeps the keyboard test from
    // depending on a scrolling implementation it does not need.
    items[next].scrollIntoView?.({ block: "nearest" });
  };

  const closeAndRefocus = () => {
    onOpenChange(false);
    triggerRef.current?.focus();
  };

  const choose = (material: StudyMaterial) => {
    // Choosing the material already open would reload its page for nothing.
    if (currentKey !== null && materialKey(material) === currentKey) {
      closeAndRefocus();
      return;
    }
    onOpen(material);
    triggerRef.current?.focus();
  };

  const row = (material: StudyMaterial) => {
    const isCurrent = currentKey !== null && materialKey(material) === currentKey;
    const tag = isCurrent ? "当前" : KIND_LABEL[material.kind];
    if (material.kind === "url") {
      const entry = material;
      return (
        <div key={materialKey(material)} className="study-history-row">
          {renaming === entry.url ? (
            <div className="study-history-item is-editing">
              <RenameInput
                initial={urlTitle(entry)}
                onCommit={(name) => {
                  setRenaming(null);
                  // An empty value means cancel (Escape / nothing typed).
                  if (name) onRenameUrl(entry, name);
                }}
              />
              <span className="study-history-sub" title={entry.url}>
                {entry.url}
              </span>
            </div>
          ) : (
            <>
              <button
                type="button"
                data-material-row=""
                className="study-history-item"
                onClick={() => choose(entry)}
                title={entry.url}
              >
                <span className="study-history-heading">
                  <span className="study-history-title" title={urlTitle(entry)}>
                    {urlTitle(entry)}
                  </span>
                  <span className={`study-history-tag${isCurrent ? " is-current" : ""}`}>
                    {tag}
                  </span>
                </span>
                <span className="study-history-sub">{entry.url}</span>
              </button>
              <button
                className="study-history-rename"
                title="重命名这个网页"
                aria-label={`重命名 ${urlTitle(entry)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setRenaming(entry.url);
                }}
              >
                ✎
              </button>
              <button
                className="study-history-delete"
                title="删除这个网页,以及它的批注和助手会话(移到废纸篓)"
                aria-label={`删除 ${urlTitle(entry)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteUrl(entry);
                }}
              >
                ✕
              </button>
            </>
          )}
        </div>
      );
    }
    return (
      <button
        type="button"
        key={materialKey(material)}
        data-material-row=""
        className="study-history-item"
        onClick={() => choose(material)}
        title={material.kind === "pdf" ? material.path : material.url}
      >
        <span className="study-history-heading">
          <span className="study-history-title" title={material.title}>
            {material.title}
          </span>
          <span className={`study-history-tag${isCurrent ? " is-current" : ""}`}>{tag}</span>
        </span>
        <span className="study-history-sub">{materialDetail(material)}</span>
      </button>
    );
  };

  return (
    <div className="study-history" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`content-title-btn${open ? " open" : ""}`}
        title={`学习资料:最近打开的材料(${bindingLabel("study.switch-material")})`}
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
      >
        <span className="content-title" title={title}>
          {title}
        </span>
        <span className="content-history-caret">▾</span>
      </button>
      {open && (
        <div
          ref={popRef}
          className="study-history-pop"
          role="dialog"
          aria-label="学习资料"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              moveFocus(e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeAndRefocus();
            }
          }}
        >
          <div className="study-history-list">
            {rows.length === 0 && <p className="study-history-empty">还没有打开过学习资料</p>}
            {rows.map(row)}
            <button className="study-history-action" onClick={onImportPdf}>
              ＋ 导入 PDF 到 vault/pdfs
            </button>
            <button className="study-history-action" onClick={onOpenShelf}>
              打开微信读书(书架 / 商城)
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
