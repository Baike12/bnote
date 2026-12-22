//! Unit tests for indicator kernels and `compute`.

use super::*;

fn bar(ts: &str, close: f64) -> Bar {
    Bar {
        ts: ts.into(),
        open: close,
        high: close + 1.0,
        low: close - 1.0,
        close,
        volume: 1000.0,
        amount: None,
        source: "t".into(),
    }
}

fn bars(closes: &[f64]) -> Vec<Bar> {
    closes
        .iter()
        .enumerate()
        .map(|(i, close)| bar(&format!("2026-01-{:02}", i + 1), *close))
        .collect()
}

#[test]
fn sma_and_ema_match_their_definitions() {
    let values = vec![1.0, 2.0, 3.0, 4.0, 5.0];
    assert_eq!(
        sma(&values, 3),
        vec![None, None, Some(2.0), Some(3.0), Some(4.0)]
    );
    assert_eq!(
        ema(&values, 3),
        vec![None, None, Some(2.0), Some(3.0), Some(4.0)]
    );
    assert_eq!(sma(&values, 0), vec![None; 5]);
    assert_eq!(ema(&values, 10), vec![None; 5]);
}

#[test]
fn rsi_is_100_when_only_rising_and_0_when_only_falling() {
    let up: Vec<f64> = (0..20).map(|i| 10.0 + i as f64).collect();
    assert_eq!(rsi(&up, 14).last().copied().flatten(), Some(100.0));
    let down: Vec<f64> = (0..20).map(|i| 50.0 - i as f64).collect();
    assert_eq!(rsi(&down, 14).last().copied().flatten(), Some(0.0));
    let flat = vec![10.0; 20];
    assert_eq!(rsi(&flat, 14).last().copied().flatten(), None);
}

#[test]
fn macd_is_zero_on_a_constant_series() {
    let flat = vec![10.0; 30];
    let result = macd(&flat, 2, 4, 2);
    // Line lives from session slow-1=3; signal from 3 + signal-1 = 4.
    assert_eq!(result.line[2], None);
    assert_eq!(result.line[3], Some(0.0));
    assert_eq!(result.signal[3], None);
    assert_eq!(result.signal[4], Some(0.0));
    assert_eq!(result.histogram[4], Some(0.0));
}

#[test]
fn bollinger_bands_collapse_on_a_constant_series() {
    let bands = bollinger(&vec![10.0; 25], 20, 2.0);
    assert_eq!(bands.middle[19], Some(10.0));
    assert_eq!(bands.upper[19], Some(10.0));
    assert_eq!(bands.lower[19], Some(10.0));
    assert_eq!(bands.percent_b[19], None);
    assert_eq!(bands.bandwidth[19], Some(0.0));
}

#[test]
fn atr_is_the_smoothed_true_range() {
    let closes = vec![10.0; 10];
    let highs = vec![11.0; 10];
    let lows = vec![9.0; 10];
    let values = atr(&highs, &lows, &closes, 3);
    assert_eq!(values[2], None);
    assert_eq!(values[3], Some(2.0));
    assert_eq!(values[9], Some(2.0));
}

#[test]
fn adx_starts_after_twice_n_sessions() {
    let len = 10usize;
    let closes = vec![10.0; len];
    let highs = vec![11.0; len];
    let lows = vec![9.0; len];
    let result = adx(&highs, &lows, &closes, 3);
    assert_eq!(result.adx[4], None);
    assert_eq!(result.adx[5], Some(0.0));
    assert_eq!(result.plus[3], Some(0.0));
    assert_eq!(result.minus[3], Some(0.0));
}

#[test]
fn roc_is_the_percent_change() {
    let values = roc(&[100.0, 105.0, 110.0], 1);
    assert_eq!(values[0], None);
    assert!((values[1].unwrap() - 5.0).abs() < 1e-9);
    assert!((values[2].unwrap() - (110.0 / 105.0 - 1.0) * 100.0).abs() < 1e-9);
}

