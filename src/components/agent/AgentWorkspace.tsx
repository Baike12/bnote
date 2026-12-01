import { createPortal } from "react-dom";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AgentPanel } from "@/components/agent/AgentPanel";
import { notifyPanelHostMoved } from "@/components/agent/agentPanelHost";
import {
  agentBindingFor,
  normalizeStudyContent,
  type AgentBinding,
  type AgentScopeKind,
} from "@/components/agent/agentBinding";
import { useAppStore } from "@/state/appStore";
import { useInvestStore } from "@/invest/store";

/**
 * The assistant panels, one per scope, kept alive while they work.
 *
 * Why a workspace and not one panel inside each layout: a turn is written to
 * its transcript by the **frontend** (the Rust session only records for the
 * phone), and an approval card's answer is held by the panel. Unmounting the
 * panel when the user opens another project, another material or another mode
 * therefore ends the writer mid-reply and loses a parked card. The workspace
 * owns one panel per scope, keeps a busy one mounted after it leaves the
 * screen, and puts the visible one back into its layout's column.
 *
 * The panel reaches the layout through a portal whose container is a plain
 * div: moving that div between the layout's slot and the hidden host keeps
 * the React tree (and every ref, effect and composer buffer) untouched. This
 * is the "moving portal container" pattern (react-reverse-portal's shape),
 * used here so the panel is a real DOM child of the column it occupies —
 * layout CSS, inheritance and the window's drag regions keep applying.
 */

interface MountedPanel {
  key: string;
  binding: AgentBinding;
  /** The portal container; moved between the layout slot and the hidden host. */
  el: HTMLDivElement;
  /** A turn / a starting session / a parked answer: the panel must stay mounted. */
  activity: boolean;
}

const containers = new Map<string, HTMLDivElement>();
const kinds = new Map<string, AgentScopeKind>();
const slots = new Map<AgentScopeKind, HTMLElement>();
let activePanelKey: string | null = null;
let hiddenHost: HTMLElement | null = null;

/** The (one) container of a panel; created on first use and reused on return. */
function panelContainer(key: string, kind: AgentScopeKind): HTMLDivElement {
  const current = containers.get(key);
  if (current) return current;
  const el = document.createElement("div");
  el.className = "agent-host-mount";
  el.dataset.agentPanel = key;
  containers.set(key, el);
  kinds.set(key, kind);
  if (hiddenHost) hiddenHost.appendChild(el);
  // The scope's slot is usually already registered (the panel is created in a
  // passive effect, after the layout registered its column): place it now
  // instead of waiting for the next slot / active-panel change.
  placePanels();
  return el;
}

/** Put each panel where it belongs: the active one in its column's slot, everything else in the hidden host. */
function placePanels(): void {
  if (!hiddenHost) return;
  const activeKind = activePanelKey ? kinds.get(activePanelKey) : undefined;
  const activeSlot = activeKind ? slots.get(activeKind) : undefined;
  for (const [key, el] of containers) {
    const target = key === activePanelKey && activeSlot ? activeSlot : hiddenHost;
    if (el.parentElement === target) continue;
    target.appendChild(el);
    // Re-parenting drops the browser state inside the mount: every scroll
    // offset inside it is back at 0. The panel's scroll owners restore their
    // views from their own memory (see `agentPanelHost`).
    notifyPanelHostMoved(key);
  }
}

export function setAgentHiddenHost(el: HTMLElement | null): void {
  hiddenHost = el;
  placePanels();
}

export function setActiveAgentPanel(key: string | null): void {
  if (activePanelKey === key) return;
  activePanelKey = key;
  placePanels();
}

export function setAgentSlot(kind: AgentScopeKind, el: HTMLElement | null): void {
  if (el) slots.set(kind, el);
  else slots.delete(kind);
  placePanels();
}

/** Where the panel of `kind` is mounted when its scope is on screen. */
export function AgentSlot({ kind }: { kind: AgentScopeKind }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    setAgentSlot(kind, ref.current);
    return () => setAgentSlot(kind, null);
  }, [kind]);
  return <div className="agent-slot" ref={ref} />;
}

