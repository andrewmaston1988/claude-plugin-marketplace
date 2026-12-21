use serde_json::{Value, json};
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::client::{forward_exec, service_base_url, wait_for_health};
use swarm::wsl::protocol::ExecFrame;
use swarm::wsl::service::{ServiceConfig, start_service};

async fn raw_http(port: u16, req: &str) -> (u16, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(req.as_bytes()).await.unwrap();
    let _ = s.shutdown().await;
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let text = String::from_utf8_lossy(&buf).into_owned();
    let status = text
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    (status, body)
}

#[tokio::test]
async fn security_matrix_token_rotation_ndjson_exec_and_runs() {
    let tmp = swarm_temp_dir("wsl-proto-").unwrap();
    let runs_root = tmp.join("runs");
    fs::create_dir_all(&runs_root).unwrap();
    let token_holder = Arc::new(Mutex::new("tok-initial".to_string()));
    let tok_reader = {
        let h = Arc::clone(&token_holder);
        Arc::new(move || Ok(h.lock().unwrap().clone()))
    };

    let exec_handler: swarm::wsl::service::ExecHandler = Arc::new(|req, emit, _abort| {
        Box::pin(async move {
            let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("");
            let _ = emit.send(ExecFrame::out(format!("ran:{cmd}")));
            let _ = emit.send(ExecFrame::err("warn:demo"));
            0
        })
    });

    let running = start_service(ServiceConfig {
        port: 0,
        read_token: tok_reader,
        version: "0.4.1".to_string(),
        clone_root: None,
        runs_root: Some(runs_root.clone()),
        service_dir: None,
        snapshot_min_age: Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler,
    })
    .await
    .unwrap();
    let port = running.port();

    // 426 wrong protocol
    let (st, body) = raw_http(
        port,
        &format!("GET /v9/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-initial\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 426, "{body}");
    assert!(body.contains("v1"));

    // 403 Origin header
    let (st, _) = raw_http(
        port,
        &format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://evil\r\nAuthorization: Bearer tok-initial\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 403);

    // 403 wrong Host
    let (st, _) = raw_http(
        port,
        "GET /v1/health HTTP/1.1\r\nHost: evil.example:1\r\nAuthorization: Bearer tok-initial\r\n\r\n",
    )
    .await;
    assert_eq!(st, 403);

    // 401 wrong bearer
    let (st, _) = raw_http(
        port,
        &format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer nope\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 401);

    // 200 health + token rotation without restart
    let base = service_base_url(port);
    let h = wait_for_health(&base, "tok-initial", Duration::from_secs(2))
        .await
        .unwrap();
    assert_eq!(h["protocol"], "v1");
    assert_eq!(h["version"], "0.4.1");

    *token_holder.lock().unwrap() = "tok-rotated".to_string();
    let (st, _) = raw_http(
        port,
        &format!("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-initial\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 401, "old token must fail immediately after rotation");
    assert!(
        wait_for_health(&base, "tok-rotated", Duration::from_secs(2))
            .await
            .is_ok()
    );

    // 400 non-JSON exec
    let (st, _) = raw_http(
        port,
        &format!("POST /v1/exec HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-rotated\r\nContent-Length: 4\r\n\r\n{{bad"),
    )
    .await;
    assert_eq!(st, 400);

    // 400 truncated Content-Length body (EOF before declared length)
    let (st, _) = raw_http(
        port,
        &format!("POST /v1/exec HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-rotated\r\nContent-Length: 50\r\n\r\n{{}}"),
    )
    .await;
    assert_eq!(st, 400, "truncated Content-Length body must return 400");

    // 404 unknown route
    let (st, body) = raw_http(
        port,
        &format!("GET /v1/nope HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-rotated\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 404);
    assert!(body.contains("GET /v1/nope"));

    // 200 NDJSON exec streaming
    let mut outs = Vec::new();
    let mut errs = Vec::new();
    let code = forward_exec(
        &base,
        "tok-rotated",
        &json!({ "cmd": "list", "argv": [] }),
        |l| outs.push(l.to_string()),
        |l| errs.push(l.to_string()),
    )
    .await
    .unwrap();
    assert_eq!(code, 0);
    assert_eq!(outs, vec!["ran:list"]);
    assert_eq!(errs, vec!["warn:demo"]);

    // /runs stop on unstarted run -> 409
    let unstarted = runs_root.join("k1").join("r1");
    fs::create_dir_all(&unstarted).unwrap();
    let (st, _) = raw_http(
        port,
        &format!("POST /v1/runs/k1/r1/stop HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer tok-rotated\r\nContent-Length: 0\r\n\r\n"),
    )
    .await;
    assert_eq!(st, 409);

    running.shutdown();
    let _ = fs::remove_dir_all(&tmp);
}
