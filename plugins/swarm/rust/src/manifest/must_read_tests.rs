use super::*;
use serde_json::json;

#[test]
fn must_read_and_result_path_validation_errors() {
    let bad_tasks = vec![
        json!({"id":"empty","prompt":"p","mustRead":[]}),
        json!({"id":"comp","compute":"1","mustRead":["a.rs"]}),
        json!({"id":"badline","prompt":"p","mustRead":[{"path":"a.rs","lines":[[10,5]]}]}),
        json!({"id":"both","prompt":"p","mustRead":[{"path":"a.rs","index":"i.json"}]}),
        json!({"id":"badkey","prompt":"p","mustRead":[{"path":"a.rs","bogus":1}]}),
        json!({"id":"ghost","prompt":"p","after":[],"mustRead":["{{resultPath:ghost}}"]}),
        json!({"id":"badtpl","prompt":"p","after":["a"],"mustRead":["{{result:a}}"]}),
    ];
    let mut errs = Vec::new();
    validate_must_read(&bad_tasks, &mut errs, &|t| {
        format!("task '{}'", t["id"].as_str().unwrap_or("?"))
    });
    assert!(errs.iter().any(|e| e.contains("empty") && e.contains("mustRead is empty")));
    assert!(errs.iter().any(|e| e.contains("comp") && e.contains("needs a leaf")));
    assert!(errs.iter().any(|e| e.contains("badline")));
    assert!(errs.iter().any(|e| e.contains("both")));
    assert!(errs.iter().any(|e| e.contains("badkey") && e.contains("bogus")));
    assert!(errs.iter().any(|e| e.contains("ghost")));
    assert!(errs.iter().any(|e| e.contains("badtpl") && e.contains("only {{resultPath:<id>}}")));

    let rp_tasks = vec![
        json!({"id":"find","prompt":"find","provider":"claude","model":"sonnet"}),
        json!({"id":"verify_miss","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet"}),
        json!({"id":"verify_ok","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet","mustRead":["{{resultPath:find}}"]}),
        json!({"id":"verify_idx","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet","mustRead":[{"index":"idx.json"}]}),
        json!({"id":"verify_ollama","prompt":"read {{resultPath:find}}","after":["find"],"provider":"ollama","model":"qwen"}),
    ];
    let mut rp_errs = Vec::new();
    validate_result_path_reads(
        &rp_tasks,
        &mut rp_errs,
        &|t| format!("task '{}'", t["id"].as_str().unwrap_or("?")),
        &|t| t.get("provider").and_then(|v| v.as_str()).unwrap_or("").to_string(),
    );
    assert_eq!(rp_errs.len(), 1, "only verify_miss should error; got: {rp_errs:?}");
    assert!(rp_errs[0].contains("verify_miss") && rp_errs[0].contains("{{resultPath:find}}"));
}
