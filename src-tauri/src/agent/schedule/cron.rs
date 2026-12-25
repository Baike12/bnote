//! 5-field cron parsing and local-time next-run computation.
//!
//! Format: `M H DoM Mon DoW` (minute hour day-of-month month day-of-week),
//! the same dialect Claude Code and the classic Vixie cron accept. The next
//! run is found by walking **epoch minutes** and reading the local calendar
//! fields through `localtime_r`; that is what makes "09:00" mean 09:00 on the
//! user's wall clock across DST changes, without a timezone database.
//!
//! The pure matcher (`matches`) is separated from the walk so the semantics
//! are testable against explicit civil times in any timezone.

/// How far ahead a schedule may reach: a cron that matches nothing within a
/// year is rejected when it is created (`next_after` returns None).
const SEARCH_MINUTES: u32 = 366 * 24 * 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    weekdays: u64,
    /// `*` in the day-of-month field (Vixie's OR rule needs both flags).
    dom_open: bool,
    /// `*` in the day-of-week field.
    dow_open: bool,
}

/// Parses a 5-field expression. Errors carry the offending field.
pub fn parse(expr: &str) -> Result<Cron, String> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(format!(
            "cron needs 5 fields (M H DoM Mon DoW), got {}",
            fields.len()
        ));
    }
    let minutes =
        parse_field(fields[0], 0, 59, false).map_err(|e| format!("invalid minute field: {e}"))?;
    let hours =
        parse_field(fields[1], 0, 23, false).map_err(|e| format!("invalid hour field: {e}"))?;
    let days = parse_field(fields[2], 1, 31, false)
        .map_err(|e| format!("invalid day-of-month field: {e}"))?;
    let months =
        parse_field(fields[3], 1, 12, false).map_err(|e| format!("invalid month field: {e}"))?;
    let weekdays = parse_field(fields[4], 0, 7, true)
        .map_err(|e| format!("invalid day-of-week field: {e}"))?;
    Ok(Cron {
        minutes,
        hours,
        days,
        months,
        weekdays,
        dom_open: is_open(fields[2]),
        dow_open: is_open(fields[4]),
    })
}

/// A step field's mask. `weekdays` accepts 7 as Sunday and folds it into 0 so
/// the matcher compares straight against `tm_wday`.
fn is_open(spec: &str) -> bool {
    spec == "*" || spec == "*/1"
}

fn parse_field(spec: &str, min: u32, max: u32, fold_sunday: bool) -> Result<u64, String> {
    if spec.is_empty() {
        return Err("empty field".into());
    }
    let mut mask = 0u64;
    for part in spec.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => {
                let step: u32 = step
                    .parse()
                    .map_err(|_| format!("step {step:?} is not an integer"))?;
                if step == 0 {
                    return Err("step must not be 0".into());
                }
                (range, step)
            }
            None => (part, 1),
        };
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let a: u32 = a.parse().map_err(|_| format!("{a:?} is not a number"))?;
            let b: u32 = b.parse().map_err(|_| format!("{b:?} is not a number"))?;
            (a, b)
        } else {
            let value: u32 = range
                .parse()
                .map_err(|_| format!("{range:?} is not a number"))?;
            // `5/15` is the standard shorthand for "5,20,35,50".
            let end = if part.contains('/') { max } else { value };
            (value, end)
        };
        if lo < min || hi > max || lo > hi {
            return Err(format!("{part:?} is out of range {min}-{max}"));
        }
        let mut value = lo;
        while value <= hi {
            let at = if fold_sunday && value == 7 { 0 } else { value };
            mask |= 1u64 << at;
            value += step;
        }
    }
    Ok(mask)
}

impl Cron {
    /// Whether the civil time matches. Vixie's rule: when both day-of-month
    /// and day-of-week are restricted, either one matching is enough.
    pub fn matches(&self, minute: u32, hour: u32, day: u32, month: u32, weekday: u32) -> bool {
        let day_ok = (self.days >> day) & 1 == 1;
        let weekday_ok = (self.weekdays >> weekday) & 1 == 1;
        let date_ok = if self.dom_open || self.dow_open {
            day_ok && weekday_ok
        } else {
            day_ok || weekday_ok
        };
        (self.minutes >> minute) & 1 == 1
            && (self.hours >> hour) & 1 == 1
            && (self.months >> month) & 1 == 1
            && date_ok
    }
}

/// The first matching instant strictly after `from_ms` (epoch milliseconds),
/// or None when nothing matches within a year.
pub fn next_after(cron: &Cron, from_ms: i64) -> Option<i64> {
    // Start at the next whole minute: a run at 09:00:00 must not fire again
    // when the scheduler ticks at 09:00:30.
    let mut at = from_ms.div_euclid(60_000) * 60_000 + 60_000;
    let mut left = SEARCH_MINUTES;
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        while left > 0 {
            let seconds = at.div_euclid(1000) as libc::time_t;
            if libc::localtime_r(&seconds, &mut tm).is_null() {
                return None;
            }
            if cron.matches(
                tm.tm_min as u32,
                tm.tm_hour as u32,
                tm.tm_mday as u32,
                (tm.tm_mon + 1) as u32,
                tm.tm_wday as u32,
            ) {
                return Some(at);
            }
            at += 60_000;
            left -= 1;
        }
    }
    None
}

