import { describe, expect, it } from "vitest";
import type { AgentDiffRow } from "@/lib/tauri";
import {
  assistantRoundLine,
  buildSessionMeta,
  historyFromTranscript,
  parseTranscript,
  serializeTranscript,
  sessionMetaFromRaw,
  sessionTitleFromLines,
  sessionUsageFromRaw,
  transcriptTitle,
  usageLine,
  usageRequestsFromRaw,
  userWriteLines,
  type TranscriptLine,
} from "./transcript";

/**
 * Gate for the session transcript: the line format, the fault-tolerant
 * parsing, and the "record -> model history" rebuild contract.
 * The history the backend gets when restoring a session must match what it
 * was originally — user messages first, one assistant reply per turn, and a
 * turn that errored never enters the history.
 */
describe("the transcript line format", () => {
  it("serialization = one JSON per line, parsing round-trips", () => {
    const lines: TranscriptLine[] = [
      { type: "user", at: 1, text: "你好" },
      {
        type: "assistant",
        at: 2,
        text: "你好!",
        thinking: "思考",
        thinkSeconds: 3,
        turnMs: 4500,
        tools: [],
      },
    ];
    const raw = serializeTranscript(lines);
    expect(raw.split("\n").filter(Boolean)).toHaveLength(2);
    expect(parseTranscript(raw)).toEqual([
      { type: "user", at: 1, text: "你好", images: undefined },
      {
        type: "assistant",
        at: 2,
        text: "你好!",
        thinking: "思考",
        thinkSeconds: 3,
        turnMs: 4500,
        tools: [],
        error: undefined,
      },
    ]);
  });

  it("bad lines and empty files are dropped one by one, the other entries are unaffected", () => {
    expect(parseTranscript(null)).toEqual([]);
    expect(parseTranscript("")).toEqual([]);
    const raw = '{"type":"user","at":1,"text":"a"}\nnot json\n{"type":"wat"}\n\n';
    expect(parseTranscript(raw).map((l) => l.type)).toEqual(["user"]);
  });

  it("the image field must be {mediaType,data}", () => {
    const raw = JSON.stringify({
      type: "user",
      at: 1,
      text: "",
      images: [{ mediaType: "image/png", data: "AAA" }, { mediaType: 1 }],
    });
    const [line] = parseTranscript(raw);
    expect(line.type).toBe("user");
    expect(line.type === "user" ? line.images : []).toEqual([
      { mediaType: "image/png", data: "AAA" },
    ]);
  });
});

describe("historyFromTranscript", () => {
  it("user text + images are restored in the backend order", () => {
    const history = historyFromTranscript([
      {
        type: "user",
        at: 1,
        text: "看图",
        images: [{ mediaType: "image/png", data: "AAA" }],
      },
    ]);
    expect(history).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", media_type: "image/png", data: "AAA" },
        ],
      },
    ]);
  });

  it("an image-only message gets no empty text block", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "", images: [{ mediaType: "image/jpeg", data: "B" }] },
    ]);
    expect(history[0].content).toEqual([{ type: "image", media_type: "image/jpeg", data: "B" }]);
  });

  it("a turn that errored is not restored (the backend pushes no assistant message before the provider fails)", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "问" },
      { type: "assistant", at: 2, text: "", error: "网络错误" },
    ]);
    expect(history).toHaveLength(1);
    expect(history[0].role).toBe("user");
  });

  it("the thinking block is replayed with its signature (the vendor contract: the full block back each round)", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "问" },
      {
        type: "assistant",
        at: 2,
        text: "答",
        thinking: "想",
        thinkingSignature: "sig1",
        tools: [{ id: "t1", name: "read", input: {}, output: "ok", ok: true }],
      },
    ]);
    expect(history[1].content).toEqual([
      { type: "thinking", text: "想", signature: "sig1" },
      { type: "text", text: "答" },
      { type: "tool_use", id: "t1", name: "read", input: {} },
    ]);
  });

  it("a record without a signature replays the block with an empty seal", () => {
    const history = historyFromTranscript([{ type: "assistant", at: 2, text: "", thinking: "想" }]);
    expect(history[0].content).toEqual([{ type: "thinking", text: "想", signature: "" }]);
  });

  it("a multi-turn conversation keeps the one-question-one-answer order", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "Q1" },
      { type: "assistant", at: 2, text: "A1" },
      { type: "user", at: 3, text: "Q2" },
      { type: "assistant", at: 4, text: "A2" },
    ]);
    expect(history.map((i) => i.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(history[1].content).toEqual([{ type: "text", text: "A1" }]);
  });

  it("tool calls: tool_use goes into the assistant message, tool_result into the immediately following user message", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "读文件" },
      {
        type: "assistant",
        at: 2,
        text: "我看一下",
        tools: [{ id: "t1", name: "read", input: { p: "a" }, output: "内容", ok: true }],
      },
    ]);
    expect(history[1]).toEqual({
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "我看一下" },
        { type: "tool_use", id: "t1", name: "read", input: { p: "a" } },
      ],
    });
    expect(history[2]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "内容", is_error: false }],
    });
  });

  it("an aborted tool gets an is_error result so that no tool_use is left unpaired", () => {
    const history = historyFromTranscript([
      { type: "user", at: 1, text: "q" },
      {
        type: "assistant",
        at: 2,
        text: "",
        tools: [{ id: "t1", name: "x", input: {} }],
      },
    ]);
    expect(history[2]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "已中止", is_error: true }],
    });
  });
});

