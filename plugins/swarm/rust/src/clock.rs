use chrono::{DateTime, SecondsFormat, Utc};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn now_iso() -> String {
    ms_to_iso(now_ms())
}

pub fn ms_to_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn monotonic_now() -> Instant {
    Instant::now()
}

pub fn elapsed_ms(since: Instant) -> u64 {
    since.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_roundtrip_matches_js_millis_format() {
        let iso = ms_to_iso(1_700_000_000_123);
        assert_eq!(iso, "2023-11-14T22:13:20.123Z");
        assert_eq!(parse_iso_ms(&iso), Some(1_700_000_000_123));
    }
}
