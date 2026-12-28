//! Newline-delimited JSON-RPC 2.0 over the child process's stdin/stdout.
//!
//! One `longbridge serve` process is kept alive and reused (it authenticates
//! once and holds a single market WebSocket). Requests are correlated by `id`
//! because the server may answer out of order; notifications without an `id`
//! (quote pushes) are ignored. The method whitelist is enforced here, at the
//! single point every request crosses, so a write/trading method can never
//! leave the app even if a caller asks for it.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

/// Read-only subset of the `longbridge serve` method surface: every quote
/// data getter, `api.get`, and the account read methods (balance and stock
/// positions). Order writes, cancellations, watchlist-group mutations and
/// shutdown are absent on purpose.
const READ_ONLY_METHODS: &[&str] = &[
    "initialize",
    "api.get",
    "quote.quote",
    "quote.depth",
    "quote.brokers",
    "quote.participants",
    "quote.trades",
    "quote.intraday",
    "quote.candlesticks",
    "quote.history_candlesticks_by_date",
    "quote.history_candlesticks_by_offset",
    "quote.option_chain_expiry_date_list",
    "quote.option_chain_info_by_date",
    "quote.option_quote",
    "quote.warrant_quote",
    "quote.warrant_list",
    "quote.warrant_issuers",
    "quote.trading_days",
    "quote.trading_session",
    "quote.market_temperature",
    "quote.history_market_temperature",
    "quote.watchlist",
    "quote.security_list",
    "quote.static_info",
    "quote.calc_indexes",
    "quote.capital_flow",
    "quote.capital_distribution",
    "quote.subscriptions",
    "quote.us_crypto_overview",
    "trade.account_balance",
    "trade.stock_positions",
];

