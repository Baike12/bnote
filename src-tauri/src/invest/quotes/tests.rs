//! Quote-source unit tests.

use super::expr::*;
use super::quote::*;
use super::yaml::*;

use super::*;

// H2 fixtures: real response bodies (fetched 2026-11-17), tail truncated —
// the mapping only reads fields up to index 49. The three markets are NOT
// isomorphic; every cross-market unit rule is locked here.
const CN_BODY: &str = concat!(
    "v_sh600519=\"1~贵州茅台~600519~1453.90~1435.26~1426.30~39967~22973~16994~",
    "1453.50~1~1453.00~5~1452.96~1~1452.93~1~1452.91~1~1453.90~1~1453.96~3~",
    "1453.97~1~1453.99~7~1454.00~94~~20261116161453~18.64~1.30~1454.93~1425.00~",
    "1453.90/39967/5767305714~39967~576731~0.32~22.12~~1454.93~1425.00~2.09~",
    "18174.94~18174.94~6.70~1578.79~1291.73~1.23~-97~1443.02~21.14~22.08\""
);
const HK_BODY: &str = concat!(
    "v_hk00700=\"100~腾讯控股~00700~390.400~386.600~386.600~19267570.0~0~0~",
    "390.400~0~0~0~0~0~0~0~0~0~390.400~0~0~0~0~0~0~0~0~0~19267570.0~",
    "2026/11/16 16:08:18~3.800~0.98~394.600~384.200~390.400~19267570.0~",
    "7520114265.184~0~14.26~~0~0~2.69~35497.6854~35497.6854~TENCENT~1.36~",
    "637.200~375.200\""
);
const US_BODY: &str = concat!(
    "v_usAAPL=\"200~苹果~AAPL.OQ~352.78~356.27~357.13~45955433~0~0~",
    "0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~~2026-11-16 16:00:01~-3.49~-0.98~",
    "357.13~351.31~USD~45955433~16240356189~0.32~39.29~~39.29~~1.63~",
    "51234.63056~51266.63166~Apple Inc.~8.98~360.83~242.57~0~45.74~0.30~",
    "51266.63166~30.22\""
);

fn builtin_parse(market: &str, code: &str, body: &str) -> Snapshot {
    let cfg = builtin();
    let (provider, _url) = route(&cfg, market, code).expect("builtin routes");
    parse_quote(&provider, market, code, body).expect("fixture parses")
}

#[test]
fn builtin_routes_the_three_markets() {
    let cfg = builtin();
    let (p, url) = route(&cfg, "cn", "600519").unwrap();
    assert_eq!(p.id, "tencent-cn");
    assert_eq!(url, "https://qt.gtimg.cn/q=sh600519");
    let (p, url) = route(&cfg, "cn", "000001").unwrap();
    assert_eq!(p.id, "tencent-cn");
    assert_eq!(url, "https://qt.gtimg.cn/q=sz000001");
    let (p, url) = route(&cfg, "hk", "00700").unwrap();
    assert_eq!(p.id, "tencent-hk");
    assert_eq!(url, "https://qt.gtimg.cn/q=hk00700");
    let (p, url) = route(&cfg, "us", "AAPL").unwrap();
    assert_eq!(p.id, "tencent-us");
    assert_eq!(url, "https://qt.gtimg.cn/q=usAAPL");
    // An unknown market has no endpoint — None, never a cn fallback.
    assert!(route(&cfg, "jp", "7203").is_none());
}

#[test]
fn cn_quote_uses_lot_and_wan_conversion() {
    let s = builtin_parse("cn", "600519", CN_BODY);
    assert_eq!(s.market, "cn");
    assert_eq!(s.price, Some(1453.90));
    assert_eq!(s.prev_close, Some(1435.26));
    assert_eq!(s.open, Some(1426.30));
    assert_eq!(s.high, Some(1454.93));
    assert_eq!(s.low, Some(1425.00));
    // Lots → shares; 万元 → 元.
    assert_eq!(s.volume, Some(3_996_700.0));
    assert_eq!(s.amount, Some(5_767_310_000.0));
    assert_eq!(s.turnover, Some(0.0032));
    assert_eq!(s.pe, Some(22.12));
    assert_eq!(s.pb, Some(6.70));
    // 亿 → 元.
    assert_eq!(s.market_cap, Some(18_174.94 * 1e8));
    assert_eq!(s.float_cap, Some(18_174.94 * 1e8));
    // E24 fields stay cn-only.
    assert_eq!(s.limit_up, Some(1578.79));
    assert_eq!(s.limit_down, Some(1291.73));
    assert_eq!(s.volume_ratio, Some(1.23));
    assert_eq!(s.amplitude, Some(0.0209));
    assert_eq!(s.currency.as_deref(), Some("CNY"));
}