#[test]
fn stochastic_reads_100_at_the_top_of_the_range() {
    let len = 20usize;
    let closes: Vec<f64> = (0..len).map(|i| 10.0 + i as f64).collect();
    let highs: Vec<f64> = closes.iter().map(|c| c + 0.0).collect();
    let lows: Vec<f64> = closes.iter().map(|c| c - 1.0).collect();
    let result = stochastic(&highs, &lows, &closes, 5, 3);
    assert_eq!(result.k[19], Some(100.0));
    assert_eq!(result.d[19], Some(100.0));
}

#[test]
fn facts_report_start_end_range_and_direction() {
    let dates: Vec<String> = (1..=6).map(|i| format!("2026-01-0{i}")).collect();
    let values = vec![None, Some(2.0), Some(1.0), Some(3.0), Some(4.0), Some(5.0)];
    let facts = facts_of(&dates, &values, 1).expect("facts");
    assert_eq!(facts.values, 5);
    assert_eq!(facts.start.date, "2026-01-02");
    assert_eq!(facts.end.date, "2026-01-06");
    assert_eq!(facts.change, 3.0);
    assert_eq!(facts.min.value, 1.0);
    assert_eq!(facts.min.date, "2026-01-03");
    assert_eq!(facts.max.value, 5.0);
    assert!(facts.slope.unwrap() > 0.0);
}

#[test]
fn crossings_count_a_change_of_side_only() {
    let dates: Vec<String> = (1..=6).map(|i| format!("2026-01-0{i}")).collect();
    let line = vec![
        Some(1.0),
        Some(2.0),
        Some(2.0),
        Some(1.0),
        Some(1.2),
        Some(1.4),
    ];
    let cross = crossings_of(&dates, &line, CrossB::Level(1.5), 0);
    assert_eq!(cross.since.as_deref(), Some("2026-01-01"));
    assert_eq!(cross.side, Some(Side::Below));
    assert_eq!(cross.crossings.len(), 2);
    assert_eq!(cross.crossings[0].date, "2026-01-02");
    assert_eq!(cross.crossings[0].side, Side::Above);
    assert_eq!(cross.crossings[1].date, "2026-01-04");
    assert_eq!(cross.crossings[1].side, Side::Below);
}

#[test]
fn compute_builds_lines_and_refuses_missing_history() {
    let closes: Vec<f64> = (0..40).map(|i| 10.0 + (i as f64) * 0.5).collect();
    let data = bars(&closes);
    let result = compute(&data, IndicatorName::Rsi, &[14], 0).expect("rsi");
    assert_eq!(result.needs, 15);
    let line = result.lines.first().expect("line");
    assert_eq!(line.column, "rsi_14");
    assert_eq!(
        line.latest.as_ref().map(|v| v.date.as_str()),
        Some("2026-01-40")
    );
    let short = bars(&closes[..10]);
    assert!(compute(&short, IndicatorName::Rsi, &[14], 0).is_err());
    assert!(compute(&data, IndicatorName::Rsi, &[14, 2], 0).is_err());
    assert!(compute(&data, IndicatorName::Macd, &[26, 12, 9], 0).is_err());
}

#[test]
fn compute_sma_reports_the_fast_slow_crossing() {
    let closes: Vec<f64> = (0..210)
        .map(|i| {
            if i < 120 {
                20.0 - i as f64 * 0.02
            } else {
                20.0
            }
        })
        .collect();
    let data = bars(&closes);
    let result = compute(&data, IndicatorName::Sma, &[5, 10], 0).expect("sma");
    assert_eq!(result.lines.len(), 2);
    let crossing = result
        .crossings
        .iter()
        .find(|c| c.kind.starts_with("SMA 5 vs SMA 10"))
        .expect("fast vs slow");
    assert!(crossing.events.iter().any(|(_, word)| word == "above"));
}
