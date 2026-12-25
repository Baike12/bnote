//! Longbridge symbol notation: `CODE.MARKET` (`NVDA.US` / `700.HK` /
//! `600519.SH`). The invest workspace stores `code` + `market` separately, so
//! every outbound call maps through here.

/// Normalizes an invest market to the four Longbridge serves, or a clear error.
pub fn normalize_market(market: &str) -> Result<&'static str, String> {
    match market.trim().to_ascii_lowercase().as_str() {
        "cn" => Ok("cn"),
        "hk" => Ok("hk"),
        "us" => Ok("us"),
        "sg" => Ok("sg"),
        other => Err(format!(
            "INVALID_MARKET: {other} (Longbridge supports cn / hk / us / sg)"
        )),
    }
}

/// Maps `(market, code)` to the Longbridge symbol.
pub fn to_longbridge(market: &str, code: &str) -> Result<String, String> {
    let market = normalize_market(market)?;
    let code = code.trim();
    if code.is_empty()
        || !code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        return Err(format!("INVALID_CODE: {code:?}"));
    }
    match market {
        "cn" => {
            let suffix = match code.chars().next() {
                Some('6') | Some('9') => "SH",
                Some('0') | Some('2') | Some('3') => "SZ",
                _ => {
                    return Err(format!(
                        "INVALID_CODE: A-share code {code} is neither Shanghai nor Shenzhen"
                    ))
                }
            };
            Ok(format!("{code}.{suffix}"))
        }
        "hk" => {
            let digits = code.trim_start_matches('0');
            let digits = if digits.is_empty() { "0" } else { digits };
            if !digits.chars().all(|c| c.is_ascii_digit()) {
                return Err(format!("INVALID_CODE: HK code {code} must be numeric"));
            }
            Ok(format!("{digits}.HK"))
        }
        "us" => Ok(format!("{}.US", code.to_ascii_uppercase())),
        "sg" => Ok(format!("{}.SG", code.to_ascii_uppercase())),
        _ => unreachable!("normalize_market returned an unknown market"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_every_market_to_its_longbridge_symbol() {
        assert_eq!(to_longbridge("cn", "600519").unwrap(), "600519.SH");
        assert_eq!(to_longbridge("cn", "900901").unwrap(), "900901.SH");
        assert_eq!(to_longbridge("cn", "000568").unwrap(), "000568.SZ");
        assert_eq!(to_longbridge("cn", "300750").unwrap(), "300750.SZ");
        assert_eq!(to_longbridge("hk", "700").unwrap(), "700.HK");
        assert_eq!(to_longbridge("hk", "00700").unwrap(), "700.HK");
        assert_eq!(to_longbridge("hk", "00005").unwrap(), "5.HK");
        assert_eq!(to_longbridge("us", "nvda").unwrap(), "NVDA.US");
        assert_eq!(to_longbridge("us", "BRK.B").unwrap(), "BRK.B.US");
        assert_eq!(to_longbridge("sg", "d05").unwrap(), "D05.SG");
    }

    #[test]
    fn rejects_unknown_markets_and_bad_codes() {
        assert!(to_longbridge("jp", "7203")
            .unwrap_err()
            .starts_with("INVALID_MARKET"));
        assert!(to_longbridge("cn", "830799")
            .unwrap_err()
            .starts_with("INVALID_CODE"));
        assert!(to_longbridge("hk", "700a")
            .unwrap_err()
            .starts_with("INVALID_CODE"));
        assert!(to_longbridge("us", "NV DA")
            .unwrap_err()
            .starts_with("INVALID_CODE"));
        assert!(to_longbridge("us", "")
            .unwrap_err()
            .starts_with("INVALID_CODE"));
    }
}
