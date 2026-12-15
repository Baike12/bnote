import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { useSwitcherChord } from "@/components/useSwitcherChord";
import { inputGuards } from "@/lib/inputGuards";
import { useHoverSelect } from "@/lib/hoverSelect";
import { useAppStore } from "@/state/appStore";
import { filterMaterials, materialKey, recentMaterials } from "@/study/history";
import { openStudyMaterial } from "@/study/openMaterial";
import { currentMaterialKey } from "@/study/studyContent";
import { MATERIAL_KIND_LABEL, materialDetail } from "./materialLabels";

/**
 * The reading region's switcher: the recently opened materials in one MRU
 * list, whatever the kind, opened by ⌘S like the other "switch what I am
 * working on" chords.
 *
 * Behaviour is the quick switcher's, not a new one: the opening chord repeats
 * walk the list (⇧+chord walks back) and releasing the modifier opens the
 * highlighted row. Typing narrows the list; the current material leads it and
 * carries the "当前" tag. The title dropdown stays the management surface
 * (rename / delete / import), so this overlay only switches.
 */
export function StudyMaterialsSwitcher() {
  const open = useAppStore((s) => s.modal === "study-materials");
  const setModal = useAppStore((s) => s.setModal);
  const history = useAppStore((s) => s.studyHistory);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const stateDir = useAppStore((s) => s.vaultStatePath);
  const content = useAppStore((s) => s.studyContent);
  const wereadBook = useAppStore((s) => s.studyWereadBook);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const hover = useHoverSelect(setIndex);

  const materials = useMemo(
    () => recentMaterials(history, vaultPath, stateDir),
    [history, vaultPath, stateDir],
  );
  const currentKey = currentMaterialKey(content, wereadBook);
  const rows = useMemo(() => {
    const visible = filterMaterials(materials, query);
    // The open material is the anchor: it leads the list even when the record
    // is older than the newest one, exactly as the title dropdown shows it.
    const current = visible.find((material) => materialKey(material) === currentKey);
    return current ? [current, ...visible.filter((material) => material !== current)] : visible;
  }, [materials, query, currentKey]);
  // The listeners of useSwitcherChord are registered once per open and read
  // the current rows through these mirrors.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const indexRef = useRef(index);
  indexRef.current = index;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setIndex(0);
  }, [open]);

  const close = () => {
    setModal(null);
    setQuery("");
    setIndex(0);
  };

  const choose = (at: number) => {
    const material = rowsRef.current[at];
    if (!material) return;
    close();
    // Picking the material already open would reload it for nothing.
    if (currentKey !== null && materialKey(material) === currentKey) return;
    openStudyMaterial(material);
  };

  useSwitcherChord(
    open,
    rows.length,
    (dir) => setIndex((i) => (i + dir + rows.length) % rows.length),
    () => choose(indexRef.current),
  );

  const emptyText = materials.length === 0 ? "还没有打开过学习资料" : "没有匹配的学习资料";

  return (
    <Modal open={open} onClose={close} width={620}>
      <div className="switcher">
        <input
          autoFocus
          className="switcher-input"
          placeholder="搜索学习资料…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(rows.length - 1, i + 1));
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
          {rows.map((material, i) => {
            const isCurrent = currentKey !== null && materialKey(material) === currentKey;
            return (
              <div
                key={materialKey(material)}
                className={`switcher-row${i === index ? " active" : ""}`}
                onPointerMove={() => hover(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(i);
                }}
              >
                <span className="switcher-project">
                  {isCurrent ? "当前" : MATERIAL_KIND_LABEL[material.kind]}
                </span>
                <span className="switcher-name">{material.title}</span>
                <span className="switcher-path">{materialDetail(material)}</span>
              </div>
            );
          })}
          {rows.length === 0 && <div className="switcher-empty">{emptyText}</div>}
        </div>
      </div>
    </Modal>
  );
}
