import type { ModelSelection } from "@/lib/tauri";
import { levelLabel } from "@/components/agent/modelSelection";
import type { CatalogDraft } from "./agentCatalogDraft";
import { SettingsSelect } from "./primitives";

/** A provider/model/level picker (three selects): the default model row and the expanded subagent rows. */
export function SelectionControl({
  draft,
  value,
  onChange,
  inheritLabel,
  className,
}: {
  draft: CatalogDraft;
  value: ModelSelection | null;
  onChange: (value: ModelSelection | null) => void;
  /** When set, the empty provider option means it (inherits the parent session). */
  inheritLabel?: string;
  /** Extra class on the picker (the subagent wrapper widens its selects). */
  className?: string;
}) {
  const provider = draft.providers.find((p) => p.id === value?.provider_id) ?? null;
  const model = provider?.models.find((m) => m.id === value?.model_id) ?? null;
  const levels = model?.thinking ?? [];
  const lastLevel = levels.length > 0 ? (levels[levels.length - 1]?.id ?? "") : "";
  const level = levels.some((l) => l.id === value?.thinking)
    ? (value?.thinking ?? "")
    : model?.default_thinking || lastLevel;
  const pickModel = (providerId: string, modelId: string) => {
    const nextProvider = draft.providers.find((p) => p.id === providerId);
    const nextModel = nextProvider?.models.find((m) => m.id === modelId);
    if (!nextProvider || !nextModel) {
      onChange(null);
      return;
    }
    const thinking = nextModel.thinking.some((l) => l.id === value?.thinking)
      ? (value?.thinking ?? "")
      : nextModel.default_thinking || nextModel.thinking[nextModel.thinking.length - 1]?.id || "";
    onChange({ provider_id: providerId, model_id: modelId, thinking });
  };
  return (
    <span className={className ? `agent-selection ${className}` : "agent-selection"}>
      <SettingsSelect<string>
        value={value?.provider_id ?? ""}
        onChange={(id) => {
          if (!id) {
            onChange(null);
            return;
          }
          const next = draft.providers.find((p) => p.id === id)?.models[0];
          if (next) pickModel(id, next.id);
        }}
      >
        {inheritLabel && <option value="">{inheritLabel}</option>}
        {!inheritLabel && !provider && (
          <option value="" disabled>
            —
          </option>
        )}
        {draft.providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name || p.id || "未命名供应商"}
          </option>
        ))}
      </SettingsSelect>
      <SettingsSelect<string>
        value={value?.model_id ?? ""}
        onChange={(id) => {
          if (value && id) pickModel(value.provider_id, id);
        }}
      >
        {(!provider || !model) && (
          <option value="" disabled>
            —
          </option>
        )}
        {provider?.models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name || m.id || "未命名模型"}
          </option>
        ))}
      </SettingsSelect>
      <SettingsSelect<string>
        value={level}
        onChange={(id) => {
          if (value && id) onChange({ ...value, thinking: id });
        }}
      >
        {(!model || levels.length === 0) && (
          <option value="" disabled>
            —
          </option>
        )}
        {levels.map((l) => (
          <option key={l.id} value={l.id}>
            {levelLabel(l.id)}
          </option>
        ))}
      </SettingsSelect>
    </span>
  );
}
