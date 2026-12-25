use serde_json::json;
use std::fs;

use swarm::log_line_filter::filter_log_line;
use swarm::md_to_html::render_markdown_to_html;
use swarm::scheduler::check_run::{CheckOutcome, run_check};
use swarm::scheduler::commit_gate::{can_edit_files, commit_ask_prompt, uncommitted_failure_message};
use swarm::scheduler::contract::{evaluate_citations, evaluate_coverage, evaluate_schema};

#[test]
fn schema_citations_coverage_and_commit_gate() {
    let schema = json!({
        "type": "object",
        "required": ["ok", "loc"],
        "properties": {
            "ok": { "type": "boolean" },
            "loc": { "type": "string" },
            "note": { "type": "string" }
        }
    });
    let good = evaluate_schema("```json\n{\"ok\":true,\"loc\":\"a.rs:2\",\"note\":null}\n```", &schema);
    assert!(good.valid, "errors: {:?}", good.errors);
    assert!(good.parsed.as_ref().unwrap().get("note").is_none());

    let bad = evaluate_schema("{\"ok\":\"nope\"}", &schema);
    assert!(!bad.valid);

    let dir = swarm::temp_dir::swarm_temp_dir("contract-test").unwrap();
    fs::write(dir.join("a.rs"), "line1\nline2\nline3\n").unwrap();

    let cites = evaluate_citations(&json!({ "loc": "a.rs:2", "bad": "a.rs:99" }), &dir);
    assert_eq!(cites.total, 2);
    assert_eq!(cites.verified, 1);
    assert_eq!(cites.refuted, vec!["a.rs:99"]);

    let transcript = format!(
        "{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"name\":\"Read\",\"input\":{{\"file_path\":\"{}\",\"offset\":1,\"limit\":3}}}}]}}}}\n",
        dir.join("a.rs").to_string_lossy().replace('\\', "/")
    );
    let cov = evaluate_coverage(&[json!({ "path": "a.rs", "start": 1, "end": 3 })], &transcript, &dir);
    assert_eq!(cov.status, "complete");
    assert_eq!(cov.read, 1);

    assert!(can_edit_files(&json!({ "provider": "claude", "allowedTools": "Edit,Read" }), "claude", &json!({})));
    assert!(!can_edit_files(&json!({ "provider": "claude", "allowedTools": "Bash,Read" }), "claude", &json!({})));
    assert!(can_edit_files(&json!({ "provider": "cursor" }), "cursor", &json!({})));
    assert!(commit_ask_prompt(Some(2), &[]).contains("2 files are uncommitted"));
    assert!(uncommitted_failure_message("swarm/w1", Some(1), 0, false, false, true, &[]).contains("UNCOMMITTED_WORK"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn log_line_filter_drops_thinking_tokens_and_strips_base64_images() {
    let drop = "{\"type\":\"system\",\"subtype\":\"thinking_tokens\",\"tokens\":10}\n";
    assert!(filter_log_line(drop).is_none());

    let img = "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"data\":\"aGVsbG8=\"}}\n";
    let filtered = filter_log_line(img).unwrap();
    assert!(filtered.contains("\"[stripped]\""));
    assert!(filtered.contains("\"bytes\":5"));
}

#[test]
fn md_to_html_escapes_xss_badges_leading_verdicts_and_protects_code_fences() {
    let md = concat!(
        "# Report <script>alert(1)</script>\n\n",
        "- **PROVEN** at `src/a.rs:10` and *operator-feel, unresolved*\n",
        "- mid-prose **PROVEN** is not a badge\n\n",
        "```\n",
        "src/code.rs:42\n",
        "```\n"
    );
    let html = render_markdown_to_html(md, "Test");
    assert!(!html.contains("<script>"));
    assert!(html.contains("&lt;script&gt;"));
    assert!(html.contains(r#"<span class="badge b-proven">PROVEN</span>"#));
    assert!(html.contains(r#"<cite class="cite">src/a.rs:10</cite>"#));
    assert!(html.contains(r#"<span class="feel">operator-feel, unresolved</span>"#));
    assert!(!html.contains(r#"<cite class="cite">src/code.rs:42</cite>"#));
}

/// The dashboard draws the same markdown with its own reader; its tests use the same file.
#[test]
fn md_to_html_and_the_dashboard_draw_lists_alike() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../web/src/app/testing/markdown-lists.json")).unwrap();
    assert!(!cases.is_empty());
    for case in &cases {
        let html = render_markdown_to_html(case["markdown"].as_str().unwrap(), "Test");
        let body = html.split("<body>").nth(1).unwrap().split("</body>").next().unwrap().replace('\n', "");
        assert_eq!(body, case["html"].as_str().unwrap(), "{}", case["markdown"]);
    }
}

#[test]
fn md_to_html_draws_tables_numbered_and_nested_lists_and_rules() {
    let md = concat!(
        "One line\nof one paragraph.\n\n",
        "| Agent | Found |\n|---|:--:|\n| find-a | `a|b` and x \\| y |\n| <b> | 2 |\n\n---\n\n",
        "2. second\n   goes on\n   - inside\n\n3. third\n\nAfter.\n\n| not a table |\n| at all |\n"
    );
    let html = render_markdown_to_html(md, "Test");
    let body = html.split("<body>").nth(1).unwrap().replace('\n', "");
    assert_eq!(
        body,
        concat!(
            "<p>One line of one paragraph.</p>",
            "<div class=\"table\"><table><thead><tr><th>Agent</th><th>Found</th></tr></thead><tbody>",
            "<tr><td>find-a</td><td><code>a|b</code> and x | y</td></tr><tr><td>&lt;b&gt;</td><td>2</td></tr></tbody></table></div>",
            "<hr><ol start=\"2\"><li>second goes on<ul><li>inside</li></ul></li><li>third</li></ol>",
            "<p>After.</p><p>| not a table | | at all |</p></body></html>"
        )
    );
}

#[test]
fn md_to_html_follows_the_dashboard_or_the_system_between_light_and_dark() {
    let html = render_markdown_to_html("# A", "Test");
    for part in ["name=\"viewport\"", "color-scheme: light dark", "[data-theme=\"dark\"] { color-scheme: dark; }", "[data-theme=\"light\"] { color-scheme: light; }"] {
        assert!(html.contains(part), "{part}");
    }
}

#[tokio::test]
async fn run_check_handles_pass_reject_and_broken() {
    let dir = swarm::temp_dir::swarm_temp_dir("check-run-test").unwrap();
    let (sh, flag) = if cfg!(windows) { ("cmd.exe", "/c") } else { ("sh", "-c") };
    let pass = run_check(
        "t1",
        &[sh.into(), flag.into(), "exit 0".into()],
        "hello",
        &dir,
        &dir,
        4000,
        10_000,
        None,
    )
    .await;
    assert_eq!(pass.outcome, CheckOutcome::Pass);
    assert_eq!(fs::read_to_string(dir.join("results/t1.check.txt")).unwrap(), "hello");

    let rej = run_check(
        "t2",
        &[sh.into(), flag.into(), "echo bad output && exit 1".into()],
        "bad",
        &dir,
        &dir,
        4000,
        10_000,
        None,
    )
    .await;
    assert_eq!(rej.outcome, CheckOutcome::Reject);
    assert!(rej.text.contains("bad output"));

    let broken = run_check(
        "t3",
        &[sh.into(), flag.into(), "exit 2".into()],
        "x",
        &dir,
        &dir,
        4000,
        10_000,
        None,
    )
    .await;
    assert_eq!(broken.outcome, CheckOutcome::Broken);

    let _ = fs::remove_dir_all(&dir);
}
