use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::contracts::{identity_key, identity_of};
use crate::cost::band;
use crate::scores::aggregate::{aggregate, frontier};

pub const CANON_N: u64 = 20;
pub const REFUSAL_N: u64 = 40;

#[derive(Debug, Clone)]
pub struct SeatEntry {
    pub identity: Value,
    pub leaf: String,
    pub seat_reason: Option<String>,
    pub digest: bool,
}

#[derive(Debug, Clone)]
pub struct SeatRefusal {
    pub leaf: String,
    pub model: String,
    pub n: u64,
    pub wtd: f64,
    pub dominated_by: String,
    pub digest: bool,
}

fn shown(val: &Value) -> String {
    let ident = identity_of(val);
    let m = ident.model.unwrap_or_default();
    if ident.explicit {
        if let Some(p) = ident.provider.filter(|s| !s.is_empty()) {
            return format!("{p}/{m}");
        }
    }
    m
}

fn n_part(n: u64) -> String {
    if n < CANON_N {
        format!("n={n} n<20")
    } else {
        format!("n={n}")
    }
}

fn col_part(label: &str, cell: Option<&Value>) -> String {
    if let Some(c) = cell {
        let n = c.get("n").and_then(Value::as_u64).unwrap_or(0);
        if n > 0 {
            if let Some(w) = c.get("weighted").and_then(Value::as_f64) {
                return format!("{label} {w:.2} {}", n_part(n));
            }
        }
    }
    format!("{label} unmeasured")
}

fn blind_why(provider: Option<&str>, cost_rows: &[Value]) -> &'static str {
    match provider {
        Some("ollama") => "no Ollama usage reading, the weekly allowance is exhausted or was never fetched",
        Some("cursor") => {
            let saw = cost_rows.iter().any(|r| {
                r.get("provider").and_then(Value::as_str) == Some("cursor")
                    && r.get("snapshots").and_then(Value::as_u64).unwrap_or(0) > 0
            });
            if saw {
                "too few in-cycle deltas to fit a weight"
            } else {
                "no Cursor pool reading yet"
            }
        }
        _ => "no rate card prices these models",
    }
}

/// Port of `seatableFrontier` (`src/seats.mjs:85-99`).
pub fn seatable_frontier(
    seats: &[SeatEntry],
    rows: &[Value],
    cost_rows: &[Value],
    roster: &[Value],
    bands: [f64; 2],
    now: i64,
    home: &Path,
) -> HashMap<String, Value> {
    if rows.is_empty() {
        return HashMap::new();
    }
    let plain = frontier(rows, cost_rows, bands, now, home, None);
    let by_id: HashMap<String, &Value> = plain.iter().map(|e| (identity_key(e), e)).collect();
    let mut admitted: HashSet<String> = HashSet::new();
    let mut admit = |v: &Value| {
        let k = identity_key(v);
        if let Some(e) = by_id.get(&k) {
            if e.get("n").and_then(Value::as_u64).unwrap_or(0) >= CANON_N {
                admitted.insert(k);
            }
        }
    };
    for m in roster {
        admit(m);
    }
    for s in seats {
        admit(&s.identity);
    }
    frontier(
        rows,
        cost_rows,
        bands,
        now,
        home,
        Some(&|e: &Value| admitted.contains(&identity_key(e))),
    )
    .into_iter()
    .map(|e| (identity_key(&e), e))
    .collect()
}

/// Port of `seatRefusals` (`src/seats.mjs:105-118`).
pub fn seat_refusals(
    seats: &[SeatEntry],
    seatable: &HashMap<String, Value>,
) -> Vec<SeatRefusal> {
    let mut out = Vec::new();
    for seat in seats {
        let key = identity_key(&seat.identity);
        let Some(entry) = seatable.get(&key) else {
            continue;
        };
        let n = entry.get("n").and_then(Value::as_u64).unwrap_or(0);
        let Some(dom) = entry.get("dominatedBy").and_then(Value::as_str) else {
            continue;
        };
        if n < REFUSAL_N {
            continue;
        }
        if seat
            .seat_reason
            .as_deref()
            .is_some_and(|r| !r.trim().is_empty())
        {
            continue;
        }
        out.push(SeatRefusal {
            leaf: seat.leaf.clone(),
            model: shown(&seat.identity),
            n,
            wtd: entry.get("wtd").and_then(Value::as_f64).unwrap_or(0.0),
            dominated_by: dom.to_string(),
            digest: seat.digest,
        });
    }
    out
}