/** The scope the window is on, as one memoized binding. */
function useActiveBinding(): AgentBinding | null {
  const mode = useAppStore((s) => s.mode);
  const codeProject = useAppStore((s) => s.codeProject);
  const creativeMode = useAppStore((s) => s.creativeMode);
  const studyContent = useAppStore((s) => s.studyContent);
  const wereadBook = useAppStore((s) => s.studyWereadBook);
  const investScope = useInvestStore((s) => s.selectedScope);
  const investTitle = useInvestStore((s) => s.selectedTitle);
  const materialContent = useMemo(
    () => normalizeStudyContent(studyContent, wereadBook),
    [studyContent, wereadBook],
  );
  return useMemo(
    () =>
      agentBindingFor({
        mode,
        codeProject,
        creativeMode,
        materialContent,
        investScope,
        investTitle,
      }),
    [mode, codeProject, creativeMode, materialContent, investScope, investTitle],
  );
}

/**
 * The idle panel of a scope leaves after this long: its record and saved
 * sessions are on disk, so returning restores them (the pre-workspace
 * behaviour). A running turn or a parked answer never leaves.
 */
const IDLE_PANEL_GRACE_MS = 4000;

export function AgentWorkspace() {
  const binding = useActiveBinding();
  // Invest keeps the chart in the middle; the assistant column shows the
  // instrument list or the agent (a toggle). When the list is on screen the
  // agent has no visible slot, so it must not act as the active panel (the
  // page-turn key and the panel commands would reach a hidden composer).
  const investPane = useInvestStore((s) => s.leftPane);
  const visible = binding !== null && (binding.kind !== "invest" || investPane === "agent");
  const activeKey = visible && binding ? binding.key : null;
  const [panels, setPanels] = useState<MountedPanel[]>([]);
  const hiddenRef = useRef<HTMLDivElement | null>(null);
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  useLayoutEffect(() => {
    setAgentHiddenHost(hiddenRef.current);
    return () => setAgentHiddenHost(null);
  }, []);

  useLayoutEffect(() => {
    setActiveAgentPanel(activeKey);
  }, [activeKey]);

  // Mount the visible scope's panel (once), and refresh its binding when the
  // scope's data changes (a renamed project / a retitled material of the same
  // identity must not remount the panel).
  useEffect(() => {
    if (!binding || !visible) return;
    const el = panelContainer(binding.key, binding.kind);
    setPanels((prev) => {
      const at = prev.findIndex((p) => p.key === binding.key);
      if (at < 0) return [...prev, { key: binding.key, binding, el, activity: false }];
      if (prev[at].binding === binding) return prev;
      const next = prev.slice();
      next[at] = { ...next[at], binding };
      return next;
    });
  }, [binding, visible]);

  // One stable reporter per panel: the panel re-runs its activity effect on
  // every turn state change, so its callback identity must not churn.
  const reporters = useRef(new Map<string, (active: boolean) => void>());
  const reporterFor = useCallback((key: string) => {
    let report = reporters.current.get(key);
    if (!report) {
      report = (activity: boolean) => {
        setPanels((prev) => {
          const at = prev.findIndex((p) => p.key === key);
          if (at < 0 || prev[at].activity === activity) return prev;
          const next = prev.slice();
          next[at] = { ...next[at], activity };
          return next;
        });
      };
      reporters.current.set(key, report);
    }
    return report;
  }, []);

  // An idle background panel is disposable; a busy one is not. The delay
  // keeps a quick switch (A → B → A) from throwing away the composer state.
  useEffect(() => {
    const stale = panels.some((p) => p.key !== activeKey && !p.activity);
    if (!stale) return;
    const timer = setTimeout(() => {
      setPanels((prev) => prev.filter((p) => p.key === activeKeyRef.current || p.activity));
    }, IDLE_PANEL_GRACE_MS);
    return () => clearTimeout(timer);
  }, [panels, activeKey]);

  const portals: ReactNode[] = panels.map((panel) =>
    createPortal(
      <AgentPanel
        key={panel.key}
        binding={panel.binding}
        active={panel.key === activeKey}
        onActivity={reporterFor(panel.key)}
      />,
      panel.el,
      panel.key,
    ),
  );

  return (
    <>
      <div className="agent-host-hidden" ref={hiddenRef} aria-hidden="true" />
      {portals}
    </>
  );
}
