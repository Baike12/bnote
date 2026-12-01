import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LAYER_FAMILIES, type LayerFamily } from "./layerMap";

/**
 * The structural alarm behind "no path without a test layer".
 *
 * Root cause (2026-12-01): `vitest.config.ts` excluded every `.tsx` and every
 * component `use*.ts` from coverage with the comment "covered by E2E flows",
 * while `e2e/specs/` held two specs. The claim was never checked against the
 * evidence, so 129 modules — the whole view and hook layer — had no automated
 * layer and nothing failed. This gate builds the real import graph from the
 * tests and requires every module it cannot reach to name its layer in
 * `src/test/layerMap.ts`, with the named artifact (spec file, deployed-check
 * row, or a type/worker declaration) verified to exist.
 *
 * A logic module may not hide behind a view family: `.ts` modules that are not
 * `use*.ts` hooks may only be registered as `types` or `worker`.
 */

const SRC = "src";
const TEST_FILE = /\.(test|integration\.test)\.tsx?$/;
const HOOK_FILE = /\/use[A-Z][^/]*\.ts$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else out.push(file);
  }
  return out;
}

const all = walk(SRC);
const testFiles = all.filter((f) => TEST_FILE.test(f));
const modules = all.filter(
  (f) =>
    /\.tsx?$/.test(f) &&
    !TEST_FILE.test(f) &&
    !/\.d\.ts$/.test(f) &&
    !f.startsWith("src/dev/") &&
    !f.startsWith("src/test/"),
);

function resolveSpecifier(from: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? path.posix.join(SRC, spec.slice(2))
    : spec.startsWith(".")
      ? path.posix.join(path.posix.dirname(from), spec)
      : null;
  if (!base) return null;
  for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const candidate = path.posix.normalize(base + ext);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every import form: named/star imports, side-effect imports and `import()`. */
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const found = new Set<string>();
  const pattern = /(?:from\s+|import\s*\(\s*|(?:^|\n)\s*import\s+)["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    const resolved = resolveSpecifier(file, match[1]);
    if (resolved !== null) found.add(resolved);
  }
  return [...found];
}

/** Modules executed by at least one test, directly or through other modules. */
function reachableFromTests(): Set<string> {
  const seen = new Set<string>();
  const stack = [...testFiles];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    for (const dep of importsOf(file)) if (!seen.has(dep)) stack.push(dep);
  }
  return seen;
}

const reachable = reachableFromTests();
const unreachable = modules.filter((f) => !reachable.has(f)).sort();

function familyFor(file: string): LayerFamily | null {
  let match: LayerFamily | null = null;
  for (const family of LAYER_FAMILIES) {
    if (!file.startsWith(family.prefix)) continue;
    if (match === null || family.prefix.length > match.prefix.length) match = family;
  }
  return match;
}

function deployedRows(): string[] {
  return readFileSync("docs/DEPLOYED-CHECKS.md", "utf8")
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|\s*-/.test(line))
    .map((line) => (line.split("|")[1] ?? "").trim())
    .filter((cell) => cell.length > 0 && cell !== "Behavior");
}

describe("no module sits outside every test layer", () => {
  it("each unreachable module names its layer in the registry", () => {
    const unregistered = unreachable.filter((file) => familyFor(file) === null);
    expect(
      unregistered,
      "add the module to src/test/layerMap.ts under the family that owns it",
    ).toEqual([]);
  });

  it("a logic module is not excused by a view family", () => {
    const hidden = unreachable.filter((file) => {
      if (file.endsWith(".tsx") || HOOK_FILE.test(file)) return false;
      const family = familyFor(file);
      return family !== null && family.layer !== "types" && family.layer !== "worker";
    });
    expect(hidden, "logic modules must be reachable from a test").toEqual([]);
  });

  it("every family's evidence exists", () => {
    const rows = deployedRows();
    const broken: string[] = [];
    for (const family of LAYER_FAMILIES) {
      if (family.layer === "e2e" && !existsSync(family.target)) {
        broken.push(`${family.prefix}: spec ${family.target} does not exist`);
      }
      if (family.layer === "deployed" && !rows.includes(family.target)) {
        broken.push(`${family.prefix}: no DEPLOYED-CHECKS row "${family.target}"`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("the registry has no stale family", () => {
    const stale = LAYER_FAMILIES.filter(
      (family) => !unreachable.some((file) => file.startsWith(family.prefix)),
    ).map((family) => family.prefix);
    expect(stale, "delete the entry or fix its prefix").toEqual([]);
  });
});
