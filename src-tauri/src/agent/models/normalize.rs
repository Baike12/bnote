use super::*;

/// Narrows a list of providers to one consistent catalog: unique non-empty
/// ids, valid protocols, a context window / output ceiling always set, at
/// least one thinking level per model and a default level inside that list.
pub fn normalize(providers: &mut Vec<ProviderEntry>, default: &mut Option<ModelSelection>) {
    // Provider ids are what a selection, a subagent override and a session
    // snapshot name; a duplicate makes every lookup (`resolve`, both pickers)
    // hit the first one, so the second provider can never be selected. The
    // settings page generates ids from a length that can repeat after a delete,
    // hence the dedupe here rather than only in the editor.
    let mut seen_providers: Vec<String> = Vec::new();
    for (index, provider) in providers.iter_mut().enumerate() {
        provider.id = provider.id.trim().to_string();
        if provider.id.is_empty() {
            provider.id = format!("provider-{}", index + 1);
        }
        if seen_providers.contains(&provider.id) {
            let base = provider.id.clone();
            let mut suffix = 2;
            while seen_providers.contains(&format!("{}-{}", base, suffix)) {
                suffix += 1;
            }
            provider.id = format!("{}-{}", base, suffix);
        }
        seen_providers.push(provider.id.clone());
        if provider.name.trim().is_empty() {
            provider.name = provider.id.clone();
        }
        if provider.protocol != "anthropic" && provider.protocol != "openai" {
            provider.protocol = "anthropic".into();
        }
        provider.base_url = provider.base_url.trim().to_string();
        let (protocol, base_url) = (provider.protocol.clone(), provider.base_url.clone());
        let mut seen: Vec<String> = Vec::new();
        for (model_index, model) in provider.models.iter_mut().enumerate() {
            model.id = model.id.trim().to_string();
            if model.id.is_empty() {
                model.id = format!("{}-model-{}", provider.id, model_index + 1);
            }
            if seen.contains(&model.id) {
                let mut suffix = 2;
                while seen.contains(&format!("{}-{}", model.id, suffix)) {
                    suffix += 1;
                }
                model.id = format!("{}-{}", model.id, suffix);
            }
            seen.push(model.id.clone());
            if model.name.trim().is_empty() {
                model.name = model.id.clone();
            }
            if model.context_window == 0 {
                model.context_window = default_context_window();
            }
            if model.max_tokens == 0 {
                model.max_tokens = default_max_tokens();
            }
            let seeded = default_levels(&protocol, &model.id, &base_url, model.max_tokens);
            model.thinking = normalize_levels(std::mem::take(&mut model.thinking), seeded);
            let ids: Vec<&str> = model.thinking.iter().map(|l| l.id.as_str()).collect();
            if !ids.contains(&model.default_thinking.trim()) {
                model.default_thinking = model
                    .thinking
                    .last()
                    .map(|l| l.id.clone())
                    .unwrap_or_default();
            }
        }
        // A provider without models cannot be selected; keep it configured
        // (the user is mid-edit) but never point a selection at it.
        if provider.models.is_empty() {
            provider.models.push(ModelEntry {
                id: format!("{}-model-1", provider.id),
                thinking: default_levels(
                    &provider.protocol,
                    "",
                    &provider.base_url,
                    default_max_tokens(),
                ),
                ..Default::default()
            });
            if let Some(model) = provider.models.first_mut() {
                model.name = model.id.clone();
                model.default_thinking = model
                    .thinking
                    .last()
                    .map(|l| l.id.clone())
                    .unwrap_or_default();
            }
        }
    }
    if providers.is_empty() {
        *default = None;
        return;
    }
    let valid = default
        .as_ref()
        .map(|selection| resolve(providers, selection).is_ok())
        .unwrap_or(false);
    if !valid {
        *default = default_selection(providers);
    }
}

/// Trims level ids, drops empties and duplicates, and seeds a model that has
/// none with the protocol default (`seeded`).
fn normalize_levels(
    mut levels: Vec<ThinkingLevel>,
    seeded: Vec<ThinkingLevel>,
) -> Vec<ThinkingLevel> {
    for level in levels.iter_mut() {
        level.id = level.id.trim().to_string();
        if !level.patch.is_object() {
            level.patch = json!({});
        }
    }
    levels.retain(|l| !l.id.is_empty());
    let mut seen: Vec<String> = Vec::new();
    levels.retain(|l| {
        if seen.contains(&l.id) {
            false
        } else {
            seen.push(l.id.clone());
            true
        }
    });
    if levels.is_empty() {
        return seeded;
    }
    levels
}