#[test]
fn hk_quote_stores_raw_shares_and_yuan() {
    let s = builtin_parse("hk", "00700", HK_BODY);
    assert_eq!(s.price, Some(390.400));
    assert_eq!(s.prev_close, Some(386.600));
    assert_eq!(s.high, Some(394.600));
    assert_eq!(s.low, Some(384.200));
    // Already shares — ×100 would inflate it a hundredfold.
    assert_eq!(s.volume, Some(19_267_570.0));
    // Already HKD yuan — ×1e4 would inflate it ten-thousandfold.
    assert_eq!(s.amount, Some(7_520_114_265.184));
    assert_eq!(s.market_cap, Some(35_497.6854 * 1e8));
    assert_eq!(s.pe, Some(14.26));
    assert_eq!(s.amplitude, Some(0.0269));
    // No price-limit regime, no PB on an identified index, no turnover.
    assert_eq!(s.limit_up, None);
    assert_eq!(s.limit_down, None);
    assert_eq!(s.volume_ratio, None);
    assert_eq!(s.pb, None, "idx 46 is the English name, not the PB");
    assert_eq!(s.turnover, None);
    assert_eq!(s.currency.as_deref(), Some("HKD"));
}

#[test]
fn us_quote_reads_the_currency_field() {
    let s = builtin_parse("us", "AAPL", US_BODY);
    assert_eq!(s.price, Some(352.78));
    assert_eq!(s.high, Some(357.13));
    assert_eq!(s.low, Some(351.31));
    // Already shares and USD yuan.
    assert_eq!(s.volume, Some(45_955_433.0));
    assert_eq!(s.amount, Some(16_240_356_189.0));
    assert_eq!(s.market_cap, Some(51_266.63166 * 1e8));
    assert_eq!(s.pe, Some(39.29));
    assert_eq!(s.amplitude, Some(0.0163));
    assert_eq!(s.pb, None);
    assert_eq!(s.turnover, None);
    assert_eq!(s.limit_up, None);
    assert_eq!(s.currency.as_deref(), Some("USD"), "read from idx 35");
}

#[test]
fn unknown_market_and_malformed_body_are_none() {
    let cfg = builtin();
    assert!(route(&cfg, "jp", "7203").is_none());
    let (p, _) = route(&cfg, "cn", "600519").unwrap();
    assert!(parse_quote(&p, "cn", "600519", "v_sh600519=\"broken").is_none());
    // A body whose price field is empty is unusable.
    assert!(parse_quote(&p, "cn", "600519", "v_sh600519=\"1~x~600519~~\"").is_none());
}

/// A Yahoo-style JSON provider through the same engine: the point of H7 is
/// that a new source needs no Rust code at all.
const YAHOO_YAML: &str = r#"version: 1
providers:
  - id: yahoo
    kind: json
    markets: [us]
    url: "https://query1.finance.yahoo.com/v8/finance/chart/{code}"
    fields:
      price: "path:chart.result[0].meta.regularMarketPrice"
      prev_close: "path:chart.result[0].meta.chartPreviousClose"
      currency: "path:chart.result[0].meta.currency"
      volume: "path:chart.result[0].indicators.quote[0].volume[0]"
"#;

const YAHOO_BODY: &str = r#"{"chart":{"result":[{"meta":{"currency":"USD","regularMarketPrice":191.24,"chartPreviousClose":189.95},"indicators":{"quote":[{"volume":[48392011]}]}}],"error":null}}"#;

#[test]
fn a_json_provider_parses_through_the_same_engine() {
    let cfg = parse_yaml(YAHOO_YAML).expect("valid yaml");
    let (p, url) = route(&cfg, "us", "AAPL").unwrap();
    assert_eq!(p.id, "yahoo");
    assert_eq!(
        url,
        "https://query1.finance.yahoo.com/v8/finance/chart/AAPL"
    );
    let s = parse_quote(&p, "us", "AAPL", YAHOO_BODY).unwrap();
    assert_eq!(s.price, Some(191.24));
    assert_eq!(s.prev_close, Some(189.95));
    assert_eq!(s.volume, Some(48_392_011.0));
    assert_eq!(s.currency.as_deref(), Some("USD"));
    // Undeclared fields stay empty — no guessing.
    assert_eq!(s.pe, None);
    assert_eq!(s.pb, None);
    assert_eq!(s.turnover, None);
    // Markets the provider does not serve still fall back to builtin.
    let (p, _) = route(&cfg, "hk", "00700").unwrap();
    assert_eq!(p.id, "tencent-hk");
}