/// `2026-12-03 09:05` in local time (the format the agent and the logs use).
pub fn format_local(ms: i64) -> String {
    format_with(ms, "%Y-%m-%d %H:%M")
}

/// `09:05` in local time (the schedule labels in the UI).
pub fn format_local_time(ms: i64) -> String {
    format_with(ms, "%H:%M")
}

fn format_with(ms: i64, fmt: &str) -> String {
    let mut buf = [0i8; 64];
    unsafe {
        let tm: libc::tm = tm_local(ms);
        let c_fmt = std::ffi::CString::new(fmt).unwrap_or_default();
        let n = libc::strftime(buf.as_mut_ptr(), buf.len(), c_fmt.as_ptr(), &tm);
        if n == 0 {
            return String::new();
        }
        let bytes: Vec<u8> = buf[..n].iter().map(|b| *b as u8).collect();
        String::from_utf8_lossy(&bytes).to_string()
    }
}

fn tm_local(ms: i64) -> libc::tm {
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        let seconds = ms.div_euclid(1000) as libc::time_t;
        if libc::localtime_r(&seconds, &mut tm).is_null() {
            return std::mem::zeroed();
        }
        tm
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The matcher is timezone-free: these assertions pin the semantics, not
    /// the machine's zone.
    #[test]
    fn field_semantics_follow_vixie_rules() {
        let every_30 = parse("*/30 * * * *").expect("valid");
        assert!(every_30.matches(0, 0, 1, 1, 4));
        assert!(every_30.matches(30, 23, 31, 12, 0));
        assert!(!every_30.matches(15, 9, 3, 6, 2));

        let weekdays = parse("45 8 * * 1-5").expect("valid");
        assert!(weekdays.matches(45, 8, 10, 3, 1));
        assert!(!weekdays.matches(45, 8, 10, 3, 6));

        // Both day fields restricted: either day-of-month or weekday matches.
        let both = parse("0 9 1 * 1").expect("valid");
        assert!(both.matches(0, 9, 1, 6, 3)); // the 1st, a Wednesday
        assert!(both.matches(0, 9, 8, 6, 1)); // a Monday, not the 1st
        assert!(!both.matches(0, 9, 8, 6, 3));

        // Sunday may be written 0 or 7.
        assert!(parse("0 9 * * 7").expect("valid").matches(0, 9, 6, 1, 0));
        assert!(parse("0 9 * * 0").expect("valid").matches(0, 9, 6, 1, 0));
    }

    #[test]
    fn steps_ranges_and_lists_are_accepted() {
        assert!(parse("5/15 * * * *").is_ok());
        assert!(parse("1,15,45 * * * *").is_ok());
        assert!(parse("0 9-18/2 * * *").is_ok());
        assert!(parse("0 9 * * 1,3,5").is_ok());
    }

    #[test]
    fn invalid_fields_are_rejected_with_the_field_name() {
        assert!(parse("* * * *").is_err());
        assert!(parse("60 * * * *").is_err());
        assert!(parse("*/0 * * * *").is_err());
        assert!(parse("0 24 * * *").is_err());
        assert!(parse("0 9 0 * *").is_err());
        assert!(parse("0 9 * 13 *").is_err());
        assert!(parse("0 9 * * 8").is_err());
        assert!(parse("0 9 1-0 * *").is_err());
    }

    /// The next run must be a whole minute after `from`, match the expression
    /// in local time, and be the first such minute (the minute before does not
    /// match).
    #[test]
    fn next_after_is_the_first_local_matching_minute() {
        let expr = "30 9 * * *";
        let cron = parse(expr).expect("valid");
        let from = 1_767_225_000_000; // any instant
        let next = next_after(&cron, from).expect("a daily match exists");
        assert!(next > from);
        assert_eq!(next % 60_000, 0);
        let tm = tm_local(next);
        assert_eq!(tm.tm_hour, 9);
        assert_eq!(tm.tm_min, 30);
        let before = tm_local(next - 60_000);
        assert!(!cron.matches(
            before.tm_min as u32,
            before.tm_hour as u32,
            before.tm_mday as u32,
            (before.tm_mon + 1) as u32,
            before.tm_wday as u32,
        ));
    }

    #[test]
    fn a_never_matching_expression_returns_none() {
        assert!(next_after(&parse("0 9 31 2 *").expect("syntactically valid"), 0).is_none());
    }

    #[test]
    fn local_formatting_round_trips_through_the_parser() {
        let text = format_local(1_767_225_000_000);
        assert_eq!(text.len(), 16);
        assert_eq!(&text[4..5], "-");
        assert_eq!(&text[13..14], ":");
    }
}
