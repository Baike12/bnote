/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi, type AgentConfig } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { AgentModelTab } from "./AgentModelTab";

/**
 * The model settings editor: editing a model id must not collapse the row or
 * leave the default-model pickers pointing at the old id, and saving the
 * catalog must not let a later live toggle persist a stale copy of it.
 */

const hosts: HTMLDivElement[] = [];

function config(): AgentConfig {
  return {
    providers: [
      {
        id: "p1",
        name: "Annto",
        protocol: "anthropic",
        base_url: "https://a.example",
        api_key: "sk-a",
        models: [
          {
            id: "m1",
            name: "模型一",
            context_window: 128_000,
            max_tokens: 8_192,
            vision: false,
            thinking: [
              { id: "off", patch: {} },
              { id: "max", patch: { thinking: { type: "enabled" } } },
            ],
            default_thinking: "max",
          },
        ],
      },
      {
        id: "p2",
        name: "DeepSeek",
        protocol: "openai",
        base_url: "https://b.example/v1",
        api_key: "sk-b",
        models: [
          {
            id: "m2",
            name: "模型二",
            context_window: 64_000,
            max_tokens: 4_096,
            vision: true,
            thinking: [{ id: "off", patch: {} }],
            default_thinking: "off",
          },
        ],
      },
    ],
    default_selection: { provider_id: "p1", model_id: "m1", thinking: "max" },
    mode_selections: {
      coding: { provider_id: "p1", model_id: "m1", thinking: "max" },
    },
    subagent_models: { default: null, by_definition: {} },
    subagent_concurrency: 4,
    provider: "anthropic",
    model: "m1",
    base_url: "https://a.example",
    api_key: "sk-a",
    max_tokens: 8_192,
    context_window: 128_000,
    agent_roots: {},
    log_requests: false,
  };
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  useAppStore.setState({ homePath: "/home/.bnote", toast: null });
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
  vi.restoreAllMocks();
});

describe("editing the provider catalog", () => {
  it("keeps the model editor open and selections aligned, and later toggles keep the saved catalog", async () => {
    let current = config();
    const saves: AgentConfig[] = [];
    vi.spyOn(agentApi, "getConfig").mockImplementation(async () => structuredClone(current));
    vi.spyOn(agentApi, "saveConfig").mockImplementation(async (next) => {
      saves.push(structuredClone(next));
      current = structuredClone(next);
    });
    vi.spyOn(agentApi, "listSubagents").mockResolvedValue([]);
    vi.spyOn(agentApi, "defaultLevels").mockResolvedValue([
      { id: "off", patch: {} },
      { id: "max", patch: { thinking: { type: "enabled" } } },
    ]);

    const host = document.createElement("div");
    document.body.append(host);
    hosts.push(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(AgentModelTab, { mode: "coding" }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const toggle = host.querySelector<HTMLButtonElement>(".agent-model-row-toggle");
    if (!toggle) throw new Error("model row not rendered");
    await act(async () => toggle.click());

    const body = host.querySelector(".agent-model-row-body");
    const idInput = body?.querySelector<HTMLInputElement>(".settings-input.mono");
    if (!body || !idInput) throw new Error("model editor not expanded");

    await act(async () => setInput(idInput, "m1-renamed"));
    expect(host.querySelector(".agent-model-row-body")).not.toBeNull();
    expect(
      host.querySelector<HTMLInputElement>(".agent-model-row-body .settings-input.mono")?.value,
    ).toBe("m1-renamed");

    const defaultSelects = host.querySelectorAll<HTMLSelectElement>(".agent-selection select");
    expect(defaultSelects[0]?.value).toBe("p1");
    expect(defaultSelects[1]?.value).toBe("m1-renamed");

    const saveButton = [...host.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存模型配置",
    );
    await act(async () => saveButton?.click());
    await flush();
    expect(saves).toHaveLength(1);
    expect(saves[0]?.providers[0]?.models[0]?.id).toBe("m1-renamed");
    expect(saves[0]?.default_selection?.model_id).toBe("m1-renamed");
    expect(saves[0]?.mode_selections.coding?.model_id).toBe("m1-renamed");

    // Toggling request logging saves immediately and must not write back the
    // pre-save catalog: it reads the reloaded config.
    const logToggle = host.querySelector<HTMLButtonElement>('button[role="switch"]');
    await act(async () => logToggle?.click());
    await flush();
    expect(saves).toHaveLength(2);
    expect(saves[1]?.log_requests).toBe(true);
    expect(saves[1]?.providers[0]?.models[0]?.id).toBe("m1-renamed");
    expect(saves[1]?.default_selection?.model_id).toBe("m1-renamed");

    await act(async () => root.unmount());
  });
});
