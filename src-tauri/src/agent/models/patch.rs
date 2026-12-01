use super::*;

/// RFC 7396 merge patch: objects merge key by key, `null` deletes a key, every
/// other value replaces.
pub fn merge_patch(target: &mut Value, patch: &Value) {
    let Some(patch_obj) = patch.as_object() else {
        // RFC 7396 replaces the target with a non-object patch. A level's own
        // patch is always an object (`normalize` guarantees it), so this arm
        // only matters for a scalar nested inside one.
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = json!({});
    }
    let Some(target_obj) = target.as_object_mut() else {
        return;
    };
    for (key, value) in patch_obj {
        if value.is_null() {
            target_obj.remove(key);
            continue;
        }
        let slot = target_obj.entry(key.clone()).or_insert(Value::Null);
        merge_patch(slot, value);
    }
}

/// The patch of `level`, falling back to the model's default level and then to
/// the highest one; `{}` when the model declares no levels at all.
fn patch_for(model: &ModelEntry, level: &str) -> (String, Value) {
    let pick = |id: &str| model.thinking.iter().find(|l| l.id == id);
    let chosen = pick(level)
        .or_else(|| pick(model.default_thinking.trim()))
        .or_else(|| model.thinking.last());
    match chosen {
        Some(l) => (l.id.clone(), l.patch.clone()),
        None => (level.to_string(), json!({})),
    }
}

fn off_patch(model: &ModelEntry) -> Value {
    model
        .thinking
        .iter()
        .find(|l| l.id == LEVEL_OFF)
        .map(|l| l.patch.clone())
        .unwrap_or_else(|| json!({}))
}

/// Resolves a selection against the catalog. Every failure names the id the
/// user configured, because that is what the settings page has to correct.
pub fn resolve(
    providers: &[ProviderEntry],
    selection: &ModelSelection,
) -> Result<ResolvedModel, String> {
    let provider = providers
        .iter()
        .find(|p| p.id == selection.provider_id)
        .ok_or_else(|| format!("MODEL_NOT_FOUND: 供应商 {} 不存在", selection.provider_id))?;
    let model = provider
        .models
        .iter()
        .find(|m| m.id == selection.model_id)
        .ok_or_else(|| {
            format!(
                "MODEL_NOT_FOUND: 供应商 {} 下没有模型 {}",
                provider.id, selection.model_id
            )
        })?;
    let (thinking_level, patch) = patch_for(model, selection.thinking.trim());
    Ok(ResolvedModel {
        provider_id: provider.id.clone(),
        provider_name: provider.name.clone(),
        model_id: model.id.clone(),
        model_name: if model.name.trim().is_empty() {
            model.id.clone()
        } else {
            model.name.clone()
        },
        protocol: provider.protocol.clone(),
        base_url: provider.base_url.clone(),
        api_key: provider.api_key.clone(),
        model: model.id.clone(),
        max_tokens: model.max_tokens,
        context_window: model.context_window,
        vision: model.vision,
        thinking_level,
        off_patch: off_patch(model),
        patch,
    })
}

/// The selection a fresh session picks when the caller gave none.
pub fn default_selection(providers: &[ProviderEntry]) -> Option<ModelSelection> {
    let provider = providers.first()?;
    let model = provider.models.first()?;
    Some(ModelSelection {
        provider_id: provider.id.clone(),
        model_id: model.id.clone(),
        thinking: model.default_thinking.clone(),
    })
}

/// A selection that names `model_id`, preferring `preferred` (the parent
/// session's provider) and falling back to the first provider that lists it.
/// `None` = no provider knows the id, so it can only be a raw override.
pub fn selection_for_model(
    providers: &[ProviderEntry],
    preferred: &str,
    model_id: &str,
    thinking: &str,
) -> Option<ModelSelection> {
    let has_model = |provider: &ProviderEntry| provider.models.iter().any(|m| m.id == model_id);
    let provider = providers
        .iter()
        .find(|p| p.id == preferred && has_model(p))
        .or_else(|| providers.iter().find(|p| has_model(p)))?;
    Some(ModelSelection {
        provider_id: provider.id.clone(),
        model_id: model_id.to_string(),
        thinking: thinking.to_string(),
    })
}
