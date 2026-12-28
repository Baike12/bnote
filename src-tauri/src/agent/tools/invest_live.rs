//! Longbridge-backed invest tools: the on-demand live quote and the explicit
//! sync into the local database. The research tools stay local-only; these two
//! are the session's only network paths and they share the read-only serve
//! client (no trading methods exist in the whitelist).

use serde_json::{json, Value};

use super::invest::{render, string_arg};
use super::ToolContext;
use crate::invest::db::{self, Db};
use crate::invest::research::{self, Answer};

/// Whether `name` is one of the Longbridge-backed invest tools.
pub(super) fn is_live_tool(name: &str) -> bool {
    matches!(
        name,
        "invest_live_quote" | "invest_longbridge_sync" | "invest_longbridge_account"
    )
}

pub(super) async fn run(
    ctx: &ToolContext,
    db: &Db,
    default_scope: Option<&str>,
    name: &str,
    input: &Value,
) -> Result<String, String> {
    match name {
        "invest_live_quote" => {
            let target = resolve_symbol(db, default_scope, input)?;
            let service = ctx.longbridge.as_ref().ok_or_else(|| {
                "LONGBRIDGE_UNAVAILABLE: this invest session has no Longbridge source".to_string()
            })?;
            let quote =
                crate::invest::longbridge::live_quote(service, &target.market, &target.code)
                    .await?;
            let as_of = Some(quote.fetched_at_text.clone());
            let mut data = serde_json::to_value(&quote)
                .map_err(|e| format!("JSON_FAILED: live_quote: {e}"))?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("scope".into(), json!(target.scope.clone()));
                obj.insert("name".into(), json!(target.name.clone()));
                obj.insert(
                    "units".into(),
                    json!(format!(
                        "prices are in {}; the live quote carries its fetch time and is never written into historical daily bars; backtests and forecast settlement still use local daily bars",
                        quote.currency
                    )),
                );
            }
            render(
                ctx,
                name,
                Answer {
                    label: target.label,
                    as_of,
                    source: research::SOURCE_LONGBRIDGE_LIVE,
                    data,
                },
            )
        }
        "invest_longbridge_sync" => {
            let target = resolve_symbol(db, default_scope, input)?;
            let service = ctx.longbridge.as_ref().ok_or_else(|| {
                "LONGBRIDGE_UNAVAILABLE: this invest session has no Longbridge source".to_string()
            })?;
            let summary =
                crate::invest::longbridge::sync_symbol(service, db, &target.market, &target.code)
                    .await?;
            let as_of = Some(summary.fetched_at_text.clone());
            let mut data =
                serde_json::to_value(&summary).map_err(|e| format!("JSON_FAILED: sync: {e}"))?;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("scope".into(), json!(target.scope.clone()));
                obj.insert(
                    "notes".into(),
                    json!([
                        "written to the local database: daily bars and news carry source longbridge, and a new instrument was added to the instrument list; read the refreshed data with the local research tools from now on",
                        "errors lists the parts that failed; a failed part never clears existing data"
                    ]),
                );
            }
            render(
                ctx,
                name,
                Answer {
                    label: target.label,
                    as_of,
                    source: research::SOURCE_LONGBRIDGE,
                    data,
                },
            )
        }
        "invest_longbridge_account" => {
            let service = ctx.longbridge.as_ref().ok_or_else(|| {
                "LONGBRIDGE_UNAVAILABLE: this invest session has no Longbridge source".to_string()
            })?;
            let refresh = input
                .get("refresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let account = crate::invest::longbridge::fetch_account(service, refresh).await?;
            let watchlist = crate::invest::longbridge::fetch_watchlist(service).await?;
            let as_of = Some(account.fetched_at_text.clone());
            let data = json!({
                "account": account,
                "watchlist_groups": watchlist,
                "notes": [
                    "values are in each position's own currency; nothing converts across currencies",
                    "account data is live (fetched_at_text) and is not part of the local historical series",
                    "read-only: orders and watchlist edits are never sent"
                ]
            });
            render(
                ctx,
                name,
                Answer {
                    label: "Longbridge account".to_string(),
                    as_of,
                    source: research::SOURCE_LONGBRIDGE_ACCOUNT,
                    data,
                },
            )
        }
        other => Err(format!("unknown longbridge tool: {other}")),
    }
}

/// The target of a Longbridge call: explicit `market` + `code` (for a symbol
/// not yet in the local database), else the scope's stock.
struct SymbolTarget {
    market: String,
    code: String,
    scope: String,
    name: String,
    label: String,
}