/// Whether a Longbridge serve method is a read the invest mode may send.
pub fn is_read_only_method(method: &str) -> bool {
    READ_ONLY_METHODS.contains(&method)
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

pub struct LongbridgeClient {
    /// Held so dropping the client kills the child (`kill_on_drop`).
    _child: AsyncMutex<Child>,
    stdin: AsyncMutex<tokio::process::ChildStdin>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    alive: AtomicBool,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl LongbridgeClient {
    /// Spawns `binary serve`.
    pub async fn spawn_serve(binary: &Path) -> Result<Arc<Self>, String> {
        Self::spawn(&binary.to_string_lossy(), &["serve"]).await
    }

    /// Spawns an arbitrary program as the transport (tests drive it with `sh`).
    pub async fn spawn(program: &str, args: &[&str]) -> Result<Arc<Self>, String> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|e| format!("LONGBRIDGE_UNAVAILABLE: cannot start {program}: {e}"))?;
        let Some(stdin) = child.stdin.take() else {
            return Err("LONGBRIDGE_UNAVAILABLE: serve stdin is unavailable".into());
        };
        let Some(stdout) = child.stdout.take() else {
            return Err("LONGBRIDGE_UNAVAILABLE: serve stdout is unavailable".into());
        };
        let stderr = child.stderr.take();
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let client = Arc::new(Self {
            _child: AsyncMutex::new(child),
            stdin: AsyncMutex::new(stdin),
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            alive: AtomicBool::new(true),
            stderr_tail: stderr_tail.clone(),
        });
        if let Some(stderr) = stderr {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let line = line.trim().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    let mut guard = match tail.lock() {
                        Ok(guard) => guard,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    while guard.len() >= 6 {
                        guard.pop_front();
                    }
                    guard.push_back(line);
                }
            });
        }
        {
            let weak = Arc::downgrade(&client);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                loop {
                    match lines.next_line().await {
                        Ok(Some(line)) => {
                            let Some(client) = weak.upgrade() else { break };
                            client.handle_line(&line);
                        }
                        _ => {
                            // Let the stderr reader capture the exit cause first.
                            tokio::time::sleep(Duration::from_millis(30)).await;
                            if let Some(client) = weak.upgrade() {
                                client.mark_dead();
                            }
                            break;
                        }
                    }
                }
            });
        }
        Ok(client)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Sends a read-only request and waits for the response carrying its `id`.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.request_with_timeout(method, params, REQUEST_TIMEOUT)
            .await
    }

    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        if !is_read_only_method(method) {
            return Err(format!(
                "LONGBRIDGE_READONLY: method {method} is not in the read-only whitelist; refused"
            ));
        }
        if !self.is_alive() {
            return Err(self.dead_error());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = match self.pending.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            pending.insert(id, tx);
        }
        let line = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
        .to_string();
        let write = {
            let mut stdin = self.stdin.lock().await;
            async {
                stdin.write_all(line.as_bytes()).await?;
                stdin.write_all(b"\n").await?;
                stdin.flush().await?;
                Ok::<(), std::io::Error>(())
            }
            .await
        };
        if let Err(err) = write {
            self.remove_pending(id);
            self.mark_dead();
            return Err(format!(
                "LONGBRIDGE_UNAVAILABLE: failed to write to longbridge serve: {err}"
            ));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(_)) => Err(self.dead_error()),
            Err(_) => {
                self.remove_pending(id);
                Err(format!(
                    "LONGBRIDGE_TIMEOUT: {method} did not respond within {} seconds",
                    timeout.as_secs_f32()
                ))
            }
        }
    }

    fn remove_pending(&self, id: u64) {
        let mut pending = match self.pending.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        pending.remove(&id);
    }

    fn handle_line(&self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return;
        };
        // Notifications (quote pushes) carry no `id`; the push stream is not
        // wired into the request/response path yet.
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            return;
        };
        let sender = {
            let mut pending = match self.pending.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            pending.remove(&id)
        };
        let Some(sender) = sender else { return };
        let outcome = if let Some(result) = message.get("result") {
            Ok(result.clone())
        } else {
            let message = message
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("unknown error");
            Err(format!("LONGBRIDGE_RPC_FAILED: {message}"))
        };
        let _ = sender.send(outcome);
    }

    fn mark_dead(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let err = self.dead_error();
        let drained: Vec<_> = {
            let mut pending = match self.pending.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            pending.drain().map(|(_, tx)| tx).collect()
        };
        for tx in drained {
            let _ = tx.send(Err(err.clone()));
        }
    }

    /// The error for a dead process, naming the login state when the CLI's
    /// stderr said authentication failed.
    fn dead_error(&self) -> String {
        let tail = self
            .stderr_tail
            .lock()
            .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join(" | "))
            .unwrap_or_default();
        let lower = tail.to_lowercase();
        if lower.contains("authentication failed")
            || lower.contains("not authenticated")
            || lower.contains("auth login")
        {
            return "LONGBRIDGE_AUTH_REQUIRED: the Longbridge CLI is not logged in or the login expired; run longbridge auth login in a terminal and retry"
                .to_string();
        }
        if tail.is_empty() {
            return "LONGBRIDGE_UNAVAILABLE: longbridge serve exited".to_string();
        }
        let brief: String = tail.chars().take(240).collect();
        format!("LONGBRIDGE_UNAVAILABLE: longbridge serve exited ({brief})")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_only_whitelist_blocks_trading_and_writes() {
        for allowed in [
            "initialize",
            "api.get",
            "quote.quote",
            "quote.candlesticks",
            "quote.static_info",
            "quote.calc_indexes",
            "quote.capital_distribution",
            "quote.watchlist",
            "trade.account_balance",
            "trade.stock_positions",
        ] {
            assert!(is_read_only_method(allowed), "{allowed} should be allowed");
        }
        for blocked in [
            "trade.submit_order",
            "trade.cancel_order",
            "trade.replace_order",
            "trade.today_orders",
            "trade.history_orders",
            "trade.cash_flow",
            "api.post",
            "quote.create_watchlist_group",
            "quote.update_watchlist_group",
            "quote.delete_watchlist_group",
            "quote.subscribe",
            "shutdown",
        ] {
            assert!(!is_read_only_method(blocked), "{blocked} must be blocked");
        }
    }

    #[tokio::test]
    async fn round_trip_reads_the_correlated_result() {
        // Read the request line, answer with the fixed id the client assigned first.
        let script = r#"read line; printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'"#;
        let client = LongbridgeClient::spawn("sh", &["-c", script])
            .await
            .expect("spawn stub");
        let out = client
            .request("quote.quote", json!({"symbols": ["NVDA.US"]}))
            .await
            .expect("result");
        assert_eq!(out["ok"], true);
    }

    #[tokio::test]
    async fn pending_requests_resolve_by_id_not_arrival_order() {
        let client = LongbridgeClient::spawn("sh", &["-c", "sleep 5"])
            .await
            .expect("spawn stub");
        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        {
            let mut pending = client.pending.lock().expect("pending");
            pending.insert(11, tx1);
            pending.insert(12, tx2);
        }
        client.handle_line(r#"{"jsonrpc":"2.0","id":12,"result":{"n":2}}"#);
        client.handle_line(r#"{"jsonrpc":"2.0","id":11,"result":{"n":1}}"#);
        client.handle_line(r#"{"jsonrpc":"2.0","method":"quote.updated","params":{}}"#);
        assert_eq!(rx1.await.expect("rx1").expect("ok1")["n"], 1);
        assert_eq!(rx2.await.expect("rx2").expect("ok2")["n"], 2);
    }

    #[tokio::test]
    async fn rpc_errors_carry_the_server_message() {
        let client = LongbridgeClient::spawn("sh", &["-c", "sleep 5"])
            .await
            .expect("spawn stub");
        let (tx, rx) = oneshot::channel();
        client.pending.lock().expect("pending").insert(5, tx);
        client
            .handle_line(r#"{"jsonrpc":"2.0","id":5,"error":{"code":400,"message":"bad symbol"}}"#);
        let err = rx.await.expect("rx").expect_err("error");
        assert!(err.starts_with("LONGBRIDGE_RPC_FAILED"), "{err}");
        assert!(err.contains("bad symbol"), "{err}");
    }

    #[tokio::test]
    async fn blocked_methods_never_reach_the_process() {
        let client = LongbridgeClient::spawn("sh", &["-c", "sleep 5"])
            .await
            .expect("spawn stub");
        let err = client
            .request("trade.submit_order", json!({}))
            .await
            .expect_err("blocked");
        assert!(err.starts_with("LONGBRIDGE_READONLY"), "{err}");
    }

    #[tokio::test]
    async fn a_silent_server_times_out() {
        let client = LongbridgeClient::spawn("sh", &["-c", "sleep 5"])
            .await
            .expect("spawn stub");
        let err = client
            .request_with_timeout("quote.quote", json!({}), Duration::from_millis(100))
            .await
            .expect_err("timeout");
        assert!(err.starts_with("LONGBRIDGE_TIMEOUT"), "{err}");
    }

    #[tokio::test]
    async fn a_failure_exit_with_auth_message_maps_to_auth_required() {
        let script = r#"echo 'Authentication failed: no token' >&2; exit 1"#;
        let client = LongbridgeClient::spawn("sh", &["-c", script])
            .await
            .expect("spawn stub");
        let mut died = false;
        for _ in 0..200 {
            if !client.is_alive() {
                died = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(died, "process exit must mark the client dead");
        assert!(
            client.dead_error().starts_with("LONGBRIDGE_AUTH_REQUIRED"),
            "{}",
            client.dead_error()
        );
        let err = client
            .request("quote.quote", json!({}))
            .await
            .expect_err("dead");
        assert!(err.starts_with("LONGBRIDGE_AUTH_REQUIRED"), "{err}");
    }
}