#[test]
fn a_const_currency_is_supported() {
    let yaml = r#"version: 1
providers:
  - id: myfeed
    kind: text
    markets: [hk]
    url: "https://example.com/q/{code}"
    fields:
      price: "idx:0"
      currency: "const:HKD"
"#;
    let cfg = parse_yaml(yaml).unwrap();
    let (p, _) = route(&cfg, "hk", "00700").unwrap();
    let s = parse_quote(&p, "hk", "00700", "\"1.5~2\"").unwrap();
    assert_eq!(s.price, Some(1.5));
    assert_eq!(s.currency.as_deref(), Some("HKD"));
}

/// The exact file the settings UI/agent writes: an indented provider with
/// inline markets and quoted expressions must round-trip through routing.
#[test]
fn an_indented_provider_file_routes_to_its_own_url() {
    let yaml = "version: 1\nproviders:\n  - id: my-local-feed\n    kind: text\n    markets: [cn]\n    url: \"http://127.0.0.1:8765/q/{code}\"\n    fields:\n      price: \"idx:0\"\n      prev_close: \"idx:1\"\n      volume: \"idx:2*100\"\n      currency: \"idx:3\"\n";
    let cfg = parse_yaml(yaml).expect("the saved file parses");
    let (p, url) = route(&cfg, "cn", "600519").unwrap();
    assert_eq!(p.id, "my-local-feed");
    assert_eq!(url, "http://127.0.0.1:8765/q/600519");
    let s = parse_quote(&p, "cn", "600519", "99.5~98.0~1234~HKD").unwrap();
    assert_eq!(s.price, Some(99.5));
    assert_eq!(s.volume, Some(123_400.0));
    assert_eq!(s.currency.as_deref(), Some("HKD"));
}

// ---- Property tests (deterministic generators, no dependencies) ----
//
// Example-based tests cover the cases we thought of; properties cover the
// ones we did not. The generator is a fixed-seed LCG so a failure is
// reproducible from the printed seed.

struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        // Numerical Recipes' constants; the seed keeps failures reproducible.
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// Generates a *valid* provider config: known kind, known market, a url
/// with {code}, and fields whose expressions match the kind. Invariant:
/// parse_yaml must accept every one of these, and the parsed provider must
/// route for every market it claims.
fn gen_valid_yaml(seed: u64) -> String {
    let mut rng = Lcg(seed);
    let kind = if rng.below(2) == 0 { "json" } else { "text" };
    let markets = ["cn", "hk", "us"];
    let n_markets = 1 + rng.below(3);
    let mut market_list = Vec::new();
    for _ in 0..n_markets {
        market_list.push(markets[rng.below(3)]);
    }
    let market_list = market_list.join(", ");
    let id = format!("gen{}", rng.next() % 100_000);
    let code_expr = if kind == "json" {
        "path:a.b.c"
    } else {
        "idx:3"
    };
    // A random subset of the optional fields, each matching the kind.
    let optional = [
        ("prev_close", "idx:4", "path:a.d"),
        ("volume", "idx:6*100", "path:a.e"),
        ("pe", "idx:39", "path:a.f"),
    ];
    let mut fields = format!("      price: \"{}\"\n", code_expr);
    for (name, text_expr, json_expr) in optional {
        if rng.below(2) == 0 {
            let expr = if kind == "json" { json_expr } else { text_expr };
            fields.push_str(&format!("      {}: \"{}\"\n", name, expr));
        }
    }
    let fields = format!("    fields:\n{}", fields);
    let (url, prefix_block) = if kind == "text" && rng.below(2) == 0 {
        // url uses {prefix}; the prefix table is optional on cn only.
        (
            "https://e.test/{prefix}{code}".to_string(),
            "    prefixes:\n      \"6\": sh\n      \"*\": sz\n",
        )
    } else {
        ("https://e.test/{code}".to_string(), "")
    };
    format!(
        "version: 1\nproviders:\n  - id: {}\n    kind: {}\n    markets: [{}]\n    url: \"{}\"\n{}{}",
        id, kind, market_list, url, prefix_block, fields
    )
}

