import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { panelSource } from "@/test/panelSource";

/**
 * Gate for the wiring of session restore / fork / titles.
 *
 * What is locked here are the "who calls whom" constraints that the compiler
 * cannot see:
 * - The restore after a restart must go through the session family (root =
 *   main session), it must not fall back to "mount only the most recently
 *   updated one".
 * - Switching to a session of the family that has not been started yet must
 *   lazy-start it instead of a bare setActiveKey.
 * - A fork must write the parent/child relation into the record file (the
 *   only way to restore it after a restart).
 * - The title must come from the session's own first message, and is
 *   requested once and written back to the file.
 *
 * The pure logic (sessionTree / sessionTitle / transcript) has its own unit
 * tests; this file only guarantees that AgentPanel is really wired along
 * that path.
 */

const raw = panelSource;
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
// The turn rules moved out of the panel (streamEvents); the title wiring now
// spans both files, so both are read here.
const streamRaw = readFileSync("src/components/agent/streamEvents.ts", "utf8");
const streamCode = streamRaw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

describe("restart restore: the session family, not the most recent one", () => {
  it('lifecycle restore calls restoreFamily(..., "root")', () => {
    expect(code).toMatch(/restoreFamily\(sessions\[0\]\.id,\s*sessions,\s*"root"\)/);
  });

  it("there is no longer an openSavedSession path that mounts a single session", () => {
    expect(code).not.toMatch(/openSavedSession/);
    const fn = code.slice(code.indexOf("const restoreFamily = useCallback"));
    // Stop at whichever comes first: the restore body ends at the next hook.
    const end = Math.min(
      ...["const attachRemoteSession", "const activateConv"].map((marker) => {
        const at = fn.indexOf(marker);
        return at < 0 ? Number.POSITIVE_INFINITY : at;
      }),
    );
    const body = fn.slice(0, end);
    // Idle families are replaced (their record is the restore source); the
    // only conversations carried over are the ones still streaming.
    expect(body).toMatch(/const kept = retainBackground \? now : \[\]/);
    expect(body).toMatch(/setConvs\(\[\.\.\.kept, \.\.\.additions\]\)/);
    expect(body).toMatch(/keepRunning|retainBackground/);
    expect(body).not.toMatch(/setConvs\(\[conv\]\)/);
  });

  it("a restore that lands on a session already live in this panel only activates it", () => {
    const body = code.slice(code.indexOf("const restoreFamily = useCallback"));
    const fn = body.slice(0, body.indexOf("const activateConv"));
    // Starting it again would create a second backend session for the same
    // record (the background turn the user came back to must keep running).
    expect(fn).toMatch(/if \(keptFocus\?\.sessionId\) \{/);
    expect(fn).toMatch(/return;/);
  });

  it("only the landing session is started (the backend session is single-flight, two at once would invalidate each other)", () => {
    const body = code.slice(code.indexOf("const restoreFamily = useCallback"));
    const fn = body.slice(0, body.indexOf("const activateConv"));
    expect(fn).toMatch(/const focusId = activate === "anchor" && keyByFile\.has\(anchorId\)/);
    expect(fn).toMatch(/const focusKey = keyFor\(focusId\)/);
    expect(fn).toMatch(/launchRestored\(focus, token\)/);
    // Only one launchRestored call is allowed (the root and the anchor do not each start one).
    expect(fn.match(/launchRestored\(/g)?.length ?? 0).toBe(1);
  });

  it("family members map from parent back to the in-memory key (after a restart parent is a file id)", () => {
    expect(code).toMatch(/parent: member\.parent \? keyFor\(member\.parent\) : null/);
    expect(code).toMatch(/keptByFile\.get\(id\)\?\.key \?\? keyByFile\.get\(id\) \?\? null/);
  });
});

/**
 * The reader's place belongs to the session record, not to one panel.
 *
 * Regression (2026-12-01): the memory was created inside AgentPanel's hook
 * state. Leaving the scope unmounts the panel after the idle grace, so coming
 * back and opening the session again landed at its tail — the place was gone
 * with the component. One app-wide instance now survives every mount.
 */
describe("the reading place outlives the panel", () => {
  it("the panel uses the app-wide memory instead of creating its own", () => {
    expect(code).toMatch(/const viewMemory = agentTranscriptViews;/);
    expect(code).not.toMatch(/createTranscriptViewMemory\(\)/);
  });

  it("a bare transcript falls back to the same instance", () => {
    const transcript = readFileSync("src/components/agent/Transcript.tsx", "utf8");
    expect(transcript).toMatch(/viewMemory \?\? agentTranscriptViews/);
  });
});

describe("restore: the record's lines become the transcript's turns", () => {
  it("a restored record is grouped into turns, not mapped one entry per record line", () => {
    // The record stores one line per provider round (the replay unit); the
    // transcript's unit is the turn, and the work-section collapse reads a
    // turn. Mapping lines 1:1 drew a section per round, and each round but the
    // last ends on work, so a restored turn never collapsed (2026-11-24).
    expect(code).toMatch(/entries: entriesFromLines\(lines\)/);
    expect(code).not.toMatch(/\.map\(entryFromLine\)/);
  });
});

describe("session switch: lazy start", () => {
  it("both the header selection and the back action go through activateConv", () => {
    expect(code).toMatch(/onSelect=\{activateConv\}/);
    expect(code).toMatch(/onBack=\{\(\) => parentConv && activateConv\(parentConv\.key\)\}/);
  });

  it("activateConv reads from disk and starts the backend session for a session that is not started yet", () => {
    const body = code.slice(code.indexOf("const activateConv = useCallback"));
    const fn = body.slice(0, body.indexOf("const generateTitle"));
    expect(fn).toMatch(/conv\.sessionId \|\| !conv\.transcriptPath/);
    expect(fn).toMatch(/lazyStartingRef\.current\.has\(key\)/);
    expect(fn).toMatch(/launchRestored\(conv, restoreTokenRef\.current\)/);
  });

  it("restoreFamily prefetches every idle member's record so a switch does not read inside the click", () => {
    const body = code.slice(code.indexOf("const restoreFamily = useCallback"));
    const fn = body.slice(0, body.indexOf("const activateConv"));
    expect(fn).toMatch(/prefetch\.reset\(\)/);
    expect(fn).toMatch(/prefetch\.request\(path, \(\) => transcriptIO\(home\)\.read\(path\)\)/);
  });

  it("launchRestored takes a settled prefetch synchronously before the async read", () => {
    const fn = code.slice(code.indexOf("const launchRestored = useCallback"));
    const body = fn.slice(0, fn.indexOf("const restoreFamily"));
    expect(body).toMatch(/const settled = prefetch\.peek\(path\)/);
    expect(body).toMatch(/applyRecord\(settled\)/);
    expect(body.indexOf("prefetch.peek(path)")).toBeLessThan(body.indexOf("prefetch.wait(path"));
  });

  it("the ⌘⇧Y switch and the command palette back both go through activateConv (no bare setActiveKey anymore)", () => {
    const start = code.indexOf("if (!active || agentSwitchSignal === 0) {");
    const switchEffect = code.slice(start, code.indexOf("  }, [", start));
    expect(switchEffect).toMatch(/activateConv\(next\)/);
    expect(switchEffect).not.toMatch(/setActiveKey/);
    // Each panel acts on a signal once: a kept-alive background panel must not
    // replay the switch when it comes back on screen.
    expect(switchEffect).toMatch(/agentSwitchSignal === lastAgentSwitchSignal\.current/);
  });

  it("restore generation guard: the result is dropped when the token changed while reading from disk", () => {
    const fn = code.slice(code.indexOf("const launchRestored = useCallback"));
    expect(fn.slice(0, fn.indexOf("const restoreFamily"))).toMatch(
      /if \(restoreTokenRef\.current !== token\) return;/,
    );
  });
});

describe("fork: the parent/child relation is written to disk", () => {
  it("the new session's Conv records forkAt and the title source", () => {
    const fnStart = code.indexOf("const forkFrom = useCallback");
    const fn = code.slice(fnStart);
    const body = fn.slice(0, fn.indexOf("const parentConv", 1));
    expect(body).toMatch(/forkAt: prefix\.length/);
    expect(body).toMatch(/titleSource: "first-message"/);
  });

  it("startSession receives forkMeta: parent session file id, source summary, prefix count", () => {
    const fnStart = code.indexOf("const forkFrom = useCallback");
    const fn = code.slice(fnStart);
    const body = fn.slice(0, fn.indexOf("const parentConv", 1));
    expect(body).toMatch(/forkMeta: \{[\s\S]*parent: src\.sessionFileId/);
    expect(body).toMatch(/basedOn: conv\.basedOn/);
    expect(body).toMatch(/forkAt: prefix\.length/);
  });

  it("the fork passes forkMeta to buildSessionMeta when writing to disk", () => {
    expect(code).toMatch(/parent: opts\.forkMeta\?\.parent \?\? null/);
    expect(code).toMatch(/basedOn: opts\.forkMeta\?\.basedOn/);
    expect(code).toMatch(/forkAt: opts\.forkMeta\?\.forkAt/);
  });
});

describe("title: the session's own first message, generated once by the model and written to disk", () => {
  it("the seed is recorded on the first send, and a session already named by the LLM is not recorded again", () => {
    expect(code).toMatch(/conv\.titleSource !== "llm" && !titleSeedRef\.current\.has\(conv\.key\)/);
    expect(code).toMatch(/titleSeedRef\.current\.set\(conv\.key,/);
  });

  it("it fires after a successful turn_end, and the seed is deleted once it is used", () => {
    const turnEnd = streamCode.slice(streamCode.indexOf('case "turn_end"'));
    const body = turnEnd.slice(0, turnEnd.indexOf('case "error"'));
    // The reducer commits the turn and reports it closed; the panel's
    // onTurnClosed callback is the only place that names the session.
    expect(body).toMatch(/commitTurn\(conv\.key, event\.items\)/);
    expect(body).toMatch(/onTurnClosed\?\.\(conv\.key\)/);
    expect(body).not.toMatch(/generateTitle/);
    expect(code).toMatch(/titleSeedRef\.current\.get\(convKey\)/);
    expect(code).toMatch(/titleSeedRef\.current\.delete\(convKey\)/);
    expect(code).toMatch(/generateTitle\(convKey, seed\)/);
  });

  it("a failed turn does not trigger it (the local fallback title is kept)", () => {
    const errCase = streamCode.slice(streamCode.indexOf('case "error"'));
    const body = errCase.slice(0, errCase.indexOf("afterEvent", errCase.indexOf("clearBusy")));
    expect(body).not.toMatch(/onTurnClosed|generateTitle/);
  });

  it("the model is asked only once; the title goes from cleaning to the hierarchy prefix and back into the file", () => {
    const fn = code.slice(code.indexOf("const generateTitle = useCallback"));
    const body = fn.slice(0, fn.indexOf("// 主会话生命周期"));
    expect(body).toMatch(/titleAskedRef\.current\.has\(convKey\)/);
    expect(body).toMatch(/titleAskedRef\.current\.add\(convKey\)/);
    expect(body).toMatch(/cleanGeneratedTitle\(raw\)/);
    expect(body).toMatch(/displayTitle\(clean, conv\.parent !== null\)/);
    // The title is written back into the session record: through the vault
    // command for a material, through the agent-home command for a coding
    // session (its record lives under ~/.bnote/projects/<project>/).
    expect(body).toMatch(/agentApi\.setSessionTitle\(relDir, id, label\)/);
    expect(body).toMatch(/homeApi\.setSessionTitle\(codeWorkdir, id, label\)/);
    expect(body).toMatch(/const id = conv\.sessionFileId;/);
    // The title uses the session's own model: its catalog selection and the
    // snapshot (a record from before the catalog has only the latter), and it
    // names the session so the request joins that conversation's record.
    expect(body).toMatch(
      /generateTitle\(\s*seed,\s*conv\.model \?\? undefined,\s*conv\.selection \?\? null,\s*conv\.sessionId \?\? null,?\s*\)/,
    );
  });

  it("a restored LLM title is not generated again", () => {
    const fn = code.slice(code.indexOf("const launchRestored = useCallback"));
    const body = fn.slice(0, fn.indexOf("const restoreFamily"));
    expect(body).toMatch(
      /titleSource: sessionMeta\?\.titleSource === "llm" \? "llm" : "first-message"/,
    );
  });
});

describe("restore: a compact boundary rebases the model history", () => {
  it("the restore seeds through historyFromTranscript, never a raw line map", () => {
    // `historyFromTranscript` starts at the newest compact line's history (see
    // src/study/transcriptCompact.test.ts). Mapping the record lines directly
    // would replay the pre-compaction transcript, which is exactly what
    // overflowed before the summary was written.
    const flow = readFileSync("src/components/agent/useSessionFlow.ts", "utf8");
    expect(flow).toMatch(/history: historyFromTranscript\(lines\)/);
    expect(flow).not.toMatch(/history:\s*lines\.map/);
    // The fork prefix goes through the same rebuild, so a fork taken after a
    // compaction also starts from the summary.
    const edit = readFileSync("src/components/agent/useEditPath.ts", "utf8");
    expect(edit).toMatch(/history: historyFromTranscript\(seedLines\)/);
  });
});
