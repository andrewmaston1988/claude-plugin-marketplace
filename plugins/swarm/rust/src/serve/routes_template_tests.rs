use super::*;
use crate::serve::log::DaemonLog;
use crate::serve::routes::handle_request;
use crate::serve::routes_perf::PerfCache;
use crate::temp_dir::swarm_temp_dir;
use std::fs;
use std::path::PathBuf;

const PAGE: &str = "<title>Review &amp; fix</title><script>swarm.onUpdate((run) => {});</script>";

struct Home {
    dir: PathBuf,
    run: PathBuf,
}

impl Home {
    fn new(manifest: Value) -> Self {
        let dir = swarm_temp_dir("serve-template-").unwrap();
        let run = dir.join("output/demo/run-1");
        fs::create_dir_all(run.join("results")).unwrap();
        fs::write(run.join("manifest.json"), manifest.to_string()).unwrap();
        Self { dir, run }
    }

    fn page(&self) -> String {
        let file = self.dir.join("review.html");
        fs::write(&file, PAGE).unwrap();
        crate::template::author(&self.dir, &file).unwrap()
    }

    fn log(&self, rows: &[Value]) {
        let text: String = rows.iter().map(|r| format!("{r}\n")).collect();
        fs::write(self.run.join("run.log"), text).unwrap();
    }

    fn result(&self, id: &str, body: Value) {
        fs::write(self.run.join("results").join(format!("{id}.json")), body.to_string()).unwrap();
    }

    fn get(&self, path: &str, query: &[(&str, &str)]) -> (u16, Value) {
        let cfg = RouteConfig {
            state_dir: self.dir.clone(),
            token: None,
            ca_cert_pem: None,
            finished_per_project: 5,
            clock_ms: 1000,
            ui_poll_ms: 5000,
            usage_poll_ms: 60000,
            stats_poll_ms: 60000,
            quiet_warn_ms: 60000,
            heartbeat_ms: 15000,
            cloud_suffix: ":cloud".to_string(),
            grading: false,
            money: false,
        };
        let model = ModelHost::start(self.dir.clone(), self.dir.clone(), DaemonLog::new(&self.dir));
        let req = Request {
            method: "GET".to_string(),
            raw_url: path.to_string(),
            version: "HTTP/1.1".to_string(),
            pathname: path.to_string(),
            query: query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            headers: HashMap::new(),
        };
        let resp = handle_request(&req, &cfg, &model, None, &PerfCache::new());
        (resp.status, serde_json::from_slice(&resp.body).unwrap_or(Value::Null))
    }
}

#[test]
fn a_run_gives_its_page_as_json_and_404_without_one() {
    let home = Home::new(json!({ "tasks": [{ "id": "find" }] }));
    assert_eq!(home.get("/api/runs/demo/run-1/template", &[]).0, 404);

    let name = home.page();
    let named = json!({ "template": { "use": name, "reads": ["find"] }, "tasks": [{ "id": "find" }] });
    fs::write(home.run.join("manifest.json"), named.to_string()).unwrap();
    let (status, body) = home.get("/api/runs/demo/run-1/template", &[]);
    assert_eq!(status, 200);
    assert_eq!(body, json!({ "title": "Review & fix", "html": PAGE, "reads": ["find"] }));

    fs::remove_file(crate::template::dir(&home.dir).join(format!("{name}.html"))).unwrap();
    assert_eq!(home.get("/api/runs/demo/run-1/template", &[]).0, 404);
}

#[test]
fn answers_leave_out_unknown_ids_prompts_and_results_of_an_earlier_attempt() {
    let ids = ["done", "bad", "again", "stopped"];
    let tasks: Vec<Value> = ids.iter().map(|id| json!({ "id": id })).collect();
    let home = Home::new(json!({ "tasks": tasks }));
    let mut log = vec![json!({ "ts": "2026-12-25T06:00:00.000Z", "event": "run-start", "tasks": tasks })];
    for (id, state) in [("done", "ok"), ("bad", "failed"), ("again", "running"), ("stopped", "blocked")] {
        log.push(json!({ "ts": "2026-12-25T06:00:01.000Z", "event": "task", "id": id, "state": state }));
    }
    home.log(&log);
    home.result("done", json!({ "ok": true, "prompt": "secret prompt", "log": "x", "outputJson": { "n": 1 } }));
    home.result("bad", json!({ "ok": false, "output": "", "error": "no quota", "errorCode": "quota" }));
    home.result("again", json!({ "ok": true, "output": "old" }));
    home.result("stopped", json!({ "ok": true, "output": "old" }));
    home.result("stranger", json!({ "ok": true, "output": "not in the run" }));

    let (status, body) = home.get("/api/runs/demo/run-1/answers", &[("ids", "done,bad,again,stopped,stranger,../manifest,")]);
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({ "answers": {
            "done": { "ok": true, "output": { "n": 1 } },
            "bad": { "ok": false, "output": "", "error": "no quota", "errorCode": "quota" },
        } })
    );
    assert_eq!(home.get("/api/runs/demo/run-1/answers", &[]), (200, json!({ "answers": {} })));
}
