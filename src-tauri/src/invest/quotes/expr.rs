//! The two value-expression forms (`idx:N`, `path:a.b[0]`).

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    /// Text-mode field by `~`-separated index, scaled by `factor`.
    Index { idx: usize, factor: f64 },
    /// Json-mode dot path (`a.b[0].c`).
    Path(String),
    /// A literal value.
    Const(String),
}

/// Parses one `idx:N[*mult|/div]` / `path:...` / `const:...` expression.
pub fn parse_expr(raw: &str) -> Result<Expr, String> {
    let s = raw.trim();
    if let Some(rest) = s.strip_prefix("idx:") {
        let (num, factor) = match rest.split_once('*') {
            Some((n, m)) => (n, parse_factor(m)?),
            None => match rest.split_once('/') {
                Some((n, d)) => {
                    let d: f64 = parse_factor(d)?;
                    if d == 0.0 {
                        return Err(format!("EXPR_DIV_ZERO: {raw}"));
                    }
                    (n, 1.0 / d)
                }
                None => (rest, 1.0),
            },
        };
        let idx: usize = num
            .trim()
            .parse()
            .map_err(|_| format!("EXPR_BAD_INDEX: {raw}"))?;
        return Ok(Expr::Index { idx, factor });
    }
    if let Some(path) = s.strip_prefix("path:") {
        let path = path.trim();
        if path.is_empty()
            || !path
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._[]-".contains(c))
        {
            return Err(format!("EXPR_BAD_PATH: {raw}"));
        }
        return Ok(Expr::Path(path.to_string()));
    }
    if let Some(c) = s.strip_prefix("const:") {
        return Ok(Expr::Const(c.trim().to_string()));
    }
    Err(format!(
        "EXPR_UNKNOWN: {raw} (expected idx:N, idx:N*mult, idx:N/div, path:... or const:...)"
    ))
}

pub(super) fn parse_factor(s: &str) -> Result<f64, String> {
    s.trim()
        .parse::<f64>()
        .map_err(|_| format!("EXPR_BAD_MULT: {s}"))
}

pub(super) enum Payload<'a> {
    Text(&'a [&'a str]),
    Json(&'a serde_json::Value),
}

pub(super) fn eval(expr: &Expr, payload: &Payload<'_>) -> Option<String> {
    match expr {
        Expr::Const(v) => Some(v.clone()),
        Expr::Index { idx, factor } => match payload {
            Payload::Text(fields) => {
                let raw = fields.get(*idx)?.trim();
                if raw.is_empty() {
                    return None;
                }
                if (*factor - 1.0).abs() < f64::EPSILON {
                    Some(raw.to_string())
                } else {
                    let v: f64 = raw.parse().ok()?;
                    Some((v * factor).to_string())
                }
            }
            Payload::Json(_) => None,
        },
        Expr::Path(path) => match payload {
            Payload::Json(value) => json_path(value, path).map(scalar_to_string).flatten(),
            Payload::Text(_) => None,
        },
    }
}

/// `a.b[0].c` on a serde_json Value. A missing segment is None (the field
/// stays empty — honest by construction).
pub(super) fn json_path<'a>(
    value: &'a serde_json::Value,
    path: &str,
) -> Option<&'a serde_json::Value> {
    let mut current = value;
    for segment in path.split('.') {
        let mut rest = segment;
        // A leading [n] indexes the current value without a key.
        loop {
            if let Some(stripped) = rest.strip_prefix('[') {
                let (num, after) = stripped.split_once(']')?;
                let idx: usize = num.trim().parse().ok()?;
                current = current.get(idx)?;
                rest = after;
                continue;
            }
            break;
        }
        if rest.is_empty() {
            continue;
        }
        let (name, indexes) = match rest.split_once('[') {
            Some((name, indexes)) => (name, Some(indexes)),
            None => (rest, None),
        };
        current = current.get(name)?;
        if let Some(indexes) = indexes {
            let mut tail = indexes;
            loop {
                let (num, after) = tail.split_once(']')?;
                let idx: usize = num.trim().parse().ok()?;
                current = current.get(idx)?;
                if let Some(more) = after.strip_prefix('[') {
                    tail = more;
                } else if after.is_empty() {
                    break;
                } else {
                    return None;
                }
            }
        }
    }
    Some(current)
}

pub(super) fn scalar_to_string(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Built-in providers (Tencent) — same engine, no second parser
// ---------------------------------------------------------------------------
