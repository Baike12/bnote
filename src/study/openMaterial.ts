import { useAppStore } from "@/state/appStore";
import { urlTitle, type StudyMaterial } from "./history";
import { isWereadUrl } from "./weread";

/**
 * Open one material in study mode's middle column and record the open in its
 * history. The one implementation of "switch to this material": the content
 * pane's dropdown, the typed URL flow and the switcher all have to leave the
 * same state behind — the content, the MRU record of its own kind, and the
 * mode that shows it.
 */
export function openStudyMaterial(material: StudyMaterial): void {
  const store = useAppStore.getState();
  switch (material.kind) {
    case "pdf":
      store.setStudyContent({ kind: "pdf", path: material.path, title: material.title });
      store.recordStudyPdf({
        path: material.path,
        relPath: material.relPath,
        title: material.title,
      });
      break;
    case "weread":
      store.setStudyContent({ kind: "url", url: material.url, title: material.title });
      store.recordWereadBook({ url: material.url, title: material.title });
      break;
    case "url":
      store.setStudyContent({ kind: "url", url: material.url, title: urlTitle(material) });
      // A weread URL belongs to the "weread" list (an old configuration may
      // still carry one here); the page's own route event records the book.
      if (!isWereadUrl(material.url)) {
        store.recordStudyUrl({ url: material.url, title: material.title });
      }
      break;
  }
  // A material is study mode's content: opening one from the switcher (or a
  // list refreshed after a mode switch) must land where it can be read.
  if (store.mode !== "study") store.setMode("study");
}