describe("sessionTitleFromLines", () => {
  it("it takes the first non-empty user message and squeezes it into a single line", () => {
    expect(
      sessionTitleFromLines([
        { type: "assistant", at: 0, text: "先说话" },
        { type: "user", at: 1, text: "  第一行\n第二行  " },
      ]),
    ).toBe("第一行 第二行");
  });

  it("without a user message it falls back to the first assistant sentence, then to the placeholder", () => {
    expect(sessionTitleFromLines([{ type: "assistant", at: 0, text: "回答" }])).toBe("回答");
    expect(sessionTitleFromLines([])).toBe("(空会话)");
  });

  it("transcriptTitle flattens the whitespace, truncates by character and returns an empty string for empty input", () => {
    expect(transcriptTitle("  a\n\n b  ")).toBe("a b");
    expect(Array.from(transcriptTitle("字符".repeat(40), 10))).toHaveLength(10);
    expect(transcriptTitle("   ")).toBe("");
  });
});

describe("the session metadata line (title + model config snapshot)", () => {
  const model = {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    baseUrl: "https://api.example.com",
    maxTokens: 8192,
    contextWindow: 200_000,
  };

  it("the metadata line takes part in neither the conversation parsing nor the model history rebuild", () => {
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "会话标题", model }),
      { type: "user", at: 2, text: "问题" },
      { type: "assistant", at: 3, text: "回答" },
    ]);
    const lines = parseTranscript(raw);
    expect(lines.map((l) => l.type)).toEqual(["user", "assistant"]);
    expect(historyFromTranscript(lines).map((i) => i.role)).toEqual(["user", "assistant"]);
  });

  it("the title and the model snapshot are read back from the raw text (a restored session continues with its own config)", () => {
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "会话标题", model }),
      { type: "user", at: 2, text: "问题" },
    ]);
    expect(sessionMetaFromRaw(raw)).toEqual({
      type: "meta",
      at: 1,
      title: "会话标题",
      model,
    });
  });

  it("it is fault tolerant for a bad line, missing fields or no meta: it returns null or drops the invalid model config", () => {
    expect(sessionMetaFromRaw(null)).toBeNull();
    expect(sessionMetaFromRaw('{"type":"user","at":1,"text":"a"}\n')).toBeNull();
    const raw = '{"type":"meta","at":1,"title":"  ","model":{"provider":"x"}}\n';
    expect(sessionMetaFromRaw(raw)).toEqual({
      type: "meta",
      at: 1,
      title: undefined,
      model: undefined,
    });
  });

  it("the serialization keeps one entry per line: meta is always the first line and carries no newline", () => {
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "多行\n标题", model }),
      { type: "user", at: 2, text: "q" },
    ]);
    const first = raw.split("\n")[0];
    expect(JSON.parse(first).type).toBe("meta");
    expect(JSON.parse(first).title).toBe("多行\n标题");
  });

  it("userWriteLines: the first write carries meta (title = the user message, including the model snapshot), it is not repeated afterwards", () => {
    const first = userWriteLines({
      user: { type: "user", at: 2, text: " 第一句话 \n 继续 " },
      first: true,
      model,
    });
    expect(first).toHaveLength(2);
    expect(first[0]).toEqual({
      type: "meta",
      at: 2,
      title: "第一句话 继续",
      model,
    });
    expect(first[1]).toEqual({ type: "user", at: 2, text: " 第一句话 \n 继续 " });

    const later = userWriteLines({
      user: { type: "user", at: 9, text: "第二条" },
      first: false,
      model,
    });
    expect(later).toEqual([{ type: "user", at: 9, text: "第二条" }]);
  });

  it("assistantRoundLine: carries thinking + signature + tools, omits empty optionals, and round-trips through parse", () => {
    const line = assistantRoundLine({
      at: 7,
      text: "我来查一下。",
      thinking: "先想一下",
      thinkingSignature: "sig1",
      tools: [{ id: "t1", name: "Read", input: { path: "a.ts" }, output: "ok", ok: true }],
      turnMs: 1200,
    });
    expect(line.thinkingSignature).toBe("sig1");
    expect(line.turnMs).toBe(1200);
    const raw = serializeTranscript([line]);
    const parsed = parseTranscript(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].type).toBe("assistant");
    expect(parsed[0].type === "assistant" ? parsed[0].text : "").toBe("我来查一下。");
    if (parsed[0].type === "assistant") {
      expect(parsed[0].thinking).toBe("先想一下");
      expect(parsed[0].thinkingSignature).toBe("sig1");
      expect(parsed[0].tools).toEqual(line.tools);
      expect(parsed[0].turnMs).toBe(1200);
    }

    const minimal = assistantRoundLine({ at: 8, text: "完毕", tools: [] });
    expect(minimal.thinking).toBeUndefined();
    expect(minimal.thinkingSignature).toBeUndefined();
    expect(minimal.turnMs).toBeUndefined();
    expect(minimal.error).toBeUndefined();
  });

  it("the meta of an auxiliary session carries the parent session file id, the source summary and the prefix count", () => {
    const meta = buildSessionMeta({
      at: 5,
      title: "↳ 父会话的提问",
      model,
      parent: "s1700000000000-0",
      basedOn: "父会话的提问",
      forkAt: 4,
    });
    expect(meta).toEqual({
      type: "meta",
      at: 5,
      title: "↳ 父会话的提问",
      model,
      parent: "s1700000000000-0",
      basedOn: "父会话的提问",
      forkAt: 4,
    });
    // Write to disk and read back: the parent/child relation is the only source for the restart restore and must round-trip unchanged.
    const raw = serializeTranscript([meta, { type: "user", at: 6, text: "子会话的问题" }]);
    expect(sessionMetaFromRaw(raw)).toEqual(meta);
  });

  it("the meta of the main session carries no parent/child fields (the default means the main session)", () => {
    const meta = buildSessionMeta({ at: 1, title: "主会话", model });
    expect(meta.parent).toBeUndefined();
    expect(meta.basedOn).toBeUndefined();
    expect(meta.forkAt).toBeUndefined();
  });

  it("the title source marker round-trips: a session whose title was generated by the LLM is not generated again on restore", () => {
    const raw =
      '{"type":"meta","at":1,"title":"特征值","titleSource":"llm"}\n' +
      '{"type":"user","at":2,"text":"q"}\n';
    expect(sessionMetaFromRaw(raw)?.titleSource).toBe("llm");
    // A dirty value (hand edit / a future version) is treated as "not generated" and never as llm.
    const dirty = '{"type":"meta","at":1,"title":"x","titleSource":"model-v2"}\n';
    expect(sessionMetaFromRaw(dirty)?.titleSource).toBeUndefined();
  });

  it("a bad forkAt (negative/fractional/string) is dropped and does not affect the restore", () => {
    expect(sessionMetaFromRaw('{"type":"meta","at":1,"forkAt":-2}\n')?.forkAt).toBeUndefined();
    expect(sessionMetaFromRaw('{"type":"meta","at":1,"forkAt":1.5}\n')?.forkAt).toBeUndefined();
    expect(sessionMetaFromRaw('{"type":"meta","at":1,"forkAt":"3"}\n')?.forkAt).toBeUndefined();
    expect(sessionMetaFromRaw('{"type":"meta","at":1,"forkAt":0}\n')?.forkAt).toBe(0);
  });

  it("a model switch appends a line and the last one wins on restore", () => {
    const first = { ...model, thinking: "high" };
    const second = { ...model, model: "glm-5.3", thinking: "low", modelId: "glm-5.3" };
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "会话", model: first }),
      { type: "user", at: 2, text: "q" },
      { type: "model", at: 3, model: second },
    ]);
    // The metadata line stays untouched (append-only record); the restore takes
    // the latest switch.
    expect(raw.split("\n")[0]).toContain('"type":"meta"');
    expect(sessionMetaFromRaw(raw)?.model).toEqual(second);
    expect(sessionMetaFromRaw(raw)?.title).toBe("会话");
    // A record without a switch keeps the snapshot of its metadata line.
    const plain = serializeTranscript([buildSessionMeta({ at: 1, title: "会话", model: first })]);
    expect(sessionMetaFromRaw(plain)?.model).toEqual(first);
  });
});