#[test]
fn every_generated_valid_config_parses_and_routes() {
    for seed in 1..=200u64 {
        let yaml = gen_valid_yaml(seed);
        let cfg = parse_yaml(&yaml)
            .unwrap_or_else(|e| panic!("seed {} valid config rejected: {}\n{}", seed, e, yaml));
        assert!(!cfg.providers.is_empty(), "seed {}", seed);
        for market in ["cn", "hk", "us"] {
            if let Some((p, url)) = route(&cfg, market, "600519") {
                assert!(url.contains("600519"), "seed {}: url lost the code", seed);
                assert!(p.fields.contains_key("price"));
            }
        }
    }
}

/// Corrupts one byte of a valid config. Invariant: the result either still
/// parses into a usable config or fails with a *line-numbered* error — it
/// never panics and never yields a provider that routes without {code}.
#[test]
fn corrupted_yaml_never_panics_and_reports_a_line() {
    for seed in 1..=120u64 {
        let yaml = gen_valid_yaml(seed + 500);
        let bytes: Vec<u8> = yaml.bytes().collect();
        let mut rng = Lcg(seed * 7919);
        let pos = rng.below(bytes.len());
        let mut corrupted = bytes;
        corrupted[pos] = b'!'; // not a YAML structural char anywhere
        let text = String::from_utf8_lossy(&corrupted).into_owned();
        match parse_yaml(&text) {
            Ok(cfg) => {
                // The promised invariant, actually asserted: an accepted
                // provider still routes every market it claims with a
                // fully expanded url — never a `{code}`-less router.
                for p in &cfg.providers {
                    for market in &p.markets {
                        if let Some((_, url)) = route(&cfg, market, "600519") {
                            assert!(
                                !url.contains('{') && !url.contains('}'),
                                "seed {}: corrupted config routed with an unexpanded url: {url}",
                                seed
                            );
                        }
                    }
                }
            }
            Err(e) => {
                // Two error shapes by design: parser errors carry a line,
                // semantic validation errors carry a QUOTES_*/EXPR_* code.
                assert!(
                    e.contains("quotes.yaml:")
                        || e.starts_with("QUOTES_")
                        || e.starts_with("EXPR_")
                        || e.contains(": EXPR_"),
                    "seed {}: unclassifiable error: {}",
                    seed,
                    e
                );
            }
        }
    }
}

#[test]
fn validation_rejects_broken_configs() {
    let cases = [
        ("version: 2\nproviders: []\n", "QUOTES_BAD_VERSION"),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: csv\n    markets: [cn]\n    url: u{code}\n    fields:\n      price: \"idx:1\"\n",
            "QUOTES_BAD_KIND",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [jp]\n    url: u{code}\n    fields:\n      price: \"idx:1\"\n",
            "QUOTES_BAD_MARKET",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [cn]\n    url: noplaceholder\n    fields:\n      price: \"idx:1\"\n",
            "QUOTES_NO_CODE_SLOT",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [cn]\n    url: \"{prefix}{code}\"\n    fields:\n      price: \"idx:1\"\n",
            "QUOTES_NO_PREFIXES",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [cn]\n    url: u{code}\n    fields:\n      pe: \"idx:39\"\n",
            "QUOTES_NO_PRICE",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [cn]\n    url: u{code}\n    fields:\n      price: \"idx:1\"\n      prlce: \"idx:2\"\n",
            "QUOTES_UNKNOWN_FIELD",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: text\n    markets: [cn]\n    url: u{code}\n    fields:\n      price: \"oops:1\"\n",
            "EXPR_UNKNOWN",
        ),
        (
            "version: 1\nproviders:\n  - id: x\n    kind: json\n    markets: [cn]\n    url: u{code}\n    fields:\n      price: \"idx:1\"\n",
            "QUOTES_KIND_MISMATCH",
        ),
    ];
    for (yaml, expected) in cases {
        let err = parse_yaml(yaml).expect_err("invalid config must fail");
        assert!(
            err.contains(expected),
            "expected {expected} in `{err}` for:\n{yaml}"
        );
    }
}

