use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::wsl::http_io::{is_chunked, stream_body_to_writer};
use crate::wsl::protocol::MAX_CGI_HEADER_BYTES;
use crate::wsl::repos::SNAPSHOT_REF_PREFIX;

#[derive(Debug, Clone)]
pub struct CgiResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    for i in 0..buf.len() {
        if i + 3 < buf.len()
            && buf[i] == b'\r'
            && buf[i + 1] == b'\n'
            && buf[i + 2] == b'\r'
            && buf[i + 3] == b'\n'
        {
            return Some((i, 4));
        }
        if i + 1 < buf.len() && buf[i] == b'\n' && buf[i + 1] == b'\n' {
            return Some((i, 2));
        }
    }
    None
}

/// Execute `git http-backend` CGI bridge (`src/wsl/git-http.mjs:39-88`) with streaming stdin.
/// Streams both `Transfer-Encoding: chunked` and `Content-Length` bodies concurrently with
/// reading stdout so large repo pushes (> 128 MiB) never OOM, hit body caps, or pipe-deadlock.
pub async fn serve_git_stream<R: AsyncRead + Unpin>(
    method: &str,
    headers: &HashMap<String, String>,
    reader: &mut R,
    leftover: Vec<u8>,
    clone: &Path,
    endpoint: &str,
    query: &str,
) -> Result<CgiResponse, String> {
    let translated = clone
        .join(endpoint.trim_start_matches('/'))
        .to_string_lossy()
        .replace('\\', "/");

    let chunked = is_chunked(headers);
    let mut cmd = Command::new("git");
    cmd.args([
        "-c",
        "http.getanyfile=false",
        "-c",
        "receive.hideRefs=refs/",
        "-c",
        &format!("receive.hideRefs=!{SNAPSHOT_REF_PREFIX}"),
        "http-backend",
    ])
    .current_dir(clone)
    .env_remove("GIT_PROJECT_ROOT")
    .env_remove("GIT_PROTOCOL")
    .env("GIT_HTTP_EXPORT_ALL", "1")
    .env("PATH_TRANSLATED", translated)
    .env("REQUEST_METHOD", method)
    .env("QUERY_STRING", query)
    .env("REMOTE_USER", "swarm")
    .env("REMOTE_ADDR", "127.0.0.1")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);

    for (hdr, env_key) in [
        ("content-type", "CONTENT_TYPE"),
        ("content-length", "CONTENT_LENGTH"),
        ("content-encoding", "HTTP_CONTENT_ENCODING"),
        ("git-protocol", "HTTP_GIT_PROTOCOL"),
    ] {
        // When decoding Transfer-Encoding: chunked on the fly, omit CONTENT_LENGTH so
        // git http-backend reads stdin until EOF.
        if chunked && hdr == "content-length" {
            cmd.env_remove(env_key);
            continue;
        }
        if let Some(val) = headers.get(hdr) {
            cmd.env(env_key, val);
        } else {
            cmd.env_remove(env_key);
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn git http-backend: {e}"))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "git http-backend missing stdin".to_string())?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "git http-backend missing stdout".to_string())?;

    let write_fut = async {
        let res = stream_body_to_writer(reader, headers, leftover, &mut stdin, None).await;
        let _ = stdin.shutdown().await;
        drop(stdin);
        res
    };

    let read_fut = async move {
        let mut raw = Vec::new();
        let mut header_end: Option<(usize, usize)> = None;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = stdout
                .read(&mut chunk)
                .await
                .map_err(|e| format!("read git http-backend stdout: {e}"))?;
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&chunk[..n]);
            if header_end.is_none() {
                if let Some(pos) = find_header_end(&raw) {
                    if pos.0 > MAX_CGI_HEADER_BYTES {
                        return Err("Git sent oversized CGI headers".to_string());
                    }
                    header_end = Some(pos);
                } else if raw.len() > MAX_CGI_HEADER_BYTES {
                    return Err("Git sent oversized CGI headers".to_string());
                }
            }
        }
        Ok((raw, header_end))
    };

    let (write_res, read_res) = tokio::join!(write_fut, read_fut);
    let _ = child.wait().await;
    if let Err(code) = write_res
        && code < 500
    {
        return Err(format!("HTTP {code}: malformed or truncated Git request body"));
    }
    let (raw, header_end) = read_res?;

    let Some((sep_idx, sep_len)) = header_end else {
        return Err("Git ended the response before sending CGI headers".to_string());
    };

    let hdr_text = String::from_utf8_lossy(&raw[..sep_idx]);
    let mut status: u16 = 200;
    let mut resp_headers = Vec::new();
    for line in hdr_text.lines() {
        let line = line.trim_end_matches('\r');
        let Some((name, val)) = line.split_once(':') else {
            return Err("Git sent a malformed CGI header".to_string());
        };
        if name.is_empty() {
            return Err("Git sent a malformed CGI header".to_string());
        }
        let lower = name.to_ascii_lowercase();
        let trimmed = val.trim().to_string();
        if lower == "status" {
            let code_s = trimmed.split_whitespace().next().unwrap_or("");
            status = code_s
                .parse::<u16>()
                .map_err(|_| "Git sent a malformed CGI Status header".to_string())?;
        } else {
            resp_headers.push((lower, trimmed));
        }
    }

    Ok(CgiResponse {
        status,
        headers: resp_headers,
        body: raw[sep_idx + sep_len..].to_vec(),
    })
}