/// Port of `seatReport` (`src/seats.mjs:171-249`).
#[allow(clippy::too_many_arguments)]
pub fn seat_report(
    models: &[Value],
    seatable: &HashMap<String, Value>,
    rows: &[Value],
    cost_rows: &[Value],
    roster: &[Value],
    bands: [f64; 2],
    now: i64,
    home: &Path,
) -> Vec<String> {
    if models.is_empty() || rows.is_empty() {
        return Vec::new();
    }
    let frontier_rows = frontier(rows, cost_rows, bands, now, home, None);
    let by_id: HashMap<String, &Value> = frontier_rows
        .iter()
        .map(|e| (identity_key(e), e))
        .collect();
    let impl_agg = aggregate(rows, Some("impl"), false, now, home);
    let code_agg = aggregate(rows, Some("code"), false, now, home);
    let impl_cells: HashMap<String, &Value> = impl_agg["aspects"][0]["cells"]
        .as_array()
        .map(|a| a.iter().map(|c| (identity_key(c), c)).collect())
        .unwrap_or_default();
    let code_cells: HashMap<String, &Value> = code_agg["aspects"][0]["cells"]
        .as_array()
        .map(|a| a.iter().map(|c| (identity_key(c), c)).collect())
        .unwrap_or_default();

    let mult_of: HashMap<String, &Value> =
        cost_rows.iter().map(|c| (identity_key(c), c)).collect();
    let cost_part = |v: &Value| -> String {
        let mult = mult_of
            .get(&identity_key(v))
            .and_then(|c| c.get("mult"))
            .and_then(Value::as_f64);
        match band(mult, bands) {
            Some(b) => format!("cost {}", "$".repeat(b)),
            None => "cost unmeasured".to_string(),
        }
    };

    let mut lines = vec!["seats:".to_string()];
    let unpriced: Vec<&Value> = models
        .iter()
        .filter(|m| {
            mult_of
                .get(&identity_key(m))
                .and_then(|c| c.get("mult"))
                .and_then(Value::as_f64)
                .is_none()
        })
        .collect();
    if !models.is_empty() && unpriced.len() == models.len() {
        let mut seen_p = HashSet::new();
        let mut whys = Vec::new();
        for m in &unpriced {
            let p = identity_of(m).provider;
            if seen_p.insert(p.clone()) {
                let name = p.as_deref().unwrap_or("unknown provider");
                whys.push(format!("{name}: {}", blind_why(p.as_deref(), cost_rows)));
            }
        }
        lines.push(format!(
            "  BLIND SEATING: no seated model has a cost, so no seat is checked for dominance. {}",
            whys.join("; ")
        ));
    }

    let mut seated_keys = HashSet::new();
    for m in models {
        let k = identity_key(m);
        seated_keys.insert(k.clone());
        let leaves: Vec<&str> = m
            .get("leaves")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let head = format!("  {} ({})", shown(m), leaves.join(", "));
        let reason = m
            .get("seatReason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let entry = by_id.get(&k).copied();
        let wtd = entry.and_then(|e| e.get("wtd")).and_then(Value::as_f64);
        if wtd.is_none() {
            let mut s = format!("{head} · never graded · {}", cost_part(m));
            if let Some(r) = reason {
                s.push_str(&format!(" · reason: {r}"));
            }
            lines.push(s);
            continue;
        }
        let n = entry.and_then(|e| e.get("n")).and_then(Value::as_u64).unwrap_or(0);
        let mut parts = vec![
            format!("overall {:.2} {}", wtd.unwrap(), n_part(n)),
            col_part("impl", impl_cells.get(&k).copied()),
            col_part("code", code_cells.get(&k).copied()),
            cost_part(m),
        ];
        if let Some(verdict) = seatable.get(&k) {
            if let Some(dom) = verdict.get("dominatedBy").and_then(Value::as_str) {
                parts.push(format!("dominated by {dom}"));
            } else if verdict.get("onFrontier").and_then(Value::as_bool) == Some(true) {
                parts.push("seatable frontier".to_string());
            }
        }
        if let Some(r) = reason {
            parts.push(format!("reason: {r}"));
        }
        lines.push(format!("{head} · {}", parts.join(" · ")));
    }

    let rest: Vec<&Value> = roster
        .iter()
        .filter(|m| !seated_keys.contains(&identity_key(m)))
        .collect();
    if !rest.is_empty() {
        let items: Vec<String> = rest
            .iter()
            .map(|m| {
                let k = identity_key(m);
                let n = by_id
                    .get(&k)
                    .and_then(|e| e.get("n"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if n > 0 {
                    format!("{} {}", shown(m), n_part(n))
                } else {
                    format!("{} never graded", shown(m))
                }
            })
            .collect();
        lines.push(format!("  launchable, not seated: {}", items.join(" · ")));
    }
    lines
}
