use std::collections::HashSet;

use serde_json::{Map, Number, Value};

use crate::expr::parse::{Expr, MemKey, fail, parse_expr};
use crate::json as js_json;

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub fn deep_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(l, r)| deep_eq(l, r))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|yv| deep_eq(v, yv)))
        }
        _ => false,
    }
}

fn require_bool(v: &Value, src: &str, pos: usize, where_: &str) -> Result<bool, String> {
    v.as_bool().ok_or_else(|| {
        fail(
            &format!("{where_} must be true/false (got {}) — write a comparison like item > 0 or length(...) > 0", type_name(v)),
            Some(src),
            Some(pos),
        )
    })
}

fn require_array<'a>(fn_name: &str, v: &'a Value, src: &str, pos: usize) -> Result<&'a Vec<Value>, String> {
    v.as_array().ok_or_else(|| {
        fail(&format!("{fn_name}() takes an array (got {})", type_name(v)), Some(src), Some(pos))
    })
}

fn num_val(f: f64) -> Value {
    if f.is_finite() && f.fract() == 0.0 && f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
        Value::Number(Number::from(f as i64))
    } else {
        Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}

fn member(base: &Value, key: &Value, computed: bool, field_name: Option<&str>, src: &str, pos: usize) -> Result<Value, String> {
    let seg = if computed {
        match key {
            Value::String(s) => format!("['{s}']"),
            other => format!("[{}]", js_json::to_string_js(other)),
        }
    } else {
        format!(".{}", field_name.unwrap_or(""))
    };
    if base.is_null() {
        return Err(fail(&format!("cannot access '{seg}' on null — the value before it is null/missing"), Some(src), Some(pos)));
    }
    if let Some(arr) = base.as_array() {
        if let Some(f) = key.as_f64() {
            if !f.is_finite() || f.fract() != 0.0 {
                return Err(fail(&format!("array index must be an integer (got {f})"), Some(src), Some(pos)));
            }
            if f < 0.0 {
                return Ok(Value::Null);
            }
            return Ok(arr.get(f as usize).cloned().unwrap_or(Value::Null));
        }
        return Err(fail("arrays have no fields — use length(...) to count elements, or an index like [0]", Some(src), Some(pos)));
    }
    if base.is_string() {
        return Err(fail("strings have no fields — use length() or contains()", Some(src), Some(pos)));
    }
    let Some(obj) = base.as_object() else {
        return Err(fail(&format!("cannot access '{seg}' on a {}", type_name(base)), Some(src), Some(pos)));
    };
    let k = match key {
        Value::String(s) => s.clone(),
        Value::Number(_) => js_json::to_string_js(key),
        other => {
            return Err(fail(&format!("object fields are accessed with a string key (got {})", type_name(other)), Some(src), Some(pos)));
        }
    };
    Ok(obj.get(&k).cloned().unwrap_or(Value::Null))
}

fn ev(node: &Expr, src: &str, scope: &Map<String, Value>) -> Result<Value, String> {
    match node {
        Expr::Lit { v, .. } => Ok(v.clone()),
        Expr::Id { name, pos } => {
            if let Some(v) = scope.get(name) {
                return Ok(v.clone());
            }
            let avail = if scope.is_empty() {
                "(none)".to_string()
            } else {
                scope.keys().cloned().collect::<Vec<_>>().join(", ")
            };
            Err(fail(&format!("unknown identifier '{name}' — available here: {avail}"), Some(src), Some(*pos)))
        }
        Expr::Mem { obj, key, pos } => {
            let base = ev(obj, src, scope)?;
            let (kv, computed, fname) = match key {
                MemKey::Field(f) => (Value::String(f.clone()), false, Some(f.as_str())),
                MemKey::Computed(e) => (ev(e, src, scope)?, true, None),
            };
            if matches!(obj.as_ref(), Expr::Id { name, .. } if name == "deps") {
                if let (Some(bmap), Some(ks)) = (base.as_object(), kv.as_str()) {
                    if !bmap.contains_key(ks) {
                        let decl = if bmap.is_empty() {
                            "(none)".to_string()
                        } else {
                            bmap.keys().cloned().collect::<Vec<_>>().join(", ")
                        };
                        return Err(fail(&format!("unknown task id '{ks}' in deps — declared dependencies: {decl}"), Some(src), Some(*pos)));
                    }
                }
            }
            member(&base, &kv, computed, fname, src, *pos)
        }
        Expr::Not { e, pos } => Ok(Value::Bool(!require_bool(&ev(e, src, scope)?, src, *pos, "the '!' operand")?)),
        Expr::Neg { e, pos } => {
            let v = ev(e, src, scope)?;
            let Some(f) = v.as_f64() else {
                return Err(fail(&format!("unary '-' needs a number (got {})", type_name(&v)), Some(src), Some(*pos)));
            };
            Ok(num_val(-f))
        }
        Expr::And { l, r, pos } => {
            if !require_bool(&ev(l, src, scope)?, src, *pos, "the left side of '&&'")? {
                return Ok(Value::Bool(false));
            }
            Ok(Value::Bool(require_bool(&ev(r, src, scope)?, src, *pos, "the right side of '&&'")?))
        }
        Expr::Or { l, r, pos } => {
            if require_bool(&ev(l, src, scope)?, src, *pos, "the left side of '||'")? {
                return Ok(Value::Bool(true));
            }
            Ok(Value::Bool(require_bool(&ev(r, src, scope)?, src, *pos, "the right side of '||'")?))
        }
        Expr::Cmp { op, l, r, pos } => {
            let lv = ev(l, src, scope)?;
            let rv = ev(r, src, scope)?;
            if op == "==" {
                return Ok(Value::Bool(deep_eq(&lv, &rv)));
            }
            if op == "!=" {
                return Ok(Value::Bool(!deep_eq(&lv, &rv)));
            }
            let (Some(lf), Some(rf)) = (lv.as_f64(), rv.as_f64()) else {
                return Err(fail(&format!("'{op}' compares numbers only (got {} and {})", type_name(&lv), type_name(&rv)), Some(src), Some(*pos)));
            };
            let res = match op.as_str() {
                ">" => lf > rf,
                ">=" => lf >= rf,
                "<" => lf < rf,
                _ => lf <= rf,
            };
            Ok(Value::Bool(res))
        }
        Expr::Call { name, args, pos } => eval_call(name, args, *pos, src, scope),
    }
}