/**
 * "Edit and resend" appends a rewind marker instead of rewriting the file:
 * the record stays append-only, and every reader applies the markers it meets.
 * A restore must rebuild the conversation the live session has — the edited
 * question and the half reply it produced are gone, the continuation after the
 * marker is kept.
 */
describe("a rewind marker (edit and resend)", () => {
  it("drops the lines before it, keeps what was written after it", () => {
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "会话", model: null }),
      { type: "user", at: 2, text: "abcd" },
      { type: "assistant", at: 3, text: "qwert(还没说完" },
      // The user edits "abcd": one line survives (the user line before it), here none.
      { type: "rewind", at: 4, keep: 0 },
      { type: "user", at: 5, text: "abfg" },
      { type: "assistant", at: 6, text: "新的回答" },
    ]);
    const lines = parseTranscript(raw);
    expect(lines.map((l) => (l.type === "compact" ? l.summary : l.text))).toEqual([
      "abfg",
      "新的回答",
    ]);
    expect(
      historyFromTranscript(lines).map((i) =>
        i.type === "message" && i.content[0]?.type === "text" ? i.content[0].text : "",
      ),
    ).toEqual(["abfg", "新的回答"]);
  });

  it("keeps the prefix the marker names, on a conversation that already had turns", () => {
    const raw = serializeTranscript([
      { type: "user", at: 1, text: "第一问" },
      { type: "assistant", at: 2, text: "第一答" },
      { type: "user", at: 3, text: "第二问(要改)" },
      { type: "assistant", at: 4, text: "半截" },
      { type: "rewind", at: 5, keep: 2 },
      { type: "user", at: 6, text: "第二问(改好)" },
    ]);
    expect(parseTranscript(raw).map((l) => (l.type === "compact" ? l.summary : l.text))).toEqual([
      "第一问",
      "第一答",
      "第二问(改好)",
    ]);
  });

  it("applies the markers in order: a second rewind works on the first one's result", () => {
    const raw = serializeTranscript([
      { type: "user", at: 1, text: "a" },
      { type: "user", at: 2, text: "b" },
      { type: "rewind", at: 3, keep: 1 },
      { type: "user", at: 4, text: "b2" },
      { type: "user", at: 5, text: "c" },
      { type: "rewind", at: 6, keep: 2 },
      { type: "user", at: 7, text: "c2" },
    ]);
    expect(parseTranscript(raw).map((l) => (l.type === "compact" ? l.summary : l.text))).toEqual([
      "a",
      "b2",
      "c2",
    ]);
  });

  it("a marker never exceeds the lines actually present (a damaged record truncates, it does not invent)", () => {
    const raw = serializeTranscript([
      { type: "user", at: 1, text: "唯一一条" },
      { type: "rewind", at: 2, keep: 9 },
    ]);
    expect(parseTranscript(raw).map((l) => (l.type === "compact" ? l.summary : l.text))).toEqual([
      "唯一一条",
    ]);
  });

  it("the title and the model snapshot are unaffected by a rewind marker", () => {
    const model = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      baseUrl: "https://api.example.com",
      maxTokens: 8192,
      contextWindow: 200_000,
    };
    const raw = serializeTranscript([
      buildSessionMeta({ at: 1, title: "标题", model }),
      { type: "user", at: 2, text: "abcd" },
      { type: "rewind", at: 3, keep: 0 },
      { type: "user", at: 4, text: "abfg" },
    ]);
    expect(sessionMetaFromRaw(raw)).toMatchObject({ title: "标题", model });
    expect(sessionTitleFromLines(parseTranscript(raw))).toBe("abfg");
  });
});

