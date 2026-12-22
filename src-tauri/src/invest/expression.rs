//! Arithmetic over numbers and price series, for the invest agent to compute
//! with instead of working figures out in its head.
//!
//! A small recursive-descent evaluator: numbers, named values, `+ - * / ^`,
//! unary minus, parentheses, lists (`[a / b, c / d]`), indexing (`closes[-1]`
//! counts from the end) and slicing (`closes[-20:]`, as in Python), and a
//! fixed set of functions. Nothing is executed: an expression can only combine
//! the values it is given. Ported from the expression conventions TradingAgents
//! uses (percent changes are in percentage points, `percentile` takes 0..100).

use std::collections::BTreeMap;

/// A number, a list of numbers, or a series of numbers.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Number(f64),
    Series(Vec<f64>),
    List(Vec<f64>),
}

impl Value {
    fn as_series(&self) -> Option<&[f64]> {
        match self {
            Value::Series(values) | Value::List(values) => Some(values),
            Value::Number(_) => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Number(f64),
    Name(String),
    Op(char),
}

/// The value of `expression` over `vars`, or what is wrong with it.
pub fn evaluate(expression: &str, vars: &BTreeMap<String, Value>) -> Result<Value, String> {
    if expression.trim().is_empty() {
        return Err("the expression is empty".to_string());
    }
    let tokens = tokenize(expression)?;
    let mut parser = Parser {
        tokens: &tokens,
        at: 0,
        vars,
    };
    let value = parser.expression()?;
    parser.end()?;
    Ok(value)
}

fn tokenize(text: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|n| n.is_ascii_digit()))
        {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            if i < chars.len() && chars[i] == '.' {
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
            }
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
                let mut j = i + 1;
                if j < chars.len() && (chars[j] == '+' || chars[j] == '-') {
                    j += 1;
                }
                if j < chars.len() && chars[j].is_ascii_digit() {
                    i = j;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            let literal: String = chars[start..i].iter().collect();
            let value: f64 = literal
                .parse()
                .map_err(|_| format!("cannot read the number \"{literal}\""))?;
            tokens.push(Token::Number(value));
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            tokens.push(Token::Name(chars[start..i].iter().collect()));
            continue;
        }
        if "+-*/^()[],:".contains(c) {
            tokens.push(Token::Op(c));
            i += 1;
            continue;
        }
        return Err(format!("unexpected \"{c}\""));
    }
    Ok(tokens)
}

struct Parser<'a> {
    tokens: &'a [Token],
    at: usize,
    vars: &'a BTreeMap<String, Value>,
}

