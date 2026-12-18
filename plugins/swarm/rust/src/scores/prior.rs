use crate::clock::parse_iso_ms;

pub const PRIOR_WEIGHT: f64 = 5.0;
pub const HALF_LIFE_DAYS: f64 = 21.0;
const DAY_MS: f64 = 86_400_000.0;

/// Port of `decayWeight` (`src/scores-prior.mjs:13-17`).
pub fn decay_weight(ts: Option<&str>, now: i64) -> f64 {
    let Some(at) = ts.and_then(parse_iso_ms) else {
        return 1.0;
    };
    let age_ms = (now - at).max(0) as f64;
    0.5f64.powf(age_ms / DAY_MS / HALF_LIFE_DAYS)
}

/// Port of `laterTs` (`src/scores-prior.mjs:20-24`).
pub fn later_ts(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (a, b) {
        (None, None) => None,
        (None, Some(b)) => Some(b.to_string()),
        (Some(a), None) => Some(a.to_string()),
        (Some(a), Some(b)) => {
            let ma = parse_iso_ms(a).unwrap_or(i64::MIN);
            let mb = parse_iso_ms(b).unwrap_or(i64::MIN);
            if mb > ma {
                Some(b.to_string())
            } else {
                Some(a.to_string())
            }
        }
    }
}

/// Port of `fairPrior` (`src/scores-prior.mjs:29-33`).
pub fn fair_prior(means: &[Option<f64>]) -> Option<f64> {
    let vals: Vec<f64> = means.iter().copied().flatten().collect();
    if vals.is_empty() {
        return None;
    }
    Some(vals.iter().sum::<f64>() / vals.len() as f64)
}

/// Port of `shrink` (`src/scores-prior.mjs:38-42`).
pub fn shrink(mean: Option<f64>, n: f64, prior: Option<f64>, k: f64) -> Option<f64> {
    let m = mean?;
    let Some(p) = prior else {
        return Some(m);
    };
    let val = (n * m + k * p) / (n + k);
    Some((val * 100.0).round() / 100.0)
}
