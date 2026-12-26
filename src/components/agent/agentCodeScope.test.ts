import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { panelSource } from "@/test/panelSource";
import { sidebarSource } from "@/test/sidebarSource";

/**
 * Gate for the coding session scope of the agent panel.
 *
 * The compiler cannot see these constraints, and each of them was a silent
 * bug the moment it was missing:
 * - the panel decides "coding" from code mode, not from a study content;
 * - a coding session starts with the repository as its workdir (relative
 *   paths and bash anchor there) and with the record id as the task list id
 *   (so the persisted tasks continue after a restore);
 * - the session list, the transcript path and the title write go to the agent
 *   home (`~/.bnote`), never into the vault.
 */
const raw = panelSource;
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
// The mode mapping lives in its own hook (the panel reads the ref it returns).
const modeHook = readFileSync("src/components/agent/useAgentMode.ts", "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

describe("which definition a session runs with", () => {
  it("code mode wins over creative mode, invest mode stays its own kind", () => {
    // Whitespace-flexible: prettier wraps the ternary chain. Escape the
    // regex specials first, or the ternary `?` becomes a lazy quantifier.
    const flex = (s: string) =>
      new RegExp(
        s
          .trim()
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\s+/g, "\\s*"),
      );
    expect(modeHook).toMatch(
      flex(
        `ref.current = mode === "code" ? "coding" : mode === "invest" ? "invest" : creativeMode ? "creative" : "study"`,
      ),
    );
  });

  it("there is no study-content code variant left", () => {
    expect(code).not.toMatch(/kind === "code"/);
  });

  it("an invest session never starts without a scope (read_skill binds to it)", () => {
    // Regression (blind test F-P1-8): the panel started an invest session
    // before the layout had picked a scope, freezing invest_scope at None —
    // every read_skill then failed. The guard must short-circuit first.
    expect(code).toMatch(/if \(mode === "invest" && !investScope\) return;/);
    // The scope comes from the panel's binding, not the live store: a panel
    // kept alive in the background must keep its own instrument.
    expect(code).toMatch(/mode === "invest" \? \(investScope \?\? undefined\) : undefined/);
  });
});

describe("a coding session starts against the repository", () => {
  it("passes the workdir only for coding, and the task list id on restore", () => {
    const fn = code.slice(code.indexOf("const startSession = useCallback"));
    const body = fn.slice(0, fn.indexOf("const launchRestored"));
    expect(body).toMatch(/mode === "coding" \? codeScopeRef\.current\?\.workdir : undefined/);
    expect(body).toMatch(/opts\?\.taskListId/);
  });

  it("restore hands the record id over so the task list continues", () => {
    const fn = code.slice(code.indexOf("const launchRestored = useCallback"));
    const body = fn.slice(0, fn.indexOf("const restoreFamily"));
    expect(body).toMatch(/taskListId: conv\.sessionFileId \?\? undefined/);
  });
});

describe("a coding record lives in the agent home", () => {
  it("the scope is resolved through the home workspace command", () => {
    expect(code).toMatch(/homeApi\s*\.\s*workspace\(codeProject\.path\)/);
    expect(code).toMatch(/homeApi\s*\.\s*sessionsList\(codeProject\.path\)/);
    expect(code).toMatch(/codeSessionPath\(code\?\.homeDir \?\? null, id\)/);
  });

  it("start and restore resolve the record through one path function", () => {
    // 2026-12-26: the start path took the home branch from the coding home
    // directory, which is null in invest/creative, so those records landed on
    // a null path and were never written while the list read ~/.bnote/invest.
    expect(code).toMatch(/export function sessionRecordPath\(/);
    expect(code).toMatch(/sessionRecordPath\(\s*agentModeRef\.current,\s*codeScopeRef\.current,/);
    expect(code).toMatch(/sessionRecordPath\(agentModeRef\.current, code, relDir,/);
  });

  it("the session list and the title write use the home API when coding", () => {
    expect(code).toMatch(/homeApi\.sessionsList\(code\.workdir\)/);
    expect(code).toMatch(/homeApi\.setSessionTitle\(codeWorkdir, id, label\)/);
  });

  it("the identity is the project root", () => {
    expect(code).toMatch(/codeSessionIdentity\(codeProject\?\.path \?\? null\)/);
  });
});

describe("a record write reaches the project sidebar", () => {
  /**
   * The sidebar keeps its own disk snapshot; nothing else tells it that the
   * first message created the record, so a missing announcement left the new
   * session out of the list until a project switch or a manual refresh.
   */
  it("the panel announces the record directory on every re-read", () => {
    expect(code).toMatch(/notifySessionsChanged\(code\.workdir\)/);
  });

  it("the sidebar re-reads exactly the announced group", () => {
    const sidebar = sidebarSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    expect(sidebar).toMatch(/onSessionsChanged\(\(workdir\) => void refreshGroup\(workdir\)\)/);
  });
});