impl Parser<'_> {
    fn end(&self) -> Result<(), String> {
        match self.tokens.get(self.at) {
            Some(token) => Err(format!("unexpected {}", token_text(token))),
            None => Ok(()),
        }
    }

    fn expression(&mut self) -> Result<Value, String> {
        let mut left = self.term()?;
        while self.peek('+') || self.peek('-') {
            let op = self.next_op()?;
            let right = self.term()?;
            let l = scalar(left, op)?;
            let r = scalar(right, op)?;
            let value = if op == '+' { l + r } else { l - r };
            left = Value::Number(finite(value)?);
        }
        Ok(left)
    }

    fn term(&mut self) -> Result<Value, String> {
        let mut left = self.unary()?;
        while self.peek('*') || self.peek('/') {
            let op = self.next_op()?;
            let right = self.unary()?;
            let l = scalar(left, op)?;
            let r = scalar(right, op)?;
            if op == '/' && r == 0.0 {
                return Err("division by zero".to_string());
            }
            let value = if op == '*' { l * r } else { l / r };
            left = Value::Number(finite(value)?);
        }
        Ok(left)
    }

    fn unary(&mut self) -> Result<Value, String> {
        if self.peek('-') {
            self.next_op()?;
            let value = self.unary()?;
            return Ok(Value::Number(finite(-scalar(value, '-')?)?));
        }
        if self.peek('+') {
            self.next_op()?;
            let value = self.unary()?;
            return Ok(Value::Number(finite(scalar(value, '+')?)?));
        }
        self.power()
    }

    fn power(&mut self) -> Result<Value, String> {
        let base = self.postfix()?;
        if !self.peek('^') {
            return Ok(base);
        }
        self.next_op()?;
        let exponent = self.unary()?;
        let value = scalar(base, '^')?.powf(scalar(exponent, '^')?);
        Ok(Value::Number(finite(value)?))
    }

    fn postfix(&mut self) -> Result<Value, String> {
        let mut value = self.primary()?;
        while self.peek('[') {
            self.next_op()?;
            let start = if self.peek(':') {
                None
            } else {
                let parsed = self.expression()?;
                Some(scalar(parsed, "[]")?)
            };
            if !self.peek(':') {
                self.expect(']')?;
                let index = start.ok_or_else(|| "an index is required".to_string())?;
                value = Value::Number(indexed(&value, index)?);
                continue;
            }
            self.next_op()?;
            let end = if self.peek(']') || self.peek(':') {
                None
            } else {
                let parsed = self.expression()?;
                Some(scalar(parsed, "[]")?)
            };
            if self.peek(':') {
                return Err(
                    "a slice takes a start and an end only, such as closes[-20:]; a step is not supported"
                        .to_string(),
                );
            }
            self.expect(']')?;
            value = sliced(&value, start, end)?;
        }
        Ok(value)
    }

    fn primary(&mut self) -> Result<Value, String> {
        let token = self
            .next()
            .cloned()
            .ok_or_else(|| "the end of the expression came too soon".to_string())?;
        match token {
            Token::Number(value) => Ok(Value::Number(finite(value)?)),
            Token::Name(name) => {
                if self.peek('(') {
                    self.next_op()?;
                    let mut args = Vec::new();
                    if !self.peek(')') {
                        loop {
                            args.push(self.expression()?);
                            if !self.peek(',') {
                                break;
                            }
                            self.next_op()?;
                        }
                    }
                    self.expect(')')?;
                    return call(&name, &args).map(Value::Number);
                }
                match self.vars.get(&name) {
                    Some(value) => Ok(value.clone()),
                    None => {
                        let names: Vec<&str> = self.vars.keys().map(String::as_str).collect();
                        let available = if names.is_empty() {
                            String::new()
                        } else {
                            format!("; the values are {}", names.join(", "))
                        };
                        Err(format!("there is no value named {name}{available}"))
                    }
                }
            }
            Token::Op('(') => {
                let value = self.expression()?;
                self.expect(')')?;
                Ok(value)
            }
            Token::Op('[') => {
                let mut items = Vec::new();
                if !self.peek(']') {
                    loop {
                        let item = self.expression()?;
                        match item {
                            Value::Number(number) => items.push(finite(number)?),
                            _ => {
                                return Err(
                                    "a list's items are single numbers, such as [a / b, c / d]; for a series inside one, use sum, mean, last or an index"
                                        .to_string(),
                                )
                            }
                        }
                        if !self.peek(',') {
                            break;
                        }
                        self.next_op()?;
                    }
                }
                self.expect(']')?;
                Ok(Value::List(items))
            }
            other => Err(format!("unexpected {}", token_text(&other))),
        }
    }

    fn peek(&self, op: char) -> bool {
        matches!(self.tokens.get(self.at), Some(Token::Op(found)) if *found == op)
    }

    fn next(&mut self) -> Option<&Token> {
        let token = self.tokens.get(self.at)?;
        self.at += 1;
        Some(token)
    }

    fn next_op(&mut self) -> Result<char, String> {
        match self.next() {
            Some(Token::Op(op)) => Ok(*op),
            Some(other) => Err(format!("expected an operator, found {}", token_text(other))),
            None => Err("the end of the expression came too soon".to_string()),
        }
    }

    fn expect(&mut self, op: char) -> Result<(), String> {
        match self.next() {
            Some(Token::Op(found)) if *found == op => Ok(()),
            Some(other) => Err(format!("expected \"{op}\", found {}", token_text(other))),
            None => Err(format!("expected \"{op}\", the expression ended")),
        }
    }
}

fn token_text(token: &Token) -> String {
    match token {
        Token::Number(value) => format!("\"{value}\""),
        Token::Name(name) => format!("\"{name}\""),
        Token::Op(op) => format!("\"{op}\""),
    }
}

fn scalar(value: Value, op: impl std::fmt::Display) -> Result<f64, String> {
    match value {
        Value::Number(number) => Ok(number),
        other => {
            let len = other.as_series().map(<[f64]>::len).unwrap_or(0);
            Err(format!(
                "a series of {len} values cannot take \"{op}\": use sum, mean, last or an index such as [0]"
            ))
        }
    }
}

