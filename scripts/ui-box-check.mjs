import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer } from "vite";

/**
 * UI box checks: mounts real components in headless Chrome through the Vite
 * dev server and asserts their rendered boxes (position, size, order,
 * containment, alignment, overlap). Chrome is driven over the DevTools
 * protocol directly — no browser automation dependency.
 *
 * Usage: node scripts/ui-box-check.mjs [filter]
 * Set CHROME_PATH when Chrome lives outside the standard locations.
 */

const VIEWPORT = { width: 1440, height: 900 };
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

function findChrome() {
  const found = CHROME_CANDIDATES.filter(Boolean).find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      "Chrome not found. Install Chrome or set CHROME_PATH to run the UI box checks.",
    );
  }
  return found;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPageTarget(port, budgetMs = 20000) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome is still starting.
    }
    if (Date.now() >= deadline) throw new Error("Chrome DevTools target did not appear in time");
    await delay(100);
  }
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP WebSocket failed")), {
      once: true,
    });
  });
}

function cdpClient(socket) {
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });
  return {
    send(method, params = {}) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(listener) {
      listeners.push(listener);
    },
  };
}

async function main() {
  const filter = process.argv[2] ?? "";
  const chromePath = findChrome();
  const debugPort = await freePort();
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "bnote-box-chrome-"));
  const vite = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false },
    logLevel: "error",
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  const vitePort = typeof address === "object" && address ? address.port : 0;
  if (!vitePort) throw new Error("Vite dev server did not report a port");
  const pageUrl = `http://127.0.0.1:${vitePort}/boxes.html`;

  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let chromeLog = "";
  chrome.stderr.on("data", (chunk) => {
    chromeLog += String(chunk);
  });

  let socket;
  try {
    const wsUrl = await waitForPageTarget(debugPort);
    socket = await openSocket(wsUrl);
    const cdp = cdpClient(socket);
    cdp.on((message) => {
      if (message.method === "Runtime.exceptionThrown") {
        chromeLog += `${message.params?.exceptionDetails?.text ?? "page exception"}\n`;
      }
    });
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: pageUrl });

    async function evaluate(expression, awaitPromise = false) {
      const result = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text ??
            "page evaluation failed",
        );
      }
      return result.result?.value;
    }

    const readyDeadline = Date.now() + 30000;
    for (;;) {
      const state = await evaluate(
        `({ ready: typeof window.__runBoxChecks === "function" && document.readyState === "complete", errors: window.__bootErrors ?? [] })`,
      );
      if (state?.errors?.length) {
        throw new Error(`boxes page failed to boot:\n${state.errors.join("\n")}`);
      }
      if (state?.ready) break;
      if (Date.now() >= readyDeadline) throw new Error("boxes page did not become ready in time");
      await delay(100);
    }

    const report = await evaluate(`window.__runBoxChecks(${JSON.stringify(filter)})`, true);
    let failed = false;
    console.log(
      `UI box checks · viewport ${report.viewport.width}×${report.viewport.height} · ${report.checks} checks`,
    );
    for (const result of report.results) {
      const status = result.passed ? "PASS" : "FAIL";
      console.log(`${status} ${result.id} — ${result.checks} checks (${result.durationMs}ms)`);
      if (!result.passed) {
        failed = true;
        if (result.error) console.log(`  error: ${result.error.split("\n")[0]}`);
        for (const failure of result.failures) {
          console.log(`  - ${failure.label}: ${failure.detail}`);
        }
      }
    }
    if (failed) {
      process.exitCode = 1;
    } else {
      console.log(`UI box checks passed (${report.results.length} scenarios).`);
    }
  } finally {
    try {
      socket?.close();
    } catch {
      // ignore close errors
    }
    chrome.kill("SIGTERM");
    await vite.close();
    rmSync(profileDir, { recursive: true, force: true });
    if (chromeLog.trim() && process.exitCode === 1) {
      console.error(chromeLog.trim().split("\n").slice(-10).join("\n"));
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
