use serde_json::Value;

use super::relations::find_template_refs;
use super::task_policy::is_sentinel_model;
use crate::process::win_cmd::{to_spawnable, windows_command_line_length};
use crate::provider::ProviderKind;

pub const WIN_CMDLINE_MAX: usize = 32_000;
pub const RESULT_PATH_MEASURE_LEN: usize = 260;
pub const FOREACH_ITEM_MAX: usize = 4_000;

/// Port of `measurablePrompt` (`src/manifest-dispatch-budget.mjs:26-31`).
pub fn measurable_prompt(prompt: &str, cfg: &Value) -> String {
    let result_cap = cfg
        .get("resultInlineCap")
        .and_then(Value::as_u64)
        .unwrap_or(4000) as usize;
    let mut s = prompt.to_string();
    for (whole, kind, _) in find_template_refs(prompt) {
        let len = if kind == "result" {
            result_cap
        } else {
            RESULT_PATH_MEASURE_LEN
        };
        s = s.replace(&whole, &"x".repeat(len));
    }
    let filler = "x".repeat(FOREACH_ITEM_MAX);
    while let Some(start) = s.find("{{item") {
        if let Some(end) = s[start..].find("}}") {
            s.replace_range(start..start + end + 2, &filler);
        } else {
            break;
        }
    }
    s = s.replace("{{index}}", &filler);
    s
}

/// Port of `validateCheckExecutables` (`src/manifest-dispatch-budget.mjs:44-59`).
pub fn validate_check_executables(
    tasks: &[Value],
    platform: &str,
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    if platform != "win32" {
        return;
    }
    let mut all: Vec<Value> = Vec::new();
    for t in tasks {
        all.push(t.clone());
        if let Some(children) = t
            .get("childPlan")
            .and_then(|c| c.get("tasks"))
            .and_then(Value::as_array)
        {
            let pid = t.get("id").and_then(Value::as_str).unwrap_or("");
            for c in children {
                let mut copy = c.clone();
                if let Some(cid) = c.get("id").and_then(Value::as_str) {
                    copy["id"] = Value::String(crate::leaf_ids::child_id(pid, cid));
                }
                all.push(copy);
            }
        }
    }
    for t in &all {
        let Some(chk0) = t
            .get("check")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)
        else {
            continue;
        };
        if to_spawnable(&[chk0.to_string()], "node", None).is_err() {
            errors.push(format!(
                "{}: check[0] '{chk0}' is a Windows wrapper that cannot be spawned without re-parsing its arguments — name the real executable it wraps in the check array",
                label(t)
            ));
        }
    }
}

/// Port of `checkCommandLineLengths` (`src/manifest-dispatch-budget.mjs:64-100`).
pub fn check_command_line_lengths(
    tasks: &[Value],
    cfg: &Value,
    platform: &str,
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    if platform != "win32" {
        return;
    }
    for t in tasks {
        let model = t.get("model").and_then(Value::as_str);
        if is_sentinel_model(model) {
            continue;
        }
        let (Some(_m), Some(prompt)) = (
            model.filter(|s| !s.is_empty()),
            t.get("prompt").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(kind) = t
            .get("provider")
            .and_then(Value::as_str)
            .and_then(ProviderKind::parse)
        else {
            continue;
        };
        let author = measurable_prompt(prompt, cfg);
        let Ok(argv) = kind.build_argv(t, &author, cfg) else {
            continue;
        };
        let Ok(sp) = to_spawnable(&argv, "node", None) else {
            continue;
        };
        let mut full = Vec::with_capacity(sp.args.len() + 1);
        full.push(sp.cmd);
        full.extend(sp.args);
        let len = windows_command_line_length(&full);
        if len > WIN_CMDLINE_MAX {
            errors.push(format!(
                "{}: win32 command line would be {len} characters, over the {WIN_CMDLINE_MAX}-character limit — point the leaf at a file holding its instructions instead of inlining it in the prompt",
                label(t)
            ));
        }
    }
}
