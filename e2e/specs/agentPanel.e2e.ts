import fs from "node:fs";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { $, $$, browser, expect } from "@wdio/globals";
import { vaultRoot } from "../workspace";

/**
 * The assistant panel's end-to-end turn lifecycle: send, conversation switch,
 * restore.
 *
 * Unit and integration tests own the reducer and the store wiring; only the
 * real binary proves the loop end to end: composer key capture → IPC →
 * backend provider request → SSE frames → reducer → transcript DOM, and the
 * per-conversation memory across a switch.
 *
 * The provider is a local HTTP server speaking the Anthropic SSE shape, and
 * the agent config points at it. This keeps the nightly run hermetic: no API
 * key and no network. `agent.json` is written into the isolated vault's
 * `.bnote` (its agent home) before the panel mounts, so a turn reaches this
 * server instead of any real endpoint.
 */

interface FakeProvider {
  url: string;
  close: () => Promise<void>;
}

/** The frames of one text-only turn: start it, stream the text, close it. */
const REPLY = "FAKE-REPLY";
const FRAMES = [
  { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: REPLY } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
  { type: "message_stop" },
];

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the fake provider got no port"));
        return;
      }
      resolve(`http://127.0.0.1:${(address as AddressInfo).port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startProvider(): Promise<FakeProvider> {
  const server = createServer((req, res) => {
    // Drain the body, then answer every request (the turn and the title
    // request) with the same text-only SSE stream.
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      for (const frame of FRAMES) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.end();
    });
  });
  const url = await listen(server);
  return { url, close: () => close(server) };
}

let provider: FakeProvider | null = null;

function writeAgentConfig(baseUrl: string): void {
  const home = path.join(vaultRoot(), ".bnote");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "agent.json"),
    JSON.stringify(
      {
        provider: "anthropic",
        model: "e2e-fake",
        base_url: baseUrl,
        api_key: "e2e-key",
        max_tokens: 1024,
      },
      null,
      2,
    ),
  );
}

async function transcriptText(): Promise<string> {
  return browser.execute(() => document.querySelector(".agent-scroll")?.textContent ?? "");
}

async function waitTranscript(needle: string, present = true): Promise<void> {
  await browser.waitUntil(async () => (await transcriptText()).includes(needle) === present, {
    timeoutMsg: `the transcript never ${present ? "showed" : "dropped"} ${needle}`,
  });
}

/** The panel started its session: the send button names its Enter binding instead of the connecting banner. */
async function waitSessionReady(): Promise<void> {
  await browser.waitUntil(
    async () => {
      const failed = await $(".agent-status.fail");
      if (await failed.isExisting()) {
        throw new Error(`the agent session failed: ${await $(".agent-status-text").getText()}`);
      }
      return (await $(".agent-send").getAttribute("title")) === "发送(Enter)";
    },
    { timeoutMsg: "the agent session never finished starting" },
  );
}

async function waitIdle(): Promise<void> {
  await browser.waitUntil(async () => !(await $(".agent-send.stop").isExisting()), {
    timeoutMsg: "the turn never finished",
  });
}

async function send(text: string): Promise<void> {
  await $(".agent-composer .cm-content").click();
  await browser.keys(text);
  await browser.keys("Enter");
  await waitTranscript(text);
  await waitTranscript(REPLY);
  await waitIdle();
}

/**
 * Switch to the conversation that is not active: the header dropdown lists
 * the family (main + forks), and the active one is the conversation on show.
 */
async function switchToOtherConversation(): Promise<void> {
  await $(".agent-conv-btn").click();
  await $(".agent-conv-pop").waitForDisplayed();
  for (const item of await $$(".agent-conv-item")) {
    const className = (await item.getAttribute("class")) ?? "";
    if (!className.includes("is-active")) {
      await item.click();
      return;
    }
  }
  throw new Error("no inactive conversation to switch to");
}

describe("agent panel", () => {
  before(async () => {
    await browser.waitUntil(async () => await $(".app-sidebar").isExisting(), {
      timeoutMsg: "app never booted",
    });
    provider = await startProvider();
    writeAgentConfig(provider.url);
    // Study mode mounts the assistant panel through the workspace portal.
    await browser.keys(["Meta", "Shift", "s"]);
    await $(".study-left .agent-panel").waitForExist();
    await waitSessionReady();
  });

  after(async () => {
    await provider?.close();
    provider = null;
  });

  it("sends a message and streams the provider's reply into the transcript", async () => {
    await send("first-message");
    const text = await transcriptText();
    expect(text).toContain("first-message");
    expect(text).toContain(REPLY);
  });

  it("switching to a fork and back restores each conversation's own messages", async () => {
    // Fork the finished turn: the new conversation copies the prefix and is
    // shown immediately; the main one stays in the family.
    await browser.keys(["Meta", "Shift", "f"]);
    await browser.waitUntil(async () => await $(".agent-conv-btn").isExisting(), {
      timeoutMsg: "the fork did not add a second conversation",
    });
    await waitSessionReady();

    await send("fork-message");
    await waitTranscript("fork-message");

    // Back to the main conversation: its transcript must not carry the fork's
    // message, while the shared prefix is still there.
    await switchToOtherConversation();
    await waitTranscript("fork-message", false);
    await waitTranscript("first-message");

    // And back to the fork: its own message is restored.
    await switchToOtherConversation();
    await waitTranscript("fork-message");
  });
});
