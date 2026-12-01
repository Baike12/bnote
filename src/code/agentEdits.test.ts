import { describe, expect, it } from "vitest";
import { agentEditedPath } from "./agentEdits";

const ROOT = "/Users/me/proj";

describe("agentEditedPath", () => {
  it("maps an absolute file inside the project to its relative path", () => {
    expect(agentEditedPath(ROOT, "Write", { file_path: "/Users/me/proj/src/a.ts" })).toBe(
      "src/a.ts",
    );
  });

  it("accepts a working-directory-relative path, with or without ./", () => {
    expect(agentEditedPath(ROOT, "Edit", { file_path: "src/b.ts" })).toBe("src/b.ts");
    expect(agentEditedPath(ROOT, "Edit", { file_path: "./src/b.ts" })).toBe("src/b.ts");
  });

  it("reads the legacy snake_case names and the `path` fallback field", () => {
    expect(agentEditedPath(ROOT, "write_file", { path: "docs/x.md" })).toBe("docs/x.md");
    expect(agentEditedPath(ROOT, "edit_file", { file_path: "src/c.ts" })).toBe("src/c.ts");
  });

  it("ignores tools that change no file", () => {
    expect(agentEditedPath(ROOT, "Read", { file_path: "src/a.ts" })).toBeNull();
    expect(agentEditedPath(ROOT, "Bash", { command: "touch src/a.ts" })).toBeNull();
  });

  it("rejects paths outside the project", () => {
    expect(agentEditedPath(ROOT, "Write", { file_path: "/etc/hosts" })).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: "/Users/me/proj2/a.ts" })).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: "../outside.ts" })).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: "a/../../outside.ts" })).toBeNull();
  });

  it("resolves .. inside the project", () => {
    expect(agentEditedPath(ROOT, "Write", { file_path: "src/../lib/a.ts" })).toBe("lib/a.ts");
    expect(agentEditedPath(ROOT, "Write", { file_path: `${ROOT}/src/./a.ts` })).toBe("src/a.ts");
  });

  it("tolerates a trailing slash on the root", () => {
    expect(agentEditedPath(`${ROOT}/`, "Write", { file_path: `${ROOT}/src/a.ts` })).toBe(
      "src/a.ts",
    );
  });

  it("returns null for malformed input", () => {
    expect(agentEditedPath(ROOT, "Write", null)).toBeNull();
    expect(agentEditedPath(ROOT, "Write", {})).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: "  " })).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: ROOT })).toBeNull();
    expect(agentEditedPath(ROOT, "Write", { file_path: 42 })).toBeNull();
  });
});
