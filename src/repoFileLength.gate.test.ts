import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The 800-line cap from AGENTS.md ("A hand-written source file stays under
 * 800 lines"), executable.
 *
 * A rule without a gate drifts: a file that grows by one concern at a time is
 * never obviously over the line, and the next agent has no signal. This gate
 * walks the hand-written trees and fails on any source file above the cap
 * unless it is on the exemption list — the single source of that list is the
 * Code Quality section of AGENTS.md.
 *
 * Exemptions, each for a structural reason (not "it is long"):
 * - test tables: one row per case, the table IS the test
 * - command/registry tables: one entry per command, the table IS the registry
 * - `lib/tauri.ts`: the typed IPC boundary, one entry per backend command
 * - `study/webAnnotationRuntime.ts`: one function serialized with toString and
 *   injected into a native webview; a function cannot be split across modules
 * - `devbridge.rs`: one match arm per command, the table IS the bridge
 */

const CAP = 800;

const EXEMPT = new Set([
  "src/editor/perf.gate.test.ts",
  "src/commands/keys.test.ts",
  "src/code/store.test.ts",
  "src/commands/builtin.ts",
  "src/commands/keys.ts",
  "src/lib/tauri.ts",
  "src/study/webAnnotationRuntime.ts",
  "src-tauri/src/devbridge.rs",
]);

const ROOTS = ["src", "src-tauri/src", "scripts", "e2e"];
const EXTENSIONS = new Set([".ts", ".tsx", ".rs", ".mjs", ".js"]);

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === "node_modules" || name === "target" || name === "coverage") continue;
      walk(full, out);
    } else if (EXTENSIONS.has(path.extname(name))) {
      out.push(full.split(path.sep).join("/"));
    }
  }
}

describe("source file length", () => {
  it(`no hand-written source file exceeds ${CAP} lines without an exemption`, () => {
    const files: string[] = [];
    for (const root of ROOTS) {
      if (statSync(root).isDirectory()) walk(root, files);
    }
    const tooLong = files
      .filter((file) => !EXEMPT.has(file))
      .map((file) => ({ file, lines: readFileSync(file, "utf8").split("\n").length }))
      .filter(({ lines }) => lines > CAP)
      .map(({ file, lines }) => `${file}: ${lines}`);
    expect(tooLong).toEqual([]);
  });

  it("every exemption still exists and still needs it", () => {
    // An exemption that outlives its file is dead policy; one whose file is
    // already under the cap can be deleted from the list.
    const stale = [...EXEMPT].filter((file) => {
      const lines = readFileSync(file, "utf8").split("\n").length;
      return lines <= CAP;
    });
    expect(stale).toEqual([]);
  });
});
