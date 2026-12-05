import type { StudyMaterial } from "@/study/history";

/** How each kind is named in the materials list and the switcher. */
export const MATERIAL_KIND_LABEL: Record<StudyMaterial["kind"], string> = {
  pdf: "PDF",
  url: "网页",
  weread: "微信读书",
};

/** The last-open time of a book: the tail of a reader URL is a hash and says nothing to a human. */
export function formatMaterialWhen(at: number): string {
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

/** The second line of a row: where the material lives, or when a book was last read. */
export function materialDetail(material: StudyMaterial): string {
  if (material.kind === "pdf") return material.relPath;
  if (material.kind === "url") return material.url;
  return formatMaterialWhen(material.at);
}
