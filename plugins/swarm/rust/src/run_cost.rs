use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCost {
    #[serde(default)]
    pub usd: Option<f64>,
    #[serde(default)]
    pub usd_kind: Option<String>,
    #[serde(default)]
    pub week_pct: Option<f64>,
}

fn trim_zero(s: String) -> String {
    s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
}

fn fmt_fixed_js(val: f64, places: usize) -> String {
    let scale = 10_f64.powi(places as i32);
    let rounded = (val * scale + 1e-12).round() / scale;
    format!("{rounded:.places$}")
}

fn fmt_usd(usd: f64) -> String {
    let places = if usd < 0.01 { 4 } else { 2 };
    format!("${}", fmt_fixed_js(usd, places))
}

fn fmt_pct(pct: f64) -> String {
    if pct < 0.05 {
        "<0.1".to_string()
    } else {
        trim_zero(fmt_fixed_js(pct, 1))
    }
}

/// Port of `formatCost(cost, { money })` (`src/run-cost.mjs:50-55`).
pub fn format_cost(cost: &RunCost, money: bool) -> String {
    let mut parts = Vec::new();
    if money {
        if let Some(usd) = cost.usd {
            if cost.usd_kind.as_deref() == Some("billed") {
                parts.push(fmt_usd(usd));
            } else {
                parts.push(format!("≈{} api-eq", fmt_usd(usd)));
            }
        }
    }
    if let Some(pct) = cost.week_pct {
        parts.push(format!("{}% of week", fmt_pct(pct)));
    }
    parts.join(" · ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_cost_matches_js_rules() {
        let billed = RunCost {
            usd: Some(0.0042),
            usd_kind: Some("billed".into()),
            week_pct: Some(2.0),
        };
        assert_eq!(format_cost(&billed, false), "2% of week");
        assert_eq!(format_cost(&billed, true), "$0.0042 · 2% of week");

        let api_eq = RunCost {
            usd: Some(1.25),
            usd_kind: Some("api-equivalent".into()),
            week_pct: Some(0.03),
        };
        assert_eq!(format_cost(&api_eq, true), "≈$1.25 api-eq · <0.1% of week");
    }
}
