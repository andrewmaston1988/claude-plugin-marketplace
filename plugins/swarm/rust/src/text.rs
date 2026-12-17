/// Format a work-token count matching JS `formatTokens` (`src/results-render.mjs:36-42`).
pub fn format_tokens(n: u64) -> String {
    if n == 0 {
        return "—".to_string();
    }
    if n < 1000 {
        return n.to_string();
    }
    if n < 1_000_000 {
        // JS `(n / 1000).toFixed(1)` rounds half-away-from-zero for positive numbers.
        let tenths = (n + 50) / 100;
        let whole = tenths / 10;
        let frac = tenths % 10;
        if frac == 0 {
            format!("{whole}k")
        } else {
            format!("{whole}.{frac}k")
        }
    } else {
        let hundredths = (n + 5_000) / 10_000;
        let whole = hundredths / 100;
        let frac = hundredths % 100;
        if frac == 0 {
            format!("{whole}M")
        } else {
            format!("{whole}.{frac:02}M")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_tokens_matches_js_rounding_and_trim() {
        assert_eq!(format_tokens(0), "—");
        assert_eq!(format_tokens(42), "42");
        assert_eq!(format_tokens(999), "999");
        assert_eq!(format_tokens(1000), "1k");
        assert_eq!(format_tokens(1050), "1.1k");
        assert_eq!(format_tokens(2500), "2.5k");
        assert_eq!(format_tokens(1_000_000), "1M");
        assert_eq!(format_tokens(1_250_000), "1.25M");
        assert_eq!(format_tokens(1_200_000), "1.20M");
    }
}
