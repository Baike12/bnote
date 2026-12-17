import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { agentApi, type AgentConfig, type AgentMode } from "@/lib/tauri";
import { AgentModelTab } from "@/components/settings/AgentModelTab";

/**
 * The real model settings tab against an in-memory catalog: the tab reads and
 * writes the IPC itself, so only those calls are stubbed. Used by the box suite
 * to check the provider/model editor geometry and in-place id editing.
 */
window.__mountAgentModelTab = (mode: AgentMode = "coding") => {
  for (const stale of document.querySelectorAll("#agent-model-tab-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-model-tab-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:660px;z-index:9999;background:var(--bg);padding:16px";
  document.body.appendChild(host);
  let current: AgentConfig = {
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
  const previous = {
    getConfig: agentApi.getConfig,
    saveConfig: agentApi.saveConfig,
    listSubagents: agentApi.listSubagents,
    defaultLevels: agentApi.defaultLevels,
    setModeSelection: agentApi.setModeSelection,
  };
  agentApi.getConfig = async () => structuredClone(current);
  agentApi.saveConfig = async (next) => {
    current = structuredClone(next);
  };
  agentApi.listSubagents = async () => [];
  agentApi.defaultLevels = async () => [
    { id: "off", patch: {} },
    { id: "max", patch: { thinking: { type: "enabled" } } },
  ];
  agentApi.setModeSelection = async (_mode, selection) => selection;
  const root = createRoot(host);
  root.render(createElement(AgentModelTab, { mode }));
  return () => {
    root.unmount();
    host.remove();
    agentApi.getConfig = previous.getConfig;
    agentApi.saveConfig = previous.saveConfig;
    agentApi.listSubagents = previous.listSubagents;
    agentApi.defaultLevels = previous.defaultLevels;
    agentApi.setModeSelection = previous.setModeSelection;
  };
};
