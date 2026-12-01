//! H7: the pluggable quote-source spec (`<vault>/.bnote/invest/quotes.yaml`).
//!
//! Adding a source is one YAML entry — no code, no build step:
//!
//! ```yaml
//! version: 1
//! providers:
//!   - id: yahoo
//!     kind: json                      # json = 点路径取值 | text = 分隔符文本按索引
//!     markets: [cn, hk, us]
//!     url: "https://query1.finance.yahoo.com/v8/finance/chart/{code}"
//!     fields:
//!       price: "path:chart.result[0].meta.regularMarketPrice"
//!       prev_close: "path:chart.result[0].meta.chartPreviousClose"
//!       currency: "path:chart.result[0].meta.currency"
//! ```
//!
//! Two value expressions only, so no expression engine is involved:
//! - `idx:N` (text mode) with an optional `*mult` / `/div` unit scale,
//! - `path:a.b[0].c` (json mode, dot path + numeric indices),
//! - `const:X` for a literal (e.g. a fixed currency).
//!
//! The built-in Tencent source is expressed through the SAME engine (three
//! provider entries, one per market) — there is no second parser. An unknown
//! field or a bad expression fails validation at save time, never at refresh
//! time.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::invest::model::Snapshot;

/// Every field a provider may map (the `Snapshot` keys plus `currency`).
pub const KNOWN_FIELDS: &[&str] = &[
    "price",
    "prev_close",
    "open",
    "high",
    "low",
    "volume",
    "amount",
    "turnover",
    "pe",
    "pb",
    "market_cap",
    "float_cap",
    "limit_up",
    "limit_down",
    "amplitude",
    "volume_ratio",
    "currency",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuoteProvider {
    pub id: String,
    /// `json` | `text`
    pub kind: String,
    /// Markets this provider serves (`cn` / `hk` / `us`).
    pub markets: Vec<String>,
    /// `{code}` is required; `{prefix}` expands through `prefixes`.
    pub url: String,
    /// First character of the code → exchange prefix (`"6"` → `sh`, `"*"` →
    /// fallback). Only meaningful when the url references `{prefix}`.
    #[serde(default)]
    pub prefixes: BTreeMap<String, String>,
    /// Snapshot field → value expression.
    #[serde(default)]
    pub fields: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotesConfig {
    pub version: i64,
    #[serde(default)]
    pub providers: Vec<QuoteProvider>,
}

impl QuotesConfig {
    fn empty() -> Self {
        Self {
            version: 1,
            providers: Vec::new(),
        }
    }
}

mod expr;
mod quote;
#[cfg(test)]
mod tests;
mod yaml;

pub use expr::{parse_expr, Expr};
pub use quote::*;
pub use yaml::*;