fn indexed(value: &Value, index: f64) -> Result<f64, String> {
    let Some(values) = value.as_series() else {
        return Err(format!(
            "{} is one number, not a series to index",
            scalar_of(value)
        ));
    };
    if index.fract() != 0.0 {
        return Err(format!("index {index} is not a whole number"));
    }
    let len = values.len() as i64;
    let mut at = index as i64;
    if at < 0 {
        at += len;
    }
    if at < 0 || at >= len {
        return Err(format!(
            "index {index} is outside the series ({len} values)"
        ));
    }
    values
        .get(at as usize)
        .copied()
        .ok_or_else(|| format!("index {index} is outside the series ({len} values)"))
}

fn sliced(value: &Value, start: Option<f64>, end: Option<f64>) -> Result<Value, String> {
    let Some(values) = value.as_series() else {
        return Err(format!(
            "{} is one number, not a series to slice",
            scalar_of(value)
        ));
    };
    let len = values.len();
    let bound = |bound: Option<f64>| -> Result<usize, String> {
        match bound {
            None => Ok(0),
            Some(number) => {
                if number.fract() != 0.0 {
                    return Err(format!("a slice's bounds are whole numbers, not {number}"));
                }
                let raw = number as i64;
                let at = if raw < 0 { len as i64 + raw } else { raw };
                Ok(at.clamp(0, len as i64) as usize)
            }
        }
    };
    let from = bound(start)?;
    let to = match end {
        None => len,
        Some(number) => bound(Some(number)).map(|at| at.max(from))?,
    };
    if from >= to {
        let label = match (start, end) {
            (Some(a), Some(b)) => format!("[{a}:{b}]"),
            (Some(a), None) => format!("[{a}:]"),
            (None, Some(b)) => format!("[:{b}]"),
            (None, None) => "[:]".to_string(),
        };
        return Err(format!(
            "the slice {label} of the series ({len} values) is empty"
        ));
    }
    Ok(Value::Series(values[from..to].to_vec()))
}

fn scalar_of(value: &Value) -> String {
    match value {
        Value::Number(number) => format!("{number}"),
        _ => "the value".to_string(),
    }
}

fn finite(value: f64) -> Result<f64, String> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err("the result is not a finite number".to_string())
    }
}

fn call(name: &str, args: &[Value]) -> Result<f64, String> {
    let one =
        |name: &str| -> Result<[f64; 1], String> { scalars(name, args, 1, 1).map(|v| [v[0]]) };
    let value = match name {
        "abs" => one(name)?[0].abs(),
        "sqrt" => one(name)?[0].sqrt(),
        "ln" => one(name)?[0].ln(),
        "log" => one(name)?[0].log10(),
        "exp" => one(name)?[0].exp(),
        "round" => {
            let xs = scalars(name, args, 1, 2)?;
            let digits = xs.get(1).copied().unwrap_or(0.0);
            if digits.fract() != 0.0 {
                return Err("round's digits are a whole number".to_string());
            }
            let scale = 10f64.powf(digits.clamp(-12.0, 12.0));
            (xs[0] * scale).round() / scale
        }
        "pct_change" => {
            let xs = scalars(name, args, 2, 2)?;
            if xs[0] == 0.0 {
                return Err("pct_change: division by zero (the first value is 0)".to_string());
            }
            (xs[1] / xs[0] - 1.0) * 100.0
        }
        "min" => flat(name, args)?
            .into_iter()
            .fold(f64::INFINITY, f64::min),
        "max" => flat(name, args)?
            .into_iter()
            .fold(f64::NEG_INFINITY, f64::max),
        "sum" => flat(name, args)?.into_iter().sum(),
        "mean" => {
            let xs = flat(name, args)?;
            xs.iter().sum::<f64>() / xs.len() as f64
        }
        "stdev" => {
            let xs = flat(name, args)?;
            if xs.len() < 2 {
                return Err("stdev needs at least 2 values".to_string());
            }
            sample_variance(&xs)?.sqrt()
        }
        "var" => {
            let xs = flat(name, args)?;
            if xs.len() < 2 {
                return Err("var needs at least 2 values".to_string());
            }
            sample_variance(&xs)?
        }
        "median" => quantile(&flat(name, args)?, 0.5),
        "percentile" => {
            if args.len() < 2 {
                return Err("percentile takes the values and then p, such as percentile(closes, 90)".to_string());
            }
            let p = scalar(args[args.len() - 1].clone(), "percentile")?;
            if !(0.0..=100.0).contains(&p) {
                return Err(format!("percentile: p is from 0 to 100, not {p}"));
            }
            let xs = flat(name, &args[..args.len() - 1])?;
            quantile(&xs, p / 100.0)
        }
        "skew" => {
            let xs = flat(name, args)?;
            let n = xs.len() as f64;
            if xs.len() < 3 {
                return Err("skew needs at least 3 values".to_string());
            }
            (n / ((n - 1.0) * (n - 2.0))) * standardized_sum(&xs, 3.0)?
        }
        "kurt" => {
            let xs = flat(name, args)?;
            let n = xs.len() as f64;
            if xs.len() < 4 {
                return Err("kurt needs at least 4 values".to_string());
            }
            ((n * (n + 1.0)) / ((n - 1.0) * (n - 2.0) * (n - 3.0))) * standardized_sum(&xs, 4.0)?
                - (3.0 * (n - 1.0).powi(2)) / ((n - 2.0) * (n - 3.0))
        }
        "count" => flat(name, args)?.len() as f64,
        "first" => *series(name, args)?
            .first()
            .ok_or_else(|| "first takes one series with values".to_string())?,
        "last" => *series(name, args)?
            .last()
            .ok_or_else(|| "last takes one series with values".to_string())?,
        _ => {
            return Err(format!(
                "there is no function named {name}; there are abs, sqrt, ln, log, exp, round, pct_change, min, max, sum, mean, stdev, var, median, percentile, skew, kurt, count, first, last"
            ))
        }
    };
    finite(value)
}