describe("a compaction boundary line", () => {
  it("parses with its counts and summary, and the model history never sees it", () => {
    const raw = serializeTranscript([
      { type: "user", at: 1, text: "旧问" },
      { type: "compact", at: 2, auto: true, before: 20, after: 3, summary: "摘要正文" },
      { type: "user", at: 3, text: "新问" },
    ]);
    const parsed = parseTranscript(raw);
    expect(parsed.map((line) => line.type)).toEqual(["user", "compact", "user"]);
    expect(parsed[1]).toEqual({
      type: "compact",
      at: 2,
      auto: true,
      before: 20,
      after: 3,
      summary: "摘要正文",
    });
    expect(historyFromTranscript(parsed)).toHaveLength(2);
  });

  it("is a display line a rewind marker counts: keeping it keeps the boundary", () => {
    const raw = serializeTranscript([
      { type: "user", at: 1, text: "旧问" },
      { type: "compact", at: 2, auto: false, before: 9, after: 2, summary: "摘要" },
      { type: "user", at: 3, text: "旧答问" },
      { type: "compact", at: 4, auto: true, before: 7, after: 2, summary: "第二份" },
      { type: "rewind", at: 5, keep: 2 },
      { type: "user", at: 6, text: "改问" },
    ]);
    expect(parseTranscript(raw).map((line) => line.type)).toEqual(["user", "compact", "user"]);
  });

  it("drops malformed counts and a missing summary instead of failing the record", () => {
    const raw = JSON.stringify({ type: "compact", at: 7 });
    const [line] = parseTranscript(raw);
    expect(line).toMatchObject({
      type: "compact",
      at: 7,
      auto: false,
      before: 0,
      after: 0,
      summary: "",
    });
  });

  it("keeps a tool's applied diff on restore and filters malformed rows", () => {
    const diff: AgentDiffRow[] = [
      { kind: "remove", oldLine: 2, newLine: null, text: "old" },
      { kind: "add", oldLine: null, newLine: 2, text: "new" },
    ];
    const raw = serializeTranscript([
      {
        type: "assistant",
        at: 1,
        text: "",
        tools: [
          {
            id: "t1",
            name: "Edit",
            output: "edited",
            ok: true,
            diff,
            diffStats: { added: 1, removed: 1 },
          },
        ],
      },
    ]);
    // A malformed row is dropped at the record edge, not kept as-is.
    const badRaw =
      '{"type":"assistant","at":2,"text":"","tools":[' +
      '{"id":"t2","name":"Edit","output":"edited","ok":true,"diff":[' +
      '{"kind":"bogus","oldLine":1,"newLine":1,"text":"x"},' +
      '{"kind":"add","oldLine":null,"newLine":1,"text":"kept"}' +
      '],"diffStats":{"added":-1,"removed":0}}]}\n';
    const [line] = parseTranscript(raw);
    expect(line).toMatchObject({ type: "assistant" });
    if (line?.type !== "assistant") throw new Error("expected assistant line");
    expect(line.tools?.[0]?.diff).toEqual(diff);
    expect(line.tools?.[0]?.diffStats).toEqual({ added: 1, removed: 1 });
    const [bad] = parseTranscript(badRaw);
    if (bad?.type !== "assistant") throw new Error("expected assistant line");
    expect(bad.tools?.[0]?.diff).toEqual([
      { kind: "add", oldLine: null, newLine: 1, text: "kept" },
    ]);
    expect(bad.tools?.[0]?.diffStats).toBeUndefined();
    // The diff is display-only: rebuilding the model history omits it.
    const history = historyFromTranscript([line]);
    expect(JSON.stringify(history)).not.toContain('"diff"');
  });
});