fn eval_call(name: &str, args: &[Expr], pos: usize, src: &str, scope: &Map<String, Value>) -> Result<Value, String> {
    if name == "count" || name == "filter" {
        let arr_val = ev(&args[0], src, scope)?;
        let arr = require_array(name, &arr_val, src, pos)?;
        if name == "count" && args.len() == 1 {
            return Ok(Value::Number(Number::from(arr.len() as u64)));
        }
        let mut out = Vec::new();
        for el in arr {
            let mut inner = scope.clone();
            inner.insert("item".into(), el.clone());
            let r = ev(&args[1], src, &inner)?;
            if require_bool(&r, src, args[1].pos(), &format!("the {name}() predicate"))? {
                out.push(el.clone());
            }
        }
        return Ok(if name == "count" {
            Value::Number(Number::from(out.len() as u64))
        } else {
            Value::Array(out)
        });
    }

    let mut vals = Vec::with_capacity(args.len());
    for a in args {
        vals.push(ev(a, src, scope)?);
    }
    match name {
        "length" => match &vals[0] {
            Value::String(s) => Ok(Value::Number(Number::from(s.encode_utf16().count() as u64))),
            Value::Array(a) => Ok(Value::Number(Number::from(a.len() as u64))),
            other => Err(fail(&format!("length() takes a string or array (got {})", type_name(other)), Some(src), Some(pos))),
        },
        "unique_by" => {
            let arr = require_array("unique_by", &vals[0], src, pos)?;
            let Some(key) = vals[1].as_str() else {
                return Err(fail(&format!("unique_by() key must be a string (got {})", type_name(&vals[1])), Some(src), Some(pos)));
            };
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for el in arr {
                let Some(obj) = el.as_object() else {
                    return Err(fail(&format!("unique_by() needs an array of objects (got a {} element)", type_name(el)), Some(src), Some(pos)));
                };
                let kv = js_json::to_string_js(obj.get(key).unwrap_or(&Value::Null));
                if seen.insert(kv) {
                    out.push(el.clone());
                }
            }
            Ok(Value::Array(out))
        }
        "flatten" => {
            let arr = require_array("flatten", &vals[0], src, pos)?;
            let mut out = Vec::new();
            for el in arr {
                if let Some(inner) = el.as_array() {
                    out.extend(inner.iter().cloned());
                } else {
                    out.push(el.clone());
                }
            }
            Ok(Value::Array(out))
        }
        "min" | "max" | "sum" => {
            let arr = require_array(name, &vals[0], src, pos)?;
            let mut nums = Vec::with_capacity(arr.len());
            for el in arr {
                let Some(f) = el.as_f64() else {
                    return Err(fail(&format!("{name}() needs numbers (got {} {})", type_name(el), js_json::to_string_js(el)), Some(src), Some(pos)));
                };
                nums.push(f);
            }
            if name == "sum" {
                return Ok(num_val(nums.into_iter().sum()));
            }
            if nums.is_empty() {
                return Err(fail(&format!("{name}() of an empty array has no value — guard with length(...) > 0"), Some(src), Some(pos)));
            }
            let acc = if name == "min" {
                nums.into_iter().fold(f64::INFINITY, f64::min)
            } else {
                nums.into_iter().fold(f64::NEG_INFINITY, f64::max)
            };
            Ok(num_val(acc))
        }
        "contains" => match &vals[0] {
            Value::String(s) => {
                let Some(needle) = vals[1].as_str() else {
                    return Err(fail(&format!("contains() on a string needs a string to look for (got {})", type_name(&vals[1])), Some(src), Some(pos)));
                };
                Ok(Value::Bool(s.contains(needle)))
            }
            Value::Array(a) => Ok(Value::Bool(a.iter().any(|el| deep_eq(el, &vals[1])))),
            other => Err(fail(&format!("contains() takes a string or array (got {})", type_name(other)), Some(src), Some(pos))),
        },
        _ => Err(fail(&format!("internal: unhandled function '{name}'"), Some(src), Some(pos))),
    }
}