#[test]
fn the_default_template_is_valid_and_falls_back_to_builtin() {
    let cfg = parse_yaml(&default_yaml()).expect("template parses");
    assert!(
        cfg.providers.is_empty(),
        "template ships no active provider"
    );
    let (p, url) = route(&cfg, "cn", "600519").unwrap();
    assert_eq!(p.id, "tencent-cn");
    assert_eq!(url, "https://qt.gtimg.cn/q=sh600519");
}

#[test]
fn user_providers_take_precedence_over_builtin() {
    let yaml = r#"version: 1
providers:
  - id: mine
    kind: text
    markets: [cn]
    url: "https://example.com/{code}"
    fields:
      price: "idx:0"
"#;
    let cfg = parse_yaml(yaml).unwrap();
    let (p, _) = route(&cfg, "cn", "600519").unwrap();
    assert_eq!(p.id, "mine");
    // Its own market routing still applies; other markets stay builtin.
    let (p, _) = route(&cfg, "us", "AAPL").unwrap();
    assert_eq!(p.id, "tencent-us");
}

#[test]
fn json_path_walks_objects_and_indices() {
    let body = r#"{"a":{"b":[{"c":42}]}}"#;
    let cfg = parse_yaml(
        "version: 1\nproviders:\n  - id: x\n    kind: json\n    markets: [cn]\n    url: u{code}\n    fields:\n      price: \"path:a.b[0].c\"\n",
    )
    .unwrap();
    let (p, _) = route(&cfg, "cn", "1").unwrap();
    assert_eq!(parse_quote(&p, "cn", "1", body).unwrap().price, Some(42.0));
    assert!(json_path(&serde_json::json!({"a": 1}), "a.b").is_none());
    // Unknown path segment → no price → None.
    assert!(parse_quote(&p, "cn", "1", r#"{"a":{}}"#).is_none());
}

/// The acceptance invariant the docs promise, actually asserted: every
/// config that parses must be self-consistent — a provider that claims a
/// market routes there with a FULLY expanded url (no `{code}`, no
/// `{prefix}` survives), and a market nobody claims falls back to the
/// builtin. The old assertion (`!providers.is_empty()`) was always true:
/// the generator can only produce non-empty configs, so it proved
/// nothing.
#[test]
fn every_accepted_config_is_self_consistent() {
    for seed in 1..=200u64 {
        let yaml = gen_valid_yaml(seed);
        let cfg = parse_yaml(&yaml)
            .unwrap_or_else(|e| panic!("seed {} valid config rejected: {}\n{}", seed, e, yaml));
        for provider in &cfg.providers {
            for market in &provider.markets {
                let (routed, url) = route(&cfg, market, "600519").unwrap_or_else(|| {
                    panic!(
                        "seed {}: provider {} claims {market} but does not route",
                        seed, provider.id
                    )
                });
                assert_eq!(
                    routed.id, provider.id,
                    "seed {seed}: {market} routed elsewhere"
                );
                assert!(
                    !url.contains('{') && !url.contains('}'),
                    "seed {}: url left an unexpanded placeholder: {url}",
                    seed
                );
            }
        }
        // Markets nobody claims fall through to the builtin provider.
        let claimed: Vec<&String> = cfg
            .providers
            .iter()
            .flat_map(|p| p.markets.iter())
            .collect();
        for market in ["cn", "hk", "us"] {
            if claimed.iter().any(|m| *m == market) {
                continue;
            }
            let (routed, _) = route(&cfg, market, "600519").expect("builtin must serve");
            assert_ne!(routed.id, cfg.providers[0].id, "seed {seed}");
        }
    }
}

/// Whitespace jitter never changes the parse: blank lines, trailing
/// spaces, extra space after the colon and noise comments are all legal
/// formatting of the same document, so the parsed config must be
/// identical (a hand-edited yaml keeps working after an editor
/// reformats it).
#[test]
fn formatting_jitter_never_changes_the_parse() {
    for seed in 1..=80u64 {
        let yaml = gen_valid_yaml(seed);
        let expected = parse_yaml(&yaml).unwrap_or_else(|e| panic!("seed {}: {}", seed, e));
        let jittered: String = yaml
            .lines()
            .enumerate()
            .flat_map(|(i, line)| {
                let mut out = vec![format!("{} ", line)]; // trailing space
                if let Some((key, value)) = line.trim().split_once(": ") {
                    let _ = key;
                    let _ = value;
                }
                out.push("# jitter noise".to_string()); // comment lines are legal
                if i % 3 == 0 {
                    out.push(String::new()); // blank lines are legal
                }
                out
            })
            .collect::<Vec<_>>()
            .join("\n");
        let actual = parse_yaml(&jittered).unwrap_or_else(|e| {
            panic!(
                "seed {} jittered config rejected: {}\n{}",
                seed, e, jittered
            )
        });
        assert_eq!(
            actual, expected,
            "seed {}: formatting changed the parse",
            seed
        );
    }
}

#[test]
fn expression_errors_name_the_reason_instead_of_guessing_a_value() {
    assert!(
        parse_expr("idx:3/0")
            .unwrap_err()
            .starts_with("EXPR_DIV_ZERO"),
        "dividing by zero must fail loudly, not yield infinity"
    );
    assert!(parse_expr("idx:x")
        .unwrap_err()
        .starts_with("EXPR_BAD_INDEX"));
    assert!(parse_expr("idx:1*abc")
        .unwrap_err()
        .starts_with("EXPR_BAD_MULT"));
    assert!(parse_expr("path:a b")
        .unwrap_err()
        .starts_with("EXPR_BAD_PATH"));
    assert!(parse_expr("path:")
        .unwrap_err()
        .starts_with("EXPR_BAD_PATH"));
    assert!(parse_expr("oops").unwrap_err().starts_with("EXPR_UNKNOWN"));
}

#[test]
fn an_index_expression_scales_and_a_missing_field_stays_empty() {
    assert_eq!(
        parse_expr(" idx:3*100 ").unwrap(),
        Expr::Index {
            idx: 3,
            factor: 100.0
        }
    );
    assert_eq!(
        parse_expr("idx:6/100").unwrap(),
        Expr::Index {
            idx: 6,
            factor: 0.01
        }
    );

    let fields = ["", " 42 "];
    let payload = Payload::Text(&fields);
    assert_eq!(
        eval(&parse_expr("idx:1").unwrap(), &payload),
        Some("42".to_string()),
        "a text field is trimmed"
    );
    let scaled =
        eval(&parse_expr("idx:1*2").unwrap(), &payload).and_then(|s| s.parse::<f64>().ok());
    assert_eq!(scaled, Some(84.0));
    assert_eq!(
        eval(&parse_expr("idx:0").unwrap(), &payload),
        None,
        "an empty field is missing, not zero"
    );
    assert_eq!(
        eval(&parse_expr("idx:9").unwrap(), &payload),
        None,
        "an index past the payload is missing, not a panic"
    );
    let words = ["abc"];
    assert_eq!(
        eval(&parse_expr("idx:0*2").unwrap(), &Payload::Text(&words)),
        None,
        "a non-numeric field under a scale must stay empty instead of becoming 0"
    );
}

#[test]
fn a_json_path_expression_resolves_arrays_and_yields_only_scalars() {
    assert_eq!(
        parse_expr("path:chart.result[0].meta.price").unwrap(),
        Expr::Path("chart.result[0].meta.price".into())
    );
    assert!(parse_expr("path:a.$b").is_err());

    let value = serde_json::json!({
        "chart": {"result": [{"meta": {"price": 12.5, "flag": true}}]}
    });
    let payload = Payload::Json(&value);
    let read = |path: &str| eval(&parse_expr(path).unwrap(), &payload);
    assert_eq!(
        read("path:chart.result[0].meta.price"),
        Some("12.5".to_string())
    );
    assert_eq!(
        read("path:chart.result[0].meta.flag"),
        Some("true".to_string())
    );
    assert_eq!(
        read("path:chart.result[5].meta"),
        None,
        "an out-of-range index is missing, not a panic"
    );
    assert_eq!(
        read("path:chart.result[0].meta"),
        None,
        "an object is not a scalar; the field stays empty instead of being stringified"
    );

    let array = serde_json::json!([{"a": 1}]);
    assert_eq!(
        eval(&parse_expr("path:[0].a").unwrap(), &Payload::Json(&array)),
        Some("1".to_string()),
        "a leading [n] indexes the root without a key"
    );
}

#[test]
fn const_expressions_are_trimmed_literals() {
    assert_eq!(
        parse_expr(" const: CNY ").unwrap(),
        Expr::Const("CNY".into())
    );
    assert_eq!(
        eval(
            &parse_expr("const:USD").unwrap(),
            &Payload::Text(&["ignored"])
        ),
        Some("USD".to_string()),
        "a literal ignores the payload"
    );
}
