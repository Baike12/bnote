use super::*;

fn provider_with(models: Vec<ModelEntry>) -> ProviderEntry {
    ProviderEntry {
        id: "p".into(),
        name: "P".into(),
        protocol: "openai".into(),
        base_url: "https://example.test/v1".into(),
        api_key: "k".into(),
        models,
    }
}

fn model(id: &str, levels: Vec<(&str, Value)>, default: &str) -> ModelEntry {
    ModelEntry {
        id: id.into(),
        name: id.into(),
        thinking: levels
            .into_iter()
            .map(|(id, patch)| ThinkingLevel {
                id: id.into(),
                patch,
            })
            .collect(),
        default_thinking: default.into(),
        ..Default::default()
    }
}

#[test]
fn merge_patch_merges_objects_deletes_on_null_and_replaces_scalars() {
    let mut body = json!({
        "model": "m",
        "thinking": {"type": "enabled", "budget_tokens": 1024},
    });
    merge_patch(
        &mut body,
        &json!({"thinking": {"budget_tokens": 8192}, "reasoning_effort": "high"}),
    );
    assert_eq!(body["thinking"]["type"], "enabled");
    assert_eq!(body["thinking"]["budget_tokens"], 8192);
    assert_eq!(body["reasoning_effort"], "high");

    merge_patch(&mut body, &json!({"thinking": null, "model": null}));
    assert!(body.get("thinking").is_none());
    assert!(body.get("model").is_none());

    // A non-object patch replaces the value it lands on (RFC 7396).
    merge_patch(&mut body, &json!({"reasoning_effort": "low"}));
    assert_eq!(body["reasoning_effort"], "low");
    // A non-object target becomes an object first.
    let mut scalar = json!("x");
    merge_patch(&mut scalar, &json!({"a": 1}));
    assert_eq!(scalar, json!({"a": 1}));
}

#[test]
fn resolve_walks_provider_and_model_and_keeps_the_requested_level() {
    let providers = vec![provider_with(vec![model(
        "m",
        vec![
            ("off", json!({"thinking": {"type": "disabled"}})),
            ("high", json!({"thinking": {"type": "enabled"}})),
        ],
        "high",
    )])];
    let resolved = resolve(
        &providers,
        &ModelSelection {
            provider_id: "p".into(),
            model_id: "m".into(),
            thinking: "high".into(),
        },
    )
    .unwrap();
    assert_eq!(resolved.model, "m");
    assert_eq!(resolved.thinking_level, "high");
    assert_eq!(resolved.patch["thinking"]["type"], "enabled");
    assert_eq!(resolved.off_patch["thinking"]["type"], "disabled");
}

#[test]
fn an_unknown_or_empty_level_falls_back_to_the_default_then_the_highest() {
    let providers = vec![provider_with(vec![model(
        "m",
        vec![
            ("off", json!({})),
            ("medium", json!({"a": 1})),
            ("max", json!({"b": 2})),
        ],
        "medium",
    )])];
    let pick = |level: &str| {
        resolve(
            &providers,
            &ModelSelection {
                provider_id: "p".into(),
                model_id: "m".into(),
                thinking: level.into(),
            },
        )
        .unwrap()
        .thinking_level
    };
    assert_eq!(pick(""), "medium");
    assert_eq!(pick("bogus"), "medium");

    // No default declared: normalize points it at the highest level.
    let mut providers = vec![provider_with(vec![model(
        "m",
        vec![("low", json!({})), ("high", json!({}))],
        "",
    )])];
    let mut default = None;
    normalize(&mut providers, &mut default);
    assert_eq!(providers[0].models[0].default_thinking, "high");
    let resolved = resolve(
        &providers,
        &ModelSelection {
            provider_id: "p".into(),
            model_id: "m".into(),
            thinking: "".into(),
        },
    )
    .unwrap();
    assert_eq!(resolved.thinking_level, "high");
}

#[test]
fn a_missing_selection_reports_the_id_the_user_configured() {
    let providers = vec![provider_with(vec![model(
        "m",
        vec![("high", json!({}))],
        "high",
    )])];
    let err = resolve(
        &providers,
        &ModelSelection {
            provider_id: "nope".into(),
            model_id: "m".into(),
            thinking: "high".into(),
        },
    )
    .unwrap_err();
    assert!(err.contains("nope"), "{err}");
    let err = resolve(
        &providers,
        &ModelSelection {
            provider_id: "p".into(),
            model_id: "nope".into(),
            thinking: "high".into(),
        },
    )
    .unwrap_err();
    assert!(err.contains("nope"), "{err}");
}

/// Two providers with the same id make `resolve` and both pickers hit the
/// first one, so the second can never be selected. The settings page derives
/// ids from the list length, which repeats after a delete.
#[test]
fn normalize_makes_provider_ids_unique() {
    let mut providers = vec![
        ProviderEntry {
            id: "provider-2".into(),
            name: "".into(),
            protocol: "anthropic".into(),
            base_url: "".into(),
            api_key: "a".into(),
            models: vec![ModelEntry::default()],
        },
        ProviderEntry {
            id: "provider-2".into(),
            name: "".into(),
            protocol: "anthropic".into(),
            base_url: "".into(),
            api_key: "b".into(),
            models: vec![ModelEntry::default()],
        },
        ProviderEntry {
            id: "provider-2".into(),
            name: "".into(),
            protocol: "anthropic".into(),
            base_url: "".into(),
            api_key: "c".into(),
            models: vec![ModelEntry::default()],
        },
    ];
    let mut default = None;
    normalize(&mut providers, &mut default);
    let ids: Vec<&str> = providers.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["provider-2", "provider-2-2", "provider-2-3"]);
    // And selecting the third provider's model resolves to the third key.
    let third = providers[2].models[0].id.clone();
    let selection = ModelSelection {
        provider_id: "provider-2-3".into(),
        model_id: third,
        thinking: providers[2].models[0].default_thinking.clone(),
    };
    assert_eq!(resolve(&providers, &selection).unwrap().api_key, "c");
}