describe("the usage marker", () => {
  const first = {
    input: 100,
    output: 20,
    cacheRead: 10,
    sessionInput: 100,
    sessionCacheRead: 10,
    sessionRequests: 1,
    decodeMs: 1_000,
  };
  const second = { ...first, input: 200, output: 30, sessionRequests: 2, decodeMs: null };

  it("is not a display line and the newest marker wins on restore", () => {
    const raw = serializeTranscript([
      { type: "usage", at: 1, usage: first },
      { type: "user", at: 2, text: "问" },
      { type: "usage", at: 3, usage: second },
    ]);
    expect(parseTranscript(raw).map((line) => line.type)).toEqual(["user"]);
    expect(sessionUsageFromRaw(raw)).toEqual(second);
  });

  it("a null marker clears the previous usage (a compaction invalidated it)", () => {
    const raw = serializeTranscript([
      { type: "usage", at: 1, usage: first },
      usageLine({ at: 2, usage: null }),
    ]);
    expect(sessionUsageFromRaw(raw)).toBeNull();
  });

  it("a malformed marker is dropped instead of breaking the restore", () => {
    expect(sessionUsageFromRaw('{"type":"usage","at":1,"usage":{"input":"bad"}}\n')).toBeNull();
  });
});

describe("the per-request usage list", () => {
  const request = {
    input: 500,
    output: 40,
    cacheRead: 384,
    sessionInput: 500,
    sessionCacheRead: 384,
    sessionRequests: 1,
    decodeMs: 900,
  };
  const model = {
    provider: "openai",
    model: "deepseek-v4",
    baseUrl: "https://api.deepseek.com",
    maxTokens: 8_192,
    contextWindow: 128_000,
  };

  it("lists one entry per usage line in record order with its own model", () => {
    const raw = serializeTranscript([
      { type: "meta", at: 1, model },
      usageLine({ at: 2, usage: request, model: "deepseek-v4" }),
      { type: "user", at: 3, text: "问" },
      usageLine({
        at: 4,
        usage: { ...request, input: 800, cacheRead: 100 },
        model: "deepseek-v4-pro",
      }),
    ]);
    expect(usageRequestsFromRaw(raw)).toEqual([
      { at: 2, model: "deepseek-v4", input: 500, cacheRead: 384 },
      { at: 4, model: "deepseek-v4-pro", input: 800, cacheRead: 100 },
    ]);
  });

  it("old records without a per-line model fall back to the model in force", () => {
    const raw = serializeTranscript([
      { type: "meta", at: 1, model },
      { type: "usage", at: 2, usage: request },
      { type: "model", at: 3, model: { ...model, model: "deepseek-v4-pro" } },
      { type: "usage", at: 4, usage: request },
    ]);
    expect(usageRequestsFromRaw(raw).map((r) => r.model)).toEqual([
      "deepseek-v4",
      "deepseek-v4-pro",
    ]);
  });

  it("drops the compaction's null marker but keeps the requests before it", () => {
    const raw = serializeTranscript([
      usageLine({ at: 1, usage: request, model: "m" }),
      usageLine({ at: 2, usage: null }),
    ]);
    expect(usageRequestsFromRaw(raw)).toHaveLength(1);
    expect(usageRequestsFromRaw(null)).toEqual([]);
  });
});