fn resolve_symbol(
    db: &Db,
    default_scope: Option<&str>,
    input: &Value,
) -> Result<SymbolTarget, String> {
    let market = string_arg(input, "market")?;
    let code = string_arg(input, "code")?;
    match (market, code) {
        (Some(market), Some(code)) => {
            let market = crate::invest::longbridge::symbol::normalize_market(&market)?.to_string();
            let name = db::with_conn(db, |conn| {
                let inst = crate::invest::instruments::get(conn, &market, &code)?;
                Ok(inst.map(|i| i.name).unwrap_or_default())
            })?;
            let label = if name.trim().is_empty() || name == code {
                code.clone()
            } else {
                format!("{name}({code})")
            };
            Ok(SymbolTarget {
                scope: format!("stock:{code}"),
                market,
                code,
                name,
                label,
            })
        }
        (None, None) => {
            let scope = string_arg(input, "scope")?;
            let target = db::with_conn(db, |conn| {
                research::target_for(conn, default_scope, scope.as_deref())
            })?;
            if target.kind != research::TargetKind::Stock {
                return Err(format!(
                    "NO_SERIES: scope {} is not a stock, and Longbridge data covers stocks only; pass a stock:<code> scope, or provide both market and code",
                    target.scope
                ));
            }
            let label = target.label();
            Ok(SymbolTarget {
                market: target.market,
                code: target.code,
                scope: target.scope,
                name: target.name,
                label,
            })
        }
        _ => Err("INVALID_INPUT: market and code must be provided together".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::cancel::Abort;
    use crate::agent::file_state::FileStateCache;
    use crate::agent::jobs::JobRegistry;
    use crate::agent::shell::ShellCwd;
    use crate::agent::tools::invest::execute;
    use crate::invest::evidence::{EvidenceStore, SharedEvidence};
    use crate::invest::model::Instrument;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::{Arc, Mutex, RwLock};

    fn invest_ctx(db_handle: Db, with_source: bool) -> ToolContext {
        let evidence: SharedEvidence = Arc::new(Mutex::new(EvidenceStore::new()));
        ToolContext {
            vault: None,
            data_dir: std::env::temp_dir(),
            study_content: Arc::new(RwLock::new(None)),
            abort: Abort::new(),
            app: None,
            preview_seq: AtomicU64::new(0),
            workdir: None,
            shell: Arc::new(ShellCwd::new()),
            jobs: JobRegistry::memory(),
            terminals: None,
            read_paths: Mutex::new(Vec::new()),
            files: Arc::new(FileStateCache::new()),
            vision: AtomicBool::new(false),
            extra_roots: Vec::new(),
            invest_scope: Some("stock:600519".to_string()),
            invest_db: Some(db_handle),
            invest_evidence: Some(evidence),
            longbridge: with_source
                .then(|| Arc::new(crate::invest::longbridge::LongbridgeService::default())),
            computer_use: None,
        }
    }

    #[tokio::test]
    async fn explicit_symbols_are_validated_and_the_source_is_required() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        db::migrate(&conn).expect("migrate");
        let db: Db = Arc::new(Mutex::new(Some(conn)));
        let ctx = invest_ctx(db, false);

        // Explicit market + code resolves a symbol absent from the local
        // library; without a Longbridge handle the tool names the missing source.
        let out = execute(
            &ctx,
            "invest_live_quote",
            &json!({"market": "us", "code": "NVDA"}),
        )
        .await;
        assert!(!out.ok);
        assert!(
            out.text.starts_with("LONGBRIDGE_UNAVAILABLE"),
            "{}",
            out.text
        );

        let out = execute(
            &ctx,
            "invest_longbridge_sync",
            &json!({"market": "jp", "code": "7203"}),
        )
        .await;
        assert!(!out.ok);
        assert!(out.text.starts_with("INVALID_MARKET"), "{}", out.text);

        let out = execute(&ctx, "invest_live_quote", &json!({"market": "us"})).await;
        assert!(!out.ok);
        assert!(out.text.starts_with("INVALID_INPUT"), "{}", out.text);
    }

    #[tokio::test]
    async fn a_non_stock_scope_is_refused_by_the_symbol_resolver() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        db::migrate(&conn).expect("migrate");
        let db: Db = Arc::new(Mutex::new(Some(conn)));
        let ctx = invest_ctx(db, true);
        let out = execute(&ctx, "invest_live_quote", &json!({"scope": "market"})).await;
        assert!(!out.ok);
        assert!(out.text.starts_with("NO_SERIES"), "{}", out.text);
    }

    #[test]
    fn explicit_symbol_uses_the_instrument_name_when_present() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        db::migrate(&conn).expect("migrate");
        crate::invest::instruments::upsert(
            &conn,
            &Instrument {
                code: "NVDA".into(),
                market: "us".into(),
                name: "英伟达".into(),
                industry: String::new(),
                sector_code: None,
                sector_sub: None,
                kind: "stock".into(),
                note: String::new(),
                watch: false,
            },
        )
        .expect("seed instrument");
        let db: Db = Arc::new(Mutex::new(Some(conn)));
        let target = resolve_symbol(
            &db,
            Some("stock:600519"),
            &json!({"market": "US", "code": "NVDA"}),
        )
        .expect("target");
        assert_eq!(target.market, "us");
        assert_eq!(target.code, "NVDA");
        assert_eq!(target.scope, "stock:NVDA");
        assert_eq!(target.label, "英伟达(NVDA)");
    }
}
