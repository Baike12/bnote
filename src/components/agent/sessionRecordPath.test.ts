import { describe, expect, it } from "vitest";
import { sessionRecordPath } from "./useSessionFlow";

const code = {
  identity: "code|/repo",
  workdir: "/repo",
  homeDir: "/home/.bnote/projects/repo",
};

describe("sessionRecordPath", () => {
  it("a coding session writes under the project's agent-home directory", () => {
    expect(sessionRecordPath("coding", code, null, "/vault/.bnote", "/home/.bnote", "s1")).toBe(
      "/home/.bnote/projects/repo/s1.jsonl",
    );
  });

  it("a material session writes under the vault's content state", () => {
    expect(
      sessionRecordPath("study", null, "pdfs/abc", "/vault/.bnote", "/home/.bnote", "s2"),
    ).toBe("/vault/.bnote/pdfs/abc/sessions/s2.jsonl");
  });

  it("an invest session writes under the agent home, where the history list reads", () => {
    // 2026-12-26: invest sessions derived their path from the coding home
    // directory, which is null outside coding mode, so the record was never
    // written while the list read ~/.bnote/invest/... and stayed empty.
    expect(
      sessionRecordPath(
        "invest",
        null,
        "invest/stocks/NVDA",
        "/vault/.bnote",
        "/home/.bnote",
        "s3",
      ),
    ).toBe("/home/.bnote/invest/stocks/NVDA/sessions/s3.jsonl");
  });

  it("a creative session writes under the agent home", () => {
    expect(
      sessionRecordPath("creative", null, "creative", "/vault/.bnote", "/home/.bnote", "s4"),
    ).toBe("/home/.bnote/creative/sessions/s4.jsonl");
  });

  it("no record path while the root is unknown", () => {
    expect(
      sessionRecordPath("invest", null, "invest/stocks/NVDA", "/vault", null, "s5"),
    ).toBeNull();
    expect(sessionRecordPath("study", null, null, "/vault", "/home", "s6")).toBeNull();
    expect(sessionRecordPath("coding", null, null, "/vault", "/home", "s7")).toBeNull();
  });
});