#[test]
fn normalize_seeds_missing_fields_and_points_the_default_at_a_real_model() {
    let mut providers = vec![ProviderEntry {
        id: "  ".into(),
        name: "".into(),
        protocol: "bogus".into(),
        base_url: "https://example.test".into(),
        api_key: "k".into(),
        models: vec![ModelEntry::default()],
    }];
    let mut default = Some(ModelSelection {
        provider_id: "gone".into(),
        model_id: "gone".into(),
        thinking: "".into(),
    });
    normalize(&mut providers, &mut default);
    assert_eq!(providers[0].id, "provider-1");
    assert_eq!(providers[0].name, "provider-1");
    assert_eq!(providers[0].protocol, "anthropic");
    let model = &providers[0].models[0];
    assert_eq!(model.id, "provider-1-model-1");
    assert_eq!(model.context_window, 128_000);
    assert_eq!(model.max_tokens, 8_192);
    assert!(!model.thinking.is_empty());
    assert!(!model.default_thinking.is_empty());
    let default = default.unwrap();
    assert!(resolve(&providers, &default).is_ok());
}

#[test]
fn anthropic_levels_scale_the_budget_and_off_deletes_the_field() {
    let levels = default_levels("anthropic", "claude-sonnet-5", "", 8192);
    let by_id = |id: &str| levels.iter().find(|l| l.id == id).unwrap().patch.clone();
    assert_eq!(by_id("high")["thinking"]["budget_tokens"], 4096);
    assert!(by_id("max")["thinking"]["budget_tokens"].as_u64().unwrap() > 4096);
    assert!(by_id(LEVEL_OFF)["thinking"].is_null());
}

/// Anthropic rejects a request whose `thinking.budget_tokens` is not smaller
/// than `max_tokens`; the body carries the model's `max_tokens` verbatim, so
/// every seeded level has to stay under it — the default model included.
#[test]
fn every_anthropic_budget_stays_below_the_reply_ceiling() {
    for max_tokens in [1024u32, 2048, 8192, 16_384, 64_000] {
        let levels = default_levels("anthropic", "claude-sonnet-5", "", max_tokens);
        for level in levels.iter().filter(|l| l.id != LEVEL_OFF) {
            let budget = level.patch["thinking"]["budget_tokens"]
                .as_u64()
                .unwrap_or(0);
            assert!(
                budget < max_tokens as u64,
                "level {} asked for budget {} with max_tokens {}",
                level.id,
                budget,
                max_tokens
            );
            assert!(budget > 0, "level {} sent a zero budget", level.id);
        }
    }
}

#[test]
fn openai_levels_follow_the_gateway_vocabulary() {
    let patch = |levels: Vec<ThinkingLevel>, id: &str| {
        levels.into_iter().find(|l| l.id == id).unwrap().patch
    };
    let glm = default_levels("openai", "glm-5.3", "", 8192);
    assert_eq!(patch(glm.clone(), "high")["thinking"]["type"], "enabled");
    assert_eq!(patch(glm, LEVEL_OFF)["thinking"]["type"], "disabled");

    let qwen = default_levels("openai", "qwen3.5", "", 8192);
    assert_eq!(patch(qwen.clone(), "low")["enable_thinking"], true);
    assert_eq!(patch(qwen, LEVEL_OFF)["enable_thinking"], false);

    let ollama = default_levels("openai", "llama4", "http://ollama.local/v1", 8192);
    assert_eq!(patch(ollama.clone(), "medium")["think"], true);
    assert_eq!(patch(ollama, LEVEL_OFF)["think"], false);

    let deepseek = default_levels("openai", "deepseek-chat", "https://api.deepseek.com", 8192);
    assert_eq!(
        patch(deepseek.clone(), "high")["thinking"]["type"],
        "enabled"
    );
    assert_eq!(patch(deepseek, LEVEL_OFF)["thinking"]["type"], "disabled");

    let gpt = default_levels("openai", "gpt-5", "", 8192);
    assert_eq!(patch(gpt.clone(), "high")["reasoning_effort"], "high");
    assert_eq!(patch(gpt.clone(), "max")["reasoning_effort"], "high");
    assert!(patch(gpt, LEVEL_OFF).as_object().unwrap().is_empty());

    // An unknown compatible gateway sends nothing; the user maps a field.
    let other = default_levels("openai", "custom-model", "", 8192);
    assert!(patch(other, "high").as_object().unwrap().is_empty());
}

#[test]
fn the_snapshot_keeps_the_legacy_shape_and_adds_the_level() {
    let providers = vec![provider_with(vec![model(
        "m",
        vec![("high", json!({"thinking": {"type": "enabled"}}))],
        "high",
    )])];
    let resolved = resolve(
        &providers,
        &ModelSelection {
            provider_id: "p".into(),
            model_id: "m".into(),
            thinking: "high".into(),
        },
    )
    .unwrap();
    let snapshot = resolved.snapshot();
    assert_eq!(snapshot.provider, "openai");
    assert_eq!(snapshot.model, "m");
    assert_eq!(snapshot.thinking, "high");
    assert_eq!(snapshot.provider_id, "p");
    assert_eq!(snapshot.model_id, "m");
}
