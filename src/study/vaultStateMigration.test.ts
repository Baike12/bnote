import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedConfig } from "@/state/persist";

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: [] as string[],
  failWrite: false,
}));

vi.mock("@/lib/tauri", () => ({
  api: {
    readFile: async (path: string) => {
      const text = disk.files.get(path);
      if (text === undefined) throw new Error("ENOENT");
      return text;
    },
    writeFile: async (path: string, contents: string) => {
      if (disk.failWrite) throw new Error("EIO");
      disk.files.set(path, contents);
      disk.writes.push(path);
    },
  },
}));

import {
  migrateVaultStateRefs,
  relocateOldPath,
  rewritePersistedConfigPaths,
} from "./vaultStateMigration";

const VAULT = "/vault";
const STATE = "/home/.bnote/vaults/-vault";
const HOME = "/home/.bnote";
const MARKER = `${STATE}/.from-vault-v2`;

beforeEach(() => {
  disk.files.clear();
  disk.writes.length = 0;
  disk.failWrite = false;
});

describe("relocateOldPath", () => {
  it("routes a content-state entry into the vault's state directory", () => {
    expect(relocateOldPath(`${VAULT}/.bnote/materials/pdfs/a.pdf`, VAULT, STATE, HOME)).toBe(
      `${STATE}/materials/pdfs/a.pdf`,
    );
    expect(relocateOldPath(`${VAULT}/.bnote/projects-manager/a.md`, VAULT, STATE, HOME)).toBe(
      `${STATE}/projects-manager/a.md`,
    );
    expect(relocateOldPath(`${VAULT}/.bnote/b-todo/sync-state.json`, VAULT, STATE, HOME)).toBe(
      `${STATE}/b-todo/sync-state.json`,
    );
  });

  it("routes every other entry to the home root", () => {
    expect(relocateOldPath(`${VAULT}/.bnote/keybindings.json`, VAULT, STATE, HOME)).toBe(
      `${HOME}/keybindings.json`,
    );
    expect(relocateOldPath(`${VAULT}/.bnote/agent.json`, VAULT, STATE, HOME)).toBe(
      `${HOME}/agent.json`,
    );
  });

  it("leaves anything that is not an old home path alone", () => {
    expect(relocateOldPath(`${VAULT}/notes/a.md`, VAULT, STATE, HOME)).toBeNull();
    expect(relocateOldPath("/elsewhere/.bnote/a.md", VAULT, STATE, HOME)).toBeNull();
    expect(relocateOldPath(null, VAULT, STATE, HOME)).toBeNull();
    expect(relocateOldPath(42, VAULT, STATE, HOME)).toBeNull();
  });

  it("a trailing slash on the vault path does not change the prefix", () => {
    expect(relocateOldPath(`${VAULT}/.bnote/materials/a.pdf`, `${VAULT}/`, STATE, HOME)).toBe(
      `${STATE}/materials/a.pdf`,
    );
  });
});