fn scalars(name: &str, args: &[Value], least: usize, most: usize) -> Result<Vec<f64>, String> {
    if args.len() < least || args.len() > most {
        let count = if least == most {
            format!("{least}")
        } else {
            format!("{least} to {most}")
        };
        return Err(format!("{name} takes {count} values"));
    }
    args.iter()
        .map(|arg| scalar(arg.clone(), name.chars().next().unwrap_or('?')))
        .collect()
}

fn flat(name: &str, args: &[Value]) -> Result<Vec<f64>, String> {
    let mut xs = Vec::new();
    for arg in args {
        match arg {
            Value::Number(number) => xs.push(*number),
            Value::Series(values) | Value::List(values) => xs.extend(values.iter().copied()),
        }
    }
    if xs.is_empty() {
        return Err(format!("{name} needs at least one value"));
    }
    Ok(xs)
}

fn series(name: &str, args: &[Value]) -> Result<Vec<f64>, String> {
    match args {
        [Value::Series(values)] | [Value::List(values)] if !values.is_empty() => Ok(values.clone()),
        _ => Err(format!("{name} takes one series with values")),
    }
}

fn sample_variance(xs: &[f64]) -> Result<f64, String> {
    if xs.len() < 2 {
        return Err("the sample variance needs at least 2 values".to_string());
    }
    let first = xs.first().copied().unwrap_or(0.0);
    if xs.iter().all(|x| *x == first) {
        return Ok(0.0);
    }
    let mean = xs.iter().sum::<f64>() / xs.len() as f64;
    Ok(xs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (xs.len() as f64 - 1.0))
}

fn quantile(xs: &[f64], q: f64) -> f64 {
    let mut sorted = xs.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let at = q * (sorted.len() as f64 - 1.0);
    let below = at.floor().max(0.0) as usize;
    let low = sorted.get(below).copied().unwrap_or(0.0);
    let high = sorted
        .get((below + 1).min(sorted.len().saturating_sub(1)))
        .copied()
        .unwrap_or(low);
    low + (high - low) * (at - below as f64)
}

