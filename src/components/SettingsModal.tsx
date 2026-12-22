import { useEffect, useState } from "react";
import { useAppStore } from "@/state/appStore";
import type { AgentMode } from "@/lib/tauri";
import { Modal } from "./Modal";
import { navGroups, type Tab } from "./settings/nav";
import { GeneralTab, EditorTab, ReadingTab } from "./settings/GeneralTabs";
import { CodeTab } from "./settings/CodeTab";
import { FocusTab } from "./settings/FocusTab";
import { HotkeysTab, VimTab, SnippetsTab, ImeTab, QuickAddTab } from "./settings/InputTabs";
import { DailyTab, TemplatesTab } from "./settings/NoteTabs";
import { TranslateTab } from "./settings/StudyTabs";
import { RemoteTab } from "./settings/RemoteTab";
import { ComputerUseTab } from "./settings/ComputerUseTab";
import {
  AgentAdvancedTab,
  AgentInstructionsTab,
  AgentMcpTab,
  AgentModelTab,
  AgentSkillsTab,
} from "./settings/AgentTabs";

/**
 * The settings window: a grouped navigation on the left, the section of the
 * selected tab on the right. Each section owns its card layout and state;
 * this file only maps a tab id to its component.
 *
 * The sidebar follows the workspace: the shared groups come first, the
 * current mode's own page (notes / study / code) sits between them, and the
 * Agent group follows the mode's agent. Code mode therefore lists the code
 * pane's settings and not the note editor's.
 *
 * The Agent group follows the mode the app is in: coding, creative and study
 * share the model, MCP, skills and AGENTS.md pages (coding adds the raw
 * settings.json); the invest agent has the model, skills and AGENTS.md but no
 * MCP page, because its tool set registers no MCP server. The pages are the
 * modes' real configuration files, not a subset of one shared form.
 */
export function SettingsModal() {
  const open = useAppStore((s) => s.modal === "settings");
  const setModal = useAppStore((s) => s.setModal);
  const mode = useAppStore((s) => s.mode);
  const creativeMode = useAppStore((s) => s.creativeMode);
  const codeProject = useAppStore((s) => s.codeProject);
  const requestedTab = useAppStore((s) => s.settingsTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const [tab, setTab] = useState<Tab>("general");

  // A model picker's 「管理模型」 asks for one specific page; the request is a
  // one-shot ticket, cleared as soon as the modal took it.
  useEffect(() => {
    if (!open || !requestedTab) return;
    setTab(requestedTab as Tab);
    setSettingsTab(null);
  }, [open, requestedTab, setSettingsTab]);

  // Notes mode has no agent of its own; it shows the study shape, which is the
  // shape shared by the plain Q&A assistant.
  const agentMode: AgentMode =
    mode === "code"
      ? "coding"
      : mode === "invest"
        ? "invest"
        : mode === "study" && creativeMode
          ? "creative"
          : "study";
  const workdir = agentMode === "coding" ? (codeProject?.path ?? null) : null;

  // The modal keeps its state after closing, so a tab chosen in one mode would
  // survive into a mode whose sidebar does not list it. Fall back to the first
  // page as soon as the current page leaves the mode's navigation.
  useEffect(() => {
    if (!open) return;
    const listed = navGroups(mode, agentMode).flatMap((group) =>
      group.items.map((item) => item.id),
    );
    if (!listed.includes(tab)) setTab("general");
  }, [open, mode, agentMode, tab]);

  if (!open) return null;
  const groups = navGroups(mode, agentMode);

  return (
    <Modal open={open} onClose={() => setModal(null)} width={940}>
      <div className="settings">
        <aside className="settings-nav">
          <div className="settings-nav-title">设置</div>
          {groups.map((group) => (
            <div className="settings-nav-group" key={group.label}>
              <div className="settings-nav-group-label">{group.label}</div>
              {group.items.map((t) => (
                <button
                  key={t.id}
                  className={`settings-nav-item${tab === t.id ? " active" : ""}`}
                  onClick={() => setTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          ))}
        </aside>
        <div className="settings-content">
          {tab === "general" && <GeneralTab />}
          {tab === "editor" && <EditorTab />}
          {tab === "code" && <CodeTab />}
          {tab === "reading" && <ReadingTab />}
          {tab === "focus" && <FocusTab />}
          {tab === "daily" && <DailyTab />}
          {tab === "templates" && <TemplatesTab />}
          {tab === "hotkeys" && <HotkeysTab />}
          {tab === "vim" && <VimTab />}
          {tab === "snippets" && <SnippetsTab />}
          {tab === "ime" && <ImeTab />}
          {tab === "quickadd" && <QuickAddTab />}
          {tab === "translate" && <TranslateTab />}
          {tab === "remote" && <RemoteTab />}
          {tab === "agent-model" && <AgentModelTab mode={agentMode} />}
          {tab === "agent-mcp" && <AgentMcpTab mode={agentMode} workdir={workdir} />}
          {tab === "agent-skills" && <AgentSkillsTab mode={agentMode} workdir={workdir} />}
          {tab === "agent-instructions" && (
            <AgentInstructionsTab mode={agentMode} workdir={workdir} />
          )}
          {tab === "agent-computer-use" && <ComputerUseTab />}
          {tab === "agent-advanced" && agentMode === "coding" && (
            <AgentAdvancedTab mode={agentMode} workdir={workdir} />
          )}
        </div>
      </div>
    </Modal>
  );
}
