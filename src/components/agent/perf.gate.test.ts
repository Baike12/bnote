import { describe, expect, it } from "vitest";
import { splitAgentMarkdown } from "@/study/agentMarkdown";
import { createStreamPacer } from "@/components/agent/streamPacer";
import {
  appendText,
  newTurn,
  pushToolStep,
  type ChatEntry,
  type Turn,
} from "@/components/agent/model";
import { buildTranscriptUnits } from "@/components/agent/transcriptUnits";
import type { AgentEvent } from "@/lib/tauri";
import { currentLoadVerdict, perfRequired, skipNotice } from "@/perf/loadGate";

/*
 * A busy machine moves a millisecond median several-fold. Skip the suites
 * instead of reporting a red that says nothing about the code; the warning
 * names the load and the command to rerun.
 */
const load = currentLoadVerdict();
const loadNotice = skipNotice(load);
if (loadNotice !== null) console.warn(loadNotice);
const perfDescribe = load.fit || perfRequired() ? describe : describe.skip;

/**
 * The streaming display gate.
 *
 * The pacer paints the revealed prefix every frame, so the markdown parser runs
 * once per frame for the whole reply. This gate locks the two numbers that make
 * that affordable: a warm 20 KB reply parses far below a frame, and the 600
 * prefixes of a streamed reply cost a fraction of a millisecond each. It also
 * locks the reveal itself: a 1 MB backlog (a pathological burst) is drained
 * without an O(n²) scan and within a handful of frames.
 *
 * The browser-side feel (how many characters a frame actually paints) is
 * measured in the harness (`__mountStreamProbe`); this file locks the cost.
 */

/** A reply of roughly `chars` characters with unique lines (no inline cache hits). */
function replyOf(chars: number): string {
  const lines: string[] = [];
  let size = 0;
  let i = 0;
  while (size < chars) {
    i += 1;
    const line = `第 ${i} 行：模型输出的中文说明，带有 \`code-${i}\`、**强调 ${i}**、$x_${i}^2$ 和一个 [链接 ${i}](https://example.com/${i})。`;
    lines.push(line, "");
    size += line.length + 1;
  }
  return lines.join("\n").slice(0, chars);
}

function medianOf(run: () => number, times: number): number {
  const samples: number[] = [];
  for (let i = 0; i < times; i += 1) samples.push(run());
  samples.sort((a, b) => a - b);
  return samples[Math.floor(times / 2)];
}

perfDescribe("agent stream display gate", () => {
  it("parses a 20 KB reply well under one frame", () => {
    const text = replyOf(20_000);
    splitAgentMarkdown(text); // warm the inline cache
    const median = medianOf(() => {
      const start = performance.now();
      splitAgentMarkdown(text);
      return performance.now() - start;
    }, 40);
    // Measured ~0.11 ms; 1 ms is the order-of-magnitude budget.
    expect(median).toBeLessThan(1);
  });

  it("parses the growing prefixes of a streamed reply cheaply", () => {
    const text = replyOf(20_000);
    const samples: number[] = [];
    for (let i = 1; i <= 600; i += 1) {
      const prefix = text.slice(0, Math.floor((text.length * i) / 600));
      const start = performance.now();
      splitAgentMarkdown(prefix);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    // Measured ~0.05 ms; the budget catches an accidental O(document²) walk.
    expect(samples[Math.floor(samples.length / 2)]).toBeLessThan(0.3);
  });

  it("drains a 1 MB burst without an O(n²) scan and within the deadline", () => {
    const frames: ((time: number) => void)[] = [];
    const fragments: string[] = [];
    let clock = 0;
    const pacer = createStreamPacer(
      (_sessionId, event: AgentEvent) => {
        if (event.type === "text_delta") fragments.push(event.text);
      },
      {
        schedule: (frame) => {
          frames.push(frame);
          return frames.length;
        },
        cancel: () => {
          frames.length = 0;
        },
        now: () => clock,
      },
    );
    const block = "文".repeat(1000);
    for (let i = 0; i < 1000; i += 1) pacer.accept("s1", { type: "text_delta", text: block });
    pacer.accept("s1", { type: "turn_end", reason: "end_turn", items: 1 });
    const start = performance.now();
    let framesRun = 0;
    while (frames.length > 0 && framesRun < 1000) {
      const frame = frames.shift();
      if (frame === undefined) break;
      clock += 16;
      frame(clock);
      framesRun += 1;
    }
    const elapsed = performance.now() - start;
    expect(fragments.join("").length).toBe(1_000_000);
    // The 200 ms deadline is ~13 frames at 60 Hz; a much larger count means the
    // deadline arithmetic stopped converging.
    expect(framesRun).toBeLessThan(30);
    expect(elapsed).toBeLessThan(50);
  });

  it("builds the bounded virtual units of a long turn well under a frame", () => {
    // The unit builder runs on every entries republish (each streamed delta),
    // and it counts a turn's blocks without materializing them. A restored
    // 81-round turn is a few hundred steps; a pathological multi-thousand-step
    // turn must still be a linear scan, not a quadratic walk.
    const turnOf = (steps: number): Turn => {
      const turn = newTurn(0);
      for (let i = 0; i < steps; i += 1) {
        if (i % 2 === 0) appendText(turn, `p${i}`);
        else pushToolStep(turn, `t${i}`, 0);
      }
      return turn;
    };
    const entriesOf = (turn: Turn): ChatEntry[] => [
      { role: "user", text: "q", at: 0, items: null },
      { role: "assistant", text: turn.text, at: 0, items: null, turn },
    ];
    const entries = entriesOf(turnOf(4000));
    expect(buildTranscriptUnits(entries).length).toBeGreaterThan(400);
    const median = medianOf(() => {
      const start = performance.now();
      buildTranscriptUnits(entries);
      return performance.now() - start;
    }, 40);
    // Measured well under 0.2 ms on an idle machine; 2 ms is the
    // order-of-magnitude budget (a frame is 16 ms).
    expect(median).toBeLessThan(2);
  });
});