fn standardized_sum(xs: &[f64], power: f64) -> Result<f64, String> {
    let sd = sample_variance(xs)?.sqrt();
    if sd == 0.0 {
        return Err("the values do not vary, so their shape is not defined".to_string());
    }
    let mean = xs.iter().sum::<f64>() / xs.len() as f64;
    Ok(xs.iter().map(|x| ((x - mean) / sd).powf(power)).sum())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars() -> BTreeMap<String, Value> {
        let mut vars = BTreeMap::new();
        vars.insert(
            "closes".into(),
            Value::Series(vec![10.0, 11.0, 12.0, 13.0, 14.0, 15.0]),
        );
        vars.insert("a".into(), Value::Number(4.0));
        vars.insert("b".into(), Value::Number(2.0));
        vars
    }

    fn number(expr: &str) -> f64 {
        match evaluate(expr, &vars()) {
            Ok(Value::Number(value)) => value,
            other => panic!("expected a number for {expr}, got {other:?}"),
        }
    }

    #[test]
    fn arithmetic_follows_precedence_and_powers() {
        assert_eq!(number("1 + 2 * 3"), 7.0);
        assert_eq!(number("(1 + 2) * 3"), 9.0);
        assert_eq!(number("2 ^ 3 ^ 2"), 512.0);
        assert_eq!(number("-2 ^ 2"), -4.0);
        assert_eq!(number("a / b"), 2.0);
        assert_eq!(number("1e2 + .5"), 100.5);
    }

    #[test]
    fn series_index_and_slice_like_python() {
        assert_eq!(number("closes[-1]"), 15.0);
        assert_eq!(number("closes[0]"), 10.0);
        assert_eq!(number("closes[-1] / closes[-6] - 1"), 0.5);
        assert_eq!(number("mean(closes[-3:])"), 14.0);
        assert_eq!(number("sum(closes[:2])"), 21.0);
        assert_eq!(number("count(closes[1:4])"), 3.0);
        assert_eq!(number("last(closes)"), 15.0);
        assert_eq!(number("first(closes[-2:])"), 14.0);
    }

    #[test]
    fn functions_compute_statistics() {
        assert!((number("pct_change(10, 11)") - 10.0).abs() < 1e-9);
        assert_eq!(number("percentile(closes, 50)"), 12.5);
        assert_eq!(number("median(closes)"), 12.5);
        assert_eq!(number("round(sqrt(a), 3)"), 2.0);
        assert!((number("stdev(closes)") - 1.870_828_958).abs() < 1e-6);
        assert_eq!(number("var([2, 2, 2])"), 0.0);
        assert_eq!(number("max(closes, 100)"), 100.0);
        assert_eq!(number("min(closes[2:], a)"), 4.0);
        assert_eq!(number("round(ln(exp(2)), 6)"), 2.0);
        assert_eq!(number("log(1000)"), 3.0);
    }

    #[test]
    fn list_literals_return_a_list() {
        match evaluate("[a / b, mean(closes)]", &vars()) {
            Ok(Value::List(items)) => assert_eq!(items, vec![2.0, 12.5]),
            other => panic!("expected a list, got {other:?}"),
        }
    }

    #[test]
    fn errors_explain_what_went_wrong() {
        assert!(evaluate("", &vars()).is_err());
        assert!(evaluate("1 / 0", &vars()).is_err());
        assert!(evaluate("closes + 1", &vars()).is_err());
        assert!(evaluate("closes[99]", &vars()).is_err());
        assert!(evaluate("closes[1:1]", &vars()).is_err());
        assert!(evaluate("closes[1:2:1]", &vars()).is_err());
        assert!(evaluate("closes + missing", &vars()).is_err());
        assert!(evaluate("nope(1)", &vars()).is_err());
        assert!(evaluate("[closes]", &vars()).is_err());
        assert!(evaluate("sqrt(-1)", &vars()).is_err());
        assert!(evaluate("1 +", &vars()).is_err());
        assert!(evaluate("1 $ 2", &vars()).is_err());
    }

    #[test]
    fn slicing_returns_a_series() {
        match evaluate("closes[-2:]", &vars()) {
            Ok(Value::Series(values)) => assert_eq!(values, vec![14.0, 15.0]),
            other => panic!("expected a series, got {other:?}"),
        }
    }

    #[test]
    fn skew_and_kurtosis_of_a_symmetric_series() {
        assert!(number("skew(closes)").abs() < 1e-9);
        // An even, symmetric sample has a small negative excess kurtosis.
        assert!(number("kurt(closes)") < 0.0);
    }

    #[test]
    fn out_of_range_slice_bounds_clamp_instead_of_panicking() {
        assert_eq!(number("mean(closes[-100:100])"), 12.5);
        assert_eq!(number("count(closes[0:999])"), 6.0);
    }
}
