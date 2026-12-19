import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { agentApi, homeApi, type SkillInfo } from "@/lib/tauri";
import { AgentComposer, type ComposerController } from "@/components/agent/AgentComposer";
import { AgentMeta } from "@/components/agent/Composer";
import { AgentSkillsTab } from "@/components/settings/AgentSkillsTab";

/**
 * The real agent composer over a fake panel: the skill pill is a decoration
 * inside the composer's CodeMirror, so its geometry can only be measured with
 * the real styles and the real extension tree mounted. The prompt is written
 * once the controller exists (the first render is scheduled), and the host
 * then flips data-ready so a measurement knows the editor holds the text.
 */
window.__mountAgentComposer = (spec) => {
  for (const stale of document.querySelectorAll("#agent-composer-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-composer-host";
  host.className = "agent-panel";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec?.width ?? 560}px;z-index:9999;background:var(--bg0);padding:16px`;
  document.body.appendChild(host);
  const card = document.createElement("div");
  card.className = "agent-composer";
  host.appendChild(card);
  const controller: { current: ComposerController | null } = { current: null };
  const composing = { current: false };
  const skills = (spec?.skills ?? ["structured-explainer"]).map((s) =>
    typeof s === "string" ? { name: s, argumentHint: "", argumentNames: [] } : s,
  );
  const root = createRoot(card);
  root.render(
    createElement(AgentComposer, {
      controller,
      composing,
      placeholder: "询问当前内容…",
      readOnly: false,
      skills,
      onChange: () => {},
      onBlur: () => {},
      onKeyDownCapture: () => {},
      onPasteCapture: () => {},
    }),
  );
  const setPrompt = (attempt = 0) => {
    if (controller.current) {
      controller.current.setText(spec?.text ?? "/structured-explainer 解释这个项目");
      host.dataset.ready = "1";
      return;
    }
    // The controller is filled in the composer's first effect, which lands a
    // frame after render.
    if (attempt < 30) setTimeout(() => setPrompt(attempt + 1), 16);
  };
  setTimeout(setPrompt, 0);
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real composer footnote: the provider quota badge and the context ring
 * are styled boxes in one flex row, so their order and fit can only be
 * measured with the real styles mounted.
 */
window.__mountAgentMeta = (spec) => {
  for (const stale of document.querySelectorAll("#agent-meta-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-meta-host";
  host.className = "agent-panel";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec?.width ?? 420}px;z-index:9999;background:var(--bg0);padding:16px`;
  document.body.appendChild(host);
  const foot = document.createElement("div");
  foot.className = "agent-composer-foot";
  host.appendChild(foot);
  const root = createRoot(foot);
  root.render(
    createElement(AgentMeta, {
      usage: {
        input: 12_000,
        output: 1_660,
        cacheRead: 0,
        sessionInput: 12_000,
        sessionCacheRead: 0,
        sessionRequests: 1,
        decodeMs: 10_000,
      },
      liveSpeed: null,
      contextLimit: 420_000,
      quota: spec?.quota ?? null,
      compacting: false,
      modelControl: createElement("span", { className: "agent-meta-model" }, "deepseek-v4"),
      busy: false,
      sessionId: "s1",
      usageRequests: spec?.usageRequests ?? [],
      canSend: true,
      sendTitle: "发送",
      onSend: () => {},
      onStop: () => {},
    }),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real skill settings tab with stub rows: the tab reads the IPC itself, so
 * the three calls it makes are replaced for the mount. The flags on the rows
 * decide the visibility badges, which is what this hook exists to check.
 */
window.__mountAgentSkillsTab = (skills: SkillInfo[]) => {
  for (const stale of document.querySelectorAll("#skills-tab-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "skills-tab-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:560px;z-index:9999;background:var(--bg);padding:16px";
  document.body.appendChild(host);
  const previous = {
    modePaths: homeApi.modePaths,
    readSettingsScope: homeApi.readSettingsScope,
    listSkills: agentApi.listSkills,
  };
  homeApi.modePaths = async () => ({
    mode: "coding",
    root: "/tmp/harness-home/agents/coding",
    defaultRoot: "/tmp/harness-home/agents/coding",
    overridePath: null,
    files: [],
    instructions: "/tmp/harness-home/agents/coding/AGENTS.md",
    instructionsExists: false,
    skillsDir: "/tmp/harness-home/agents/coding/skills",
    skillRoots: [
      { path: "/tmp/harness-home/agents/coding/skills", source: "custom", exists: true },
    ],
  });
  homeApi.readSettingsScope = async () => "";
  agentApi.listSkills = async () => skills;
  const root = createRoot(host);
  root.render(createElement(AgentSkillsTab, { mode: "coding", workdir: null }));
  return () => {
    root.unmount();
    host.remove();
    homeApi.modePaths = previous.modePaths;
    homeApi.readSettingsScope = previous.readSettingsScope;
    agentApi.listSkills = previous.listSkills;
  };
};
