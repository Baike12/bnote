#!/usr/bin/env node
/**
 * Move a code project's old `.bnote/` configuration into `.agents/`.
 *
 * Usage:
 *   node scripts/migrate-project-bnote.mjs ~/CodeRepo            # dry run
 *   node scripts/migrate-project-bnote.mjs ~/CodeRepo --apply    # move
 *
 * The app reads project configuration from `.agents/` now (the shared
 * agent-tooling directory), and never creates `.bnote/`. This script is the
 * one-time move: the known project files go to `.agents/`, a destination that
 * already exists is parked under `.agents/.from-bnote-conflicts/`, and the
 * empty `.bnote/` is removed. A `.bnote/` that holds anything else is left
 * untouched and reported — it is not a project-level configuration (it may be
 * an old vault home, which the app migrates into `~/.bnote` on open).
 *
 * Same-filesystem renames only; nothing is copied and nothing is followed
 * through a symlink. Every move is recorded, so a failure restores the project.
 */
import {
  readdirSync,
  renameSync,
  mkdirSync,
  rmdirSync,
  existsSync,
  unlinkSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** The files bnote reads at project level; anything else blocks the move. */
const KNOWN = new Set([
  "settings.json",
  "settings.local.json",
  "AGENTS.md",
  "rules",
  "output-styles",
  "lsp.json",
]);
const NOISE = new Set([".DS_Store"]);
const PRUNE = new Set([
  "node_modules",
  ".git",
  ".agents",
  "target",
  "dist",
  "build",
  ".venv",
  "__pycache__",
  "Library",
  ".Trash",
]);
const CONFLICTS = ".from-bnote-conflicts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const roots = args.filter((arg) => !arg.startsWith("--"));
const home = resolve(process.env.BNOTE_HOME || join(homedir(), ".bnote"));

if (roots.length === 0) {
  console.error("usage: migrate-project-bnote.mjs <root>... [--apply]");
  process.exit(2);
}

/** Every `.bnote` below `root`, not descending into one. */
function findBnoteDirs(root) {
  const found = [];
  const stack = [resolve(root)];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // symlinks are never followed
      const path = join(dir, entry.name);
      if (entry.name === ".bnote") {
        if (path !== home) found.push(path);
        continue;
      }
      if (PRUNE.has(entry.name)) continue;
      stack.push(path);
    }
  }
  return found;
}

function conflictPath(conflictsDir) {
  const taken = (name) => existsSync(join(conflictsDir, name));
  let ready = false;
  return (name) => {
    if (apply && !ready) {
      mkdirSync(conflictsDir, { recursive: true });
      ready = true;
    }
    if (!taken(name)) return join(conflictsDir, name);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let index = 1;
    while (taken(`${stem}.${index}${ext}`)) index += 1;
    return join(conflictsDir, `${stem}.${index}${ext}`);
  };
}

/** `from` wins; an existing `to` is parked, directories merge recursively. */
function mergeEntry(from, to, parked, moves) {
  if (statSync(from).isDirectory() && existsSync(to) && statSync(to).isDirectory()) {
    for (const name of readdirSync(from).sort()) {
      mergeEntry(join(from, name), join(to, name), parked, moves);
    }
    return;
  }
  if (existsSync(to)) {
    const parkedPath = parked(basename(to));
    if (apply) renameSync(to, parkedPath);
    moves.push([parkedPath, to]);
  }
  if (apply) renameSync(from, to);
  moves.push([to, from]);
}

function rollback(moves) {
  for (const [to, from] of moves.reverse()) {
    try {
      renameSync(to, from);
    } catch {
      // The best effort is all a rollback can be; the error is already printed.
    }
  }
}

function migrate(bnoteDir) {
  const project = resolve(bnoteDir, "..");
  const agents = join(project, ".agents");
  const names = readdirSync(bnoteDir).sort();
  const unknown = names.filter((name) => !KNOWN.has(name) && !NOISE.has(name));
  if (unknown.length > 0) {
    return { status: "skipped", reason: `unknown entries: ${unknown.join(", ")}` };
  }
  if (existsSync(agents) && !statSync(agents).isDirectory()) {
    return { status: "skipped", reason: "`.agents` is not a directory" };
  }
  const moves = [];
  try {
    if (apply) mkdirSync(agents, { recursive: true });
    const parked = conflictPath(join(agents, CONFLICTS));
    for (const name of names.filter((name) => KNOWN.has(name))) {
      mergeEntry(join(bnoteDir, name), join(agents, name), parked, moves);
    }
    if (apply) {
      for (const name of names.filter((name) => NOISE.has(name))) {
        unlinkSync(join(bnoteDir, name));
      }
      rmdirSync(bnoteDir);
    }
  } catch (error) {
    if (apply) rollback(moves);
    return { status: "failed", reason: String(error) };
  }
  return { status: "moved", count: moves.length };
}

let moved = 0;
let skipped = 0;
let failed = 0;
for (const root of roots) {
  for (const bnoteDir of findBnoteDirs(root)) {
    const result = migrate(bnoteDir);
    const project = resolve(bnoteDir, "..");
    if (result.status === "moved") {
      moved += 1;
      console.log(`${apply ? "moved" : "would move"} ${bnoteDir} -> ${join(project, ".agents")}`);
    } else if (result.status === "skipped") {
      skipped += 1;
      console.log(`skipped ${bnoteDir} (${result.reason})`);
    } else {
      failed += 1;
      console.error(`failed ${bnoteDir}: ${result.reason}`);
    }
  }
}
console.log(
  `${apply ? "" : "dry run: "}${moved} project(s) ${apply ? "migrated" : "to migrate"}, ` +
    `${skipped} skipped, ${failed} failed`,
);
process.exit(failed > 0 ? 1 : 0);