pub fn eval_expr(src: &str, scope: &Map<String, Value>) -> Result<Value, String> {
    let ast = parse_expr(src)?;
    ev(&ast, src, scope)
}

pub fn eval_bool(src: &str, scope: &Map<String, Value>) -> Result<bool, String> {
    let v = eval_expr(src, scope)?;
    v.as_bool().ok_or_else(|| {
        fail(
            &format!("the expression must yield true/false (got {}) — write a comparison like length(value) > 0", type_name(&v)),
            Some(src),
            None,
        )
    })
}

pub fn collect_idents(src: &str) -> Result<Vec<String>, String> {
    let ast = parse_expr(src)?;
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    fn walk(n: &Expr, names: &mut Vec<String>, seen: &mut HashSet<String>) {
        match n {
            Expr::Id { name, .. } => {
                if seen.insert(name.clone()) {
                    names.push(name.clone());
                }
            }
            Expr::Mem { obj, key, .. } => {
                walk(obj, names, seen);
                if let MemKey::Computed(k) = key {
                    walk(k, names, seen);
                }
            }
            Expr::Not { e, .. } | Expr::Neg { e, .. } => walk(e, names, seen),
            Expr::And { l, r, .. } | Expr::Or { l, r, .. } | Expr::Cmp { l, r, .. } => {
                walk(l, names, seen);
                walk(r, names, seen);
            }
            Expr::Call { args, .. } => {
                for a in args {
                    walk(a, names, seen);
                }
            }
            Expr::Lit { .. } => {}
        }
    }
    walk(&ast, &mut names, &mut seen);
    Ok(names)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DepRefs {
    pub refs: Vec<String>,
    pub dynamic: bool,
}

pub fn collect_dep_refs(src: &str) -> Result<DepRefs, String> {
    let ast = parse_expr(src)?;
    let mut refs = Vec::new();
    let mut seen = HashSet::new();
    let mut dynamic = false;
    fn walk(n: &Expr, refs: &mut Vec<String>, seen: &mut HashSet<String>, dynamic: &mut bool) {
        match n {
            Expr::Mem { obj, key, .. } if matches!(obj.as_ref(), Expr::Id { name, .. } if name == "deps") => {
                match key {
                    MemKey::Field(f) => {
                        if seen.insert(f.clone()) {
                            refs.push(f.clone());
                        }
                    }
                    MemKey::Computed(k) => {
                        if let Expr::Lit { v: Value::String(s), .. } = k.as_ref() {
                            if seen.insert(s.clone()) {
                                refs.push(s.clone());
                            }
                        } else {
                            *dynamic = true;
                            walk(k, refs, seen, dynamic);
                        }
                    }
                }
            }
            Expr::Id { name, .. } if name == "deps" => {
                *dynamic = true;
            }
            Expr::Mem { obj, key, .. } => {
                walk(obj, refs, seen, dynamic);
                if let MemKey::Computed(k) = key {
                    walk(k, refs, seen, dynamic);
                }
            }
            Expr::Not { e, .. } | Expr::Neg { e, .. } => walk(e, refs, seen, dynamic),
            Expr::And { l, r, .. } | Expr::Or { l, r, .. } | Expr::Cmp { l, r, .. } => {
                walk(l, refs, seen, dynamic);
                walk(r, refs, seen, dynamic);
            }
            Expr::Call { args, .. } => {
                for a in args {
                    walk(a, refs, seen, dynamic);
                }
            }
            _ => {}
        }
    }
    walk(&ast, &mut refs, &mut seen, &mut dynamic);
    Ok(DepRefs { refs, dynamic })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn evaluates_predicates_builtins_and_dep_refs() {
        let mut scope = Map::new();
        scope.insert("value".into(), json!([{ "n": 2 }, { "n": 5 }, { "n": 2 }]));
        assert_eq!(eval_bool("count(value, item.n > 2) == 1", &scope).unwrap(), true);
        assert_eq!(eval_expr("length(unique_by(value, 'n'))", &scope).unwrap(), json!(2));
        assert!(eval_expr("1 + 2", &scope).unwrap_err().contains("arithmetic ('+') is not supported"));

        let refs = collect_dep_refs("length(deps.scan.sites) > 0 && deps['check'].ok == true").unwrap();
        assert_eq!(refs.refs, vec!["scan", "check"]);
        assert!(!refs.dynamic);
    }
}
