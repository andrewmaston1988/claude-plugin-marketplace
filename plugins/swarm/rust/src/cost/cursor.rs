use std::collections::HashMap;

use serde_json::{Value, json};

pub const CURSOR_PROVIDER: &str = "cursor";
const CURSOR_UNIT: &str = "pool-percent/Mtok";

#[derive(Default)]
struct CursorAcc {
    charge: f64,
    tokens: f64,
    deltas: u64,
    non_seatable: bool,
}

fn ensure_slot<'a>(
    order: &mut Vec<String>,
    acc: &'a mut HashMap<String, CursorAcc>,
    model: &str,
    non_seatable: bool,
) -> &'a mut CursorAcc {
    if !acc.contains_key(model) {
        order.push(model.to_string());
        acc.insert(
            model.to_string(),
            CursorAcc {
                non_seatable,
                ..Default::default()
            },
        );
    }
    acc.get_mut(model).unwrap()
}

pub fn cursor_cost_rows(snaps: &[Value], models: &[String]) -> Vec<Value> {
    let cur: Vec<&Value> = snaps
        .iter()
        .filter(|s| s.get("provider").and_then(Value::as_str) == Some(CURSOR_PROVIDER))
        .collect();
    let mut order: Vec<String> = Vec::new();
    let mut acc: HashMap<String, CursorAcc> = HashMap::new();

    for (i, snap) in cur.iter().enumerate() {
        let non_seat: Vec<&str> = snap
            .get("nonSeatable")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if let Some(tmap) = snap.get("tokensByModel").and_then(Value::as_object) {
            for m in tmap.keys() {
                ensure_slot(&mut order, &mut acc, m, non_seat.contains(&m.as_str()));
            }
        }
        if i == 0 || snap.get("cycle") != cur[i - 1].get("cycle") {
            continue;
        }
        let prev = cur[i - 1];
        let (Some(a_pct), Some(b_pct)) = (
            prev.get("totalPercentUsed").and_then(Value::as_f64),
            snap.get("totalPercentUsed").and_then(Value::as_f64),
        ) else {
            continue;
        };
        let d_pct = b_pct - a_pct;
        let a_map = prev.get("tokensByModel").and_then(Value::as_object);
        let Some(b_map) = snap.get("tokensByModel").and_then(Value::as_object) else {
            continue;
        };
        let mut rises: Vec<(String, f64)> = Vec::new();
        let mut negative = false;
        for (m, v) in b_map {
            let cur_t = v.as_f64().unwrap_or(0.0);
            let prev_t = a_map
                .and_then(|am| am.get(m))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let d = cur_t - prev_t;
            if d < 0.0 {
                negative = true;
                break;
            }
            if d > 0.0 {
                rises.push((m.clone(), d));
            }
        }
        if d_pct <= 0.0 || negative || rises.is_empty() {
            continue;
        }
        let total: f64 = rises.iter().map(|(_, d)| *d).sum();
        if total <= 0.0 {
            continue;
        }
        for (m, d) in rises {
            let slot = ensure_slot(&mut order, &mut acc, &m, non_seat.contains(&m.as_str()));
            slot.charge += (d_pct * d) / total;
            slot.tokens += d;
            slot.deltas += 1;
        }
    }
    for m in models {
        ensure_slot(&mut order, &mut acc, m, false);
    }

    let mut raw_rows: Vec<(String, CursorAcc, Option<f64>)> = order
        .into_iter()
        .filter_map(|m| {
            let s = acc.remove(&m)?;
            let pts = if !s.non_seatable && s.deltas >= 1 && s.tokens > 0.0 {
                Some((s.charge / s.tokens) * 1e6)
            } else {
                None
            };
            Some((m, s, pts))
        })
        .collect();

    let floor = raw_rows
        .iter()
        .filter_map(|(_, _, p)| p.filter(|v| *v > 0.0))
        .fold(f64::INFINITY, f64::min);
    let floor = if floor.is_finite() { Some(floor) } else { None };

    let mut out: Vec<(Option<f64>, Value)> = raw_rows
        .drain(..)
        .map(|(model, s, pts)| {
            let mult = match (floor, pts) {
                (Some(fl), Some(p)) if p > 0.0 => Some(p / fl),
                _ => None,
            };
            (
                mult,
                json!({
                    "provider": CURSOR_PROVIDER,
                    "model": model,
                    "unit": CURSOR_UNIT,
                    "costDomain": format!("{CURSOR_PROVIDER}:{CURSOR_UNIT}"),
                    "nonSeatable": s.non_seatable,
                    "cycleSnapshots": cur.len(),
                    "deltas": s.deltas,
                    "tokens": s.tokens,
                    "ptsPerMtok": pts,
                    "mult": mult,
                }),
            )
        })
        .collect();

    out.sort_by(|a, b| {
        b.0.unwrap_or(-1.0)
            .partial_cmp(&a.0.unwrap_or(-1.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out.into_iter().map(|(_, v)| v).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_cost_rows_computes_relative_multipliers_from_cycle_deltas() {
        let snaps = vec![
            json!({
                "provider": "cursor",
                "cycle": "c1",
                "totalPercentUsed": 10.0,
                "tokensByModel": { "grok": 1_000_000.0, "composer": 0.0 }
            }),
            json!({
                "provider": "cursor",
                "cycle": "c1",
                "totalPercentUsed": 12.0,
                "tokensByModel": { "grok": 2_000_000.0, "composer": 0.0 }
            }),
            json!({
                "provider": "cursor",
                "cycle": "c1",
                "totalPercentUsed": 18.0,
                "tokensByModel": { "grok": 2_000_000.0, "composer": 1_000_000.0 }
            }),
        ];
        let rows = cursor_cost_rows(&snaps, &["unseen".to_string()]);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["model"], "composer");
        assert!((rows[0]["mult"].as_f64().unwrap() - 3.0).abs() < 1e-9);
        assert_eq!(rows[1]["model"], "grok");
        assert!((rows[1]["mult"].as_f64().unwrap() - 1.0).abs() < 1e-9);
        assert_eq!(rows[2]["model"], "unseen");
        assert!(rows[2]["mult"].is_null());
    }
}
