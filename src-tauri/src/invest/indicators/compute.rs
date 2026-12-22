//! Indicator computation: line definitions, crossings and the result shape.

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IndicatorName {
    Sma,
    Ema,
    Rsi,
    Macd,
    Bollinger,
    Atr,
    Adx,
    Stochastic,
    Roc,
}

impl IndicatorName {
    pub fn parse(input: &str) -> Option<Self> {
        match input.trim().to_ascii_lowercase().as_str() {
            "sma" => Some(IndicatorName::Sma),
            "ema" => Some(IndicatorName::Ema),
            "rsi" => Some(IndicatorName::Rsi),
            "macd" => Some(IndicatorName::Macd),
            "bollinger" | "boll" | "bbands" => Some(IndicatorName::Bollinger),
            "atr" => Some(IndicatorName::Atr),
            "adx" => Some(IndicatorName::Adx),
            "stochastic" | "stoch" | "kdj" => Some(IndicatorName::Stochastic),
            "roc" => Some(IndicatorName::Roc),
            _ => None,
        }
    }

    pub fn text(self) -> &'static str {
        match self {
            IndicatorName::Sma => "sma",
            IndicatorName::Ema => "ema",
            IndicatorName::Rsi => "rsi",
            IndicatorName::Macd => "macd",
            IndicatorName::Bollinger => "bollinger",
            IndicatorName::Atr => "atr",
            IndicatorName::Adx => "adx",
            IndicatorName::Stochastic => "stochastic",
            IndicatorName::Roc => "roc",
        }
    }

    pub fn defaults(self) -> &'static [usize] {
        match self {
            IndicatorName::Sma => &[50, 200],
            IndicatorName::Ema => &[20],
            IndicatorName::Rsi => &[14],
            IndicatorName::Macd => &[12, 26, 9],
            IndicatorName::Bollinger => &[20],
            IndicatorName::Atr => &[14],
            IndicatorName::Adx => &[14],
            IndicatorName::Stochastic => &[14, 3],
            IndicatorName::Roc => &[20],
        }
    }

    pub fn periods_hint(self) -> &'static str {
        match self {
            IndicatorName::Sma | IndicatorName::Ema => "1 or 2 lengths (a fast and a slow line)",
            IndicatorName::Rsi => "length",
            IndicatorName::Macd => "fast, slow and signal lengths",
            IndicatorName::Bollinger => "length (bands 2 standard deviations wide)",
            IndicatorName::Atr => "length",
            IndicatorName::Adx => "length",
            IndicatorName::Stochastic => "%K length and smoothing",
            IndicatorName::Roc => "sessions",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Weight {
    Lead,
    Facts,
    Latest,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndicatorLine {
    pub column: String,
    pub label: String,
    pub weight: Weight,
    pub latest: Option<Dated>,
    pub facts: Option<Facts>,
    pub values: Values,
}

/// One kind of crossing: the first session of the window both sides have a
/// value, the side `a` is on at the end, the crossings' total since then and
/// every one, newest first, in words.
#[derive(Debug, Clone, PartialEq)]
pub struct CrossingKind {
    pub kind: String,
    pub since: Option<String>,
    pub side: Option<Side>,
    pub total: usize,
    pub events: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndicatorResult {
    pub name: IndicatorName,
    pub periods: Vec<usize>,
    pub label: String,
    pub definition: String,
    pub needs: usize,
    pub lines: Vec<IndicatorLine>,
    pub crossings: Vec<CrossingKind>,
}

enum Second {
    Level(f64),
    Line(Values),
}

struct KindDef {
    kind: String,
    a: Values,
    b: Second,
    above: String,
    below: String,
}

struct LineDef {
    column: String,
    label: String,
    weight: Weight,
    values: Values,
}

fn value_on(
    dates: &[String],
    values: &[Option<f64>],
    weight: Weight,
    from: usize,
) -> IndicatorLine {
    let latest = latest_of(dates, values);
    let facts = if weight == Weight::Latest {
        None
    } else {
        facts_of(dates, values, from)
    };
    IndicatorLine {
        column: String::new(),
        label: String::new(),
        weight,
        latest,
        facts,
        values: values.to_vec(),
    }
}

fn finish(
    name: IndicatorName,
    periods: &[usize],
    label: String,
    definition: String,
    needs: usize,
    dates: &[String],
    lines: Vec<LineDef>,
    kinds: Vec<KindDef>,
    from: usize,
) -> Result<IndicatorResult, String> {
    if dates.len() < needs {
        return Err(format!(
            "{label} needs {needs} sessions for its first value; the series has {}",
            dates.len()
        ));
    }
    let built_lines: Vec<IndicatorLine> = lines
        .into_iter()
        .map(|line| {
            let mut built = value_on(dates, &line.values, line.weight, from);
            built.column = line.column;
            built.label = line.label;
            built
        })
        .collect();
    let mut crossings = Vec::new();
    for kind in kinds {
        let cross = match &kind.b {
            Second::Level(level) => crossings_of(dates, &kind.a, CrossB::Level(*level), from),
            Second::Line(line) => crossings_of(dates, &kind.a, CrossB::Line(line.as_slice()), from),
        };
        let mut events: Vec<(String, String)> = cross
            .crossings
            .into_iter()
            .map(|one| {
                let word = match one.side {
                    Side::Above => kind.above.clone(),
                    Side::Below => kind.below.clone(),
                };
                (one.date, word)
            })
            .collect();
        events.reverse();
        crossings.push(CrossingKind {
            kind: kind.kind,
            since: cross.since,
            side: cross.side,
            total: events.len(),
            events,
        });
    }
    Ok(IndicatorResult {
        name,
        periods: periods.to_vec(),
        label,
        definition,
        needs,
        lines: built_lines,
        crossings,
    })
}

/// One indicator's lines, crossings and definition, or why its periods do
/// not fit it or the series is too short.
pub fn compute(
    bars: &[Bar],
    name: IndicatorName,
    periods: &[usize],
    from: usize,
) -> Result<IndicatorResult, String> {
    let dates = dates_of(bars);
    let closes = closes_of(bars);
    let highs = highs_of(bars);
    let lows = lows_of(bars);
    let from = from.min(bars.len());
    let text = name.text();
    let label = format!(
        "{}({})",
        text.to_uppercase(),
        periods
            .iter()
            .map(usize::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    );
    let expected: &[usize] = match name {
        IndicatorName::Sma | IndicatorName::Ema | IndicatorName::Stochastic => &[1, 2],
        IndicatorName::Macd => &[3],
        _ => &[1],
    };
    if !expected.contains(&periods.len()) {
        return Err(format!(
            "{label}: {text} takes {}; {} given",
            name.periods_hint(),
            periods.len()
        ));
    }
    if periods.iter().any(|p| *p == 0) {
        return Err(format!("{label}: periods must be positive"));
    }
    let at = |i: usize| periods.get(i).copied().unwrap_or(0);
    match name {
        IndicatorName::Sma | IndicatorName::Ema => {
            let (fast, slow) = (at(0), at(1));
            if periods.len() == 2 && fast >= slow {
                return Err(format!(
                    "{label}: takes a fast length below the slow one; {fast} and {slow} given"
                ));
            }
            let upper = text.to_uppercase();
            let lines: Vec<LineDef> = periods
                .iter()
                .map(|length| {
                    let values = if name == IndicatorName::Sma {
                        sma(&closes, *length)
                    } else {
                        ema(&closes, *length)
                    };
                    LineDef {
                        column: format!("{text}_{length}"),
                        label: format!("{upper} {length}"),
                        weight: Weight::Lead,
                        values,
                    }
                })
                .collect();
            let mut kinds: Vec<KindDef> = lines
                .iter()
                .map(|line| KindDef {
                    kind: format!("close vs {}", line.label),
                    a: closes.iter().map(|close| Some(*close)).collect(),
                    b: Second::Line(line.values.clone()),
                    above: "above".into(),
                    below: "below".into(),
                })
                .collect();
            if lines.len() == 2 {
                if let (Some(fast), Some(slow)) = (lines.first(), lines.get(1)) {
                    let golden = name == IndicatorName::Sma && fast_values_are(periods, 50, 200);
                    kinds.push(KindDef {
                        kind: format!(
                            "{} vs {}{}",
                            fast.label,
                            slow.label,
                            if golden {
                                " (golden and death crosses)"
                            } else {
                                ""
                            }
                        ),
                        a: fast.values.clone(),
                        b: Second::Line(slow.values.clone()),
                        above: if golden { "golden cross" } else { "above" }.into(),
                        below: if golden { "death cross" } else { "below" }.into(),
                    });
                }
            }
            let definition = if name == IndicatorName::Sma {
                "simple moving average: the mean of the last n closes".to_string()
            } else {
                "exponential moving average of closes: alpha 2 / (n + 1), seeded with the simple mean of the first n closes (TA-Lib)".to_string()
            };
            finish(
                name,
                periods,
                label,
                definition,
                periods.iter().copied().max().unwrap_or(0),
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Rsi => {
            let n = at(0);
            let values = rsi(&closes, n);
            let lines = vec![LineDef {
                column: format!("rsi_{n}"),
                label: format!("RSI {n}"),
                weight: Weight::Lead,
                values: values.to_vec(),
            }];
            let kinds = vec![
                KindDef {
                    kind: "RSI vs 70".into(),
                    a: values.clone(),
                    b: Second::Level(70.0),
                    above: "into above 70".into(),
                    below: "back below 70".into(),
                },
                KindDef {
                    kind: "RSI vs 30".into(),
                    a: values.clone(),
                    b: Second::Level(30.0),
                    above: "back above 30".into(),
                    below: "into below 30".into(),
                },
            ];
            finish(
                name,
                periods,
                label.clone(),
                format!("Wilder's relative strength index: 100 x average gain / (average gain + average loss) of the changes between closes, each average seeded with the plain mean of the first {n} changes, then smoothed with alpha 1/{n} (TA-Lib); 0 to 100, 70 and 30 the customary thresholds"),
                n + 1,
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Macd => {
            let (fast, slow, signal) = (at(0), at(1), at(2));
            if fast >= slow {
                return Err(format!(
                    "{label}: macd takes a fast length below the slow one; {fast} and {slow} given"
                ));
            }
            let result = macd(&closes, fast, slow, signal);
            let suffix = periods
                .iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join("_");
            let lines = vec![
                LineDef {
                    column: format!("macd_{suffix}"),
                    label: "MACD line".into(),
                    weight: Weight::Lead,
                    values: result.line.clone(),
                },
                LineDef {
                    column: format!("macd_signal_{suffix}"),
                    label: "signal".into(),
                    weight: Weight::Latest,
                    values: result.signal.clone(),
                },
                LineDef {
                    column: format!("macd_histogram_{suffix}"),
                    label: "histogram".into(),
                    weight: Weight::Lead,
                    values: result.histogram.clone(),
                },
            ];
            let kinds = vec![
                KindDef {
                    kind: "MACD vs signal".into(),
                    a: result.line.clone(),
                    b: Second::Line(result.signal.clone()),
                    above: "above".into(),
                    below: "below".into(),
                },
                KindDef {
                    kind: "MACD vs zero".into(),
                    a: result.line.clone(),
                    b: Second::Level(0.0),
                    above: "above".into(),
                    below: "below".into(),
                },
            ];
            finish(
                name,
                periods,
                label.clone(),
                format!("Appel's MACD: EMA {fast} of closes minus EMA {slow} (both starting on the slow one's first session, TA-Lib); the signal is the EMA {signal} of the line; the histogram is the line minus the signal; in price units"),
                slow + signal - 1,
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Bollinger => {
            let n = at(0);
            if n < 2 {
                return Err(format!("{label}: bollinger needs a length of at least 2"));
            }
            let bands = bollinger(&closes, n, 2.0);
            let lines = vec![
                LineDef {
                    column: format!("bb_upper_{n}"),
                    label: "upper".into(),
                    weight: Weight::Latest,
                    values: bands.upper.clone(),
                },
                LineDef {
                    column: format!("bb_middle_{n}"),
                    label: "middle".into(),
                    weight: Weight::Latest,
                    values: bands.middle.clone(),
                },
                LineDef {
                    column: format!("bb_lower_{n}"),
                    label: "lower".into(),
                    weight: Weight::Latest,
                    values: bands.lower.clone(),
                },
                LineDef {
                    column: format!("bb_percent_b_{n}"),
                    label: "%B".into(),
                    weight: Weight::Lead,
                    values: bands.percent_b.clone(),
                },
                LineDef {
                    column: format!("bb_bandwidth_{n}"),
                    label: "bandwidth %".into(),
                    weight: Weight::Lead,
                    values: bands.bandwidth.clone(),
                },
            ];
            let close_line: Values = closes.iter().map(|c| Some(*c)).collect();
            let kinds = vec![
                KindDef {
                    kind: "close vs upper band".into(),
                    a: close_line.clone(),
                    b: Second::Line(bands.upper.clone()),
                    above: "outside above".into(),
                    below: "back inside".into(),
                },
                KindDef {
                    kind: "close vs lower band".into(),
                    a: close_line,
                    b: Second::Line(bands.lower.clone()),
                    above: "back inside".into(),
                    below: "outside below".into(),
                },
            ];
            finish(
                name,
                periods,
                label.clone(),
                format!("Bollinger bands: the simple mean of the last {n} closes, 2 population standard deviations above and below (TA-Lib); %B places the close between the bands (0 at the lower, 1 at the upper); bandwidth is the bands' distance apart as a percent of the middle"),
                n,
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Atr => {
            let n = at(0);
            let values = atr(&highs, &lows, &closes, n);
            let lines = vec![LineDef {
                column: format!("atr_{n}"),
                label: format!("ATR {n}"),
                weight: Weight::Lead,
                values,
            }];
            finish(
                name,
                periods,
                label.clone(),
                format!("Wilder's average true range: the true range (the largest of high - low, |high - prior close| and |low - prior close|) smoothed with alpha 1/{n}, seeded with the mean of the first {n} (TA-Lib); in price units"),
                n + 1,
                &dates,
                lines,
                Vec::new(),
                from,
            )
        }
        IndicatorName::Adx => {
            let n = at(0);
            let result = adx(&highs, &lows, &closes, n);
            let lines = vec![
                LineDef {
                    column: format!("adx_{n}"),
                    label: format!("ADX {n}"),
                    weight: Weight::Lead,
                    values: result.adx.clone(),
                },
                LineDef {
                    column: format!("plus_di_{n}"),
                    label: "+DI".into(),
                    weight: Weight::Facts,
                    values: result.plus.clone(),
                },
                LineDef {
                    column: format!("minus_di_{n}"),
                    label: "-DI".into(),
                    weight: Weight::Facts,
                    values: result.minus.clone(),
                },
            ];
            let kinds = vec![KindDef {
                kind: "ADX vs 25".into(),
                a: result.adx.clone(),
                b: Second::Level(25.0),
                above: "above".into(),
                below: "below".into(),
            }];
            finish(
                name,
                periods,
                label.clone(),
                format!("Wilder's directional movement: +DI and -DI are the smoothed upward and downward moves as a percent of the smoothed true range; ADX is the smoothed 100 |+DI - -DI| / (+DI + -DI); Wilder's smoothing over {n}, as TA-Lib seeds it; ADX above 25 customarily reads as a trend"),
                2 * n,
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Stochastic => {
            let (n, smooth) = (at(0), at(1));
            let result = stochastic(&highs, &lows, &closes, n, smooth);
            let lines = vec![
                LineDef {
                    column: format!("stoch_k_{n}_{smooth}"),
                    label: "%K".into(),
                    weight: Weight::Lead,
                    values: result.k.clone(),
                },
                LineDef {
                    column: format!("stoch_d_{n}_{smooth}"),
                    label: "%D".into(),
                    weight: Weight::Facts,
                    values: result.d.clone(),
                },
            ];
            let kinds = vec![KindDef {
                kind: "%K vs %D".into(),
                a: result.k.clone(),
                b: Second::Line(result.d.clone()),
                above: "above".into(),
                below: "below".into(),
            }];
            finish(
                name,
                periods,
                label.clone(),
                format!("Lane's slow stochastic: where the close sits in the high-low range of the last {n} sessions (0 at the low, 100 at the high), %K its simple mean over {smooth}, %D the simple mean of %K over {smooth} (TA-Lib STOCH); 80 and 20 the customary thresholds"),
                n + 2 * smooth.saturating_sub(1),
                &dates,
                lines,
                kinds,
                from,
            )
        }
        IndicatorName::Roc => {
            let n = at(0);
            let values = roc(&closes, n);
            let lines = vec![LineDef {
                column: format!("roc_{n}"),
                label: format!("ROC {n}"),
                weight: Weight::Lead,
                values,
            }];
            finish(
                name,
                periods,
                label.clone(),
                format!("rate of change: the percent change of the close over {n} sessions, 100 (close / close {n} sessions earlier - 1)"),
                n + 1,
                &dates,
                lines,
                Vec::new(),
                from,
            )
        }
    }
}

fn fast_values_are(periods: &[usize], fast: usize, slow: usize) -> bool {
    periods.first() == Some(&fast) && periods.get(1) == Some(&slow)
}