describe("migrateVaultStateRefs", () => {
  it("rewrites the links, the footprint keys and the read-position keys", async () => {
    disk.files.set(
      `${STATE}/daily-links.json`,
      JSON.stringify({
        version: 1,
        links: [
          {
            id: "l1",
            srcPath: `${VAULT}/.bnote/projects-manager/读书.md`,
            dailyPath: `${VAULT}/Daily/2026-09-23.md`,
          },
        ],
      }),
    );
    disk.files.set(
      `${STATE}/daily-footprints.json`,
      JSON.stringify({
        baselines: { [`${VAULT}/.bnote/materials/pdfs/a.pdf`]: 4, [`${VAULT}/a.md`]: 1 },
        history: {
          "2026-09-01": { [`${VAULT}/.bnote/keybindings.json`]: 2 },
        },
      }),
    );
    disk.files.set(
      `${STATE}/read-positions.json`,
      JSON.stringify({
        pdfs: {
          ".bnote/materials/pdfs/a.pdf": { page: 3 },
          ".bnote/keybindings.json": { page: 1 },
        },
      }),
    );

    await migrateVaultStateRefs(VAULT, STATE, HOME);

    const links = JSON.parse(disk.files.get(`${STATE}/daily-links.json`) ?? "{}") as {
      links: { srcPath: string; dailyPath: string }[];
    };
    expect(links.links[0]?.srcPath).toBe(`${STATE}/projects-manager/读书.md`);
    expect(links.links[0]?.dailyPath).toBe(`${VAULT}/Daily/2026-09-23.md`);

    const footprints = JSON.parse(disk.files.get(`${STATE}/daily-footprints.json`) ?? "{}") as {
      baselines: Record<string, number>;
      history: Record<string, Record<string, number>>;
    };
    expect(footprints.baselines).toEqual({
      [`${STATE}/materials/pdfs/a.pdf`]: 4,
      [`${VAULT}/a.md`]: 1,
    });
    expect(footprints.history["2026-09-01"]).toEqual({ [`${HOME}/keybindings.json`]: 2 });

    const positions = JSON.parse(disk.files.get(`${STATE}/read-positions.json`) ?? "{}") as {
      pdfs: Record<string, unknown>;
    };
    expect(positions.pdfs).toEqual({
      "materials/pdfs/a.pdf": { page: 3 },
      ".bnote/keybindings.json": { page: 1 },
    });
    expect(disk.files.has(MARKER)).toBe(true);
  });

  it("the marker makes the second open a no-op", async () => {
    disk.files.set(
      `${STATE}/daily-links.json`,
      JSON.stringify({
        version: 1,
        links: [{ id: "l1", srcPath: `${VAULT}/.bnote/projects-manager/a.md` }],
      }),
    );
    await migrateVaultStateRefs(VAULT, STATE, HOME);
    disk.writes.length = 0;

    await migrateVaultStateRefs(VAULT, STATE, HOME);

    expect(disk.writes).toEqual([]);
  });

  it("missing files are fine and still mark the vault as rewritten", async () => {
    await migrateVaultStateRefs(VAULT, STATE, HOME);
    expect(disk.files.has(MARKER)).toBe(true);
  });

  it("a failed write leaves the marker unwritten so the next open retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    disk.files.set(
      `${STATE}/daily-links.json`,
      JSON.stringify({
        version: 1,
        links: [{ id: "l1", srcPath: `${VAULT}/.bnote/projects-manager/a.md` }],
      }),
    );
    disk.failWrite = true;

    await migrateVaultStateRefs(VAULT, STATE, HOME);

    expect(disk.files.has(MARKER)).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("rewritePersistedConfigPaths", () => {
  it("returns the same object when no path moved", () => {
    const config: PersistedConfig = {
      lastFile: `${VAULT}/a.md`,
      recentFiles: ["/elsewhere/b.md"],
    };
    expect(rewritePersistedConfigPaths(config, VAULT, STATE, HOME)).toBe(config);
  });

  it("moves the study history, the open material and the last file", () => {
    const config: PersistedConfig = {
      lastFile: `${VAULT}/.bnote/materials/pdfs/a.pdf`,
      lastFileByVault: {
        [VAULT]: `${VAULT}/.bnote/projects-manager/a.md`,
        "/other": "/other/b.md",
      },
      recentFiles: [`${VAULT}/.bnote/keybindings.json`, `${VAULT}/a.md`],
      cursorPositions: { [`${VAULT}/.bnote/materials/pdfs/a.pdf`]: { pos: 1, scroll: 2 } },
      studyContent: { kind: "pdf", path: `${VAULT}/.bnote/materials/pdfs/a.pdf`, title: "a" },
      studyHistory: {
        pdfs: [
          {
            path: `${VAULT}/.bnote/materials/pdfs/a.pdf`,
            relPath: ".bnote/materials/pdfs/a.pdf",
            title: "a",
            at: 1,
          },
        ],
        urls: [],
        weread: [],
      },
    };

    const next = rewritePersistedConfigPaths(config, VAULT, STATE, HOME);

    expect(next.lastFile).toBe(`${STATE}/materials/pdfs/a.pdf`);
    expect(next.lastFileByVault).toEqual({
      [VAULT]: `${STATE}/projects-manager/a.md`,
      "/other": "/other/b.md",
    });
    expect(next.recentFiles).toEqual([`${HOME}/keybindings.json`, `${VAULT}/a.md`]);
    expect(next.cursorPositions).toEqual({
      [`${STATE}/materials/pdfs/a.pdf`]: { pos: 1, scroll: 2 },
    });
    expect(next.studyContent).toEqual({
      kind: "pdf",
      path: `${STATE}/materials/pdfs/a.pdf`,
      title: "a",
    });
    expect(next.studyHistory?.pdfs[0]).toMatchObject({
      path: `${STATE}/materials/pdfs/a.pdf`,
      relPath: "materials/pdfs/a.pdf",
    });
  });
});
