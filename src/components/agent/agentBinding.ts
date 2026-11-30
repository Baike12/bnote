/**
 * What one assistant panel is bound to: a code project, a study material
 * (or creative mode) or an invest instrument.
 *
 * The binding is the panel's identity and its scope data. `AgentWorkspace`
 * keeps one panel per binding, and the panel never reads the "current scope"
 * from the app store again: a panel kept alive in the background because its
 * turn is still streaming must keep talking to the project it was opened for,
 * even after the store has moved to another project or another mode.
 */
import type { StudyContent } from "@/lib/tauri";
import type { AppMode, CodeProjectRef } from "@/state/appStore";
import { studyContentKey } from "@/components/agent/model";
import { isWereadUrl } from "@/study/weread";

export type AgentScopeKind = "study" | "code" | "invest";

export interface AgentBinding {
  /** Stable identity of the scope: equal keys mean "the same panel". */
  key: string;
  kind: AgentScopeKind;
  /** The coding project (null while no project is open). */
  codeProject: CodeProjectRef | null;
  /** The study content the sessions belong to (null for creative and before a material is picked). */
  materialContent: StudyContent | null;
  /** Creative mode inside study. */
  creative: boolean;
  /** The invest scope (`stock:<code>` / `sector:<code>`) and its display title. */
  investScope: string | null;
  investTitle: string;
}

/**
 * The study content the sessions belong to: for WeRead the store's content
 * stops at the bookshelf entry, only the in-page router knows the book that
 * is really being read — the sessions belong to the book, so the sessions of
 * all books never mix on the bookshelf.
 */
export function normalizeStudyContent(
  content: StudyContent | null,
  wereadBook: { url: string; title: string } | null,
): StudyContent | null {
  if (!content) return null;
  if (content.kind !== "url" || !isWereadUrl(content.url)) return content;
  return wereadBook ? { kind: "url", url: wereadBook.url, title: wereadBook.title } : content;
}

/** The binding of the scope the window is showing, or null for a shape without an assistant column. */
export function agentBindingFor(input: {
  mode: AppMode;
  codeProject: CodeProjectRef | null;
  creativeMode: boolean;
  materialContent: StudyContent | null;
  investScope: string | null;
  investTitle: string;
}): AgentBinding | null {
  const empty = {
    codeProject: null,
    materialContent: null,
    creative: false,
    investScope: null,
    investTitle: "",
  } as const;
  switch (input.mode) {
    case "code":
      return {
        ...empty,
        key: `code|${input.codeProject?.path ?? "none"}`,
        kind: "code",
        codeProject: input.codeProject,
      };
    case "invest":
      return {
        ...empty,
        key: `invest|${input.investScope ?? "none"}`,
        kind: "invest",
        investScope: input.investScope,
        investTitle: input.investTitle,
      };
    case "study":
      return input.creativeMode
        ? { ...empty, key: "creative", kind: "study", creative: true }
        : {
            ...empty,
            key: `study|${studyContentKey(input.materialContent)}`,
            kind: "study",
            materialContent: input.materialContent,
          };
    default:
      return null;
  }
}
