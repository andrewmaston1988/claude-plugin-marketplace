use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
use std::sync::Arc;

use rustls::ServerConfig;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};

/// Cap HTTP request header block at 8 KiB (matches Node's dashboard GET-only contract).
pub const MAX_HEADER_BYTES: usize = 8 * 1024;
pub const KEEP_ALIVE_TIMEOUT_SECS: u64 = 10;
pub const MAX_KEEP_ALIVE_REQS: usize = 100;

#[derive(Debug, Clone)]
pub struct Request {
    pub method: String,
    pub raw_url: String,
    pub version: String,
    pub pathname: String,
    pub query: Vec<(String, String)>,
    pub headers: HashMap<String, String>,
}

impl Request {
    pub fn query_get(&self, key: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn query_all(&self, key: &str) -> Vec<String> {
        self.query
            .iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .collect()
    }
}

#[derive(Debug, Clone)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn json(status: u16, body: &serde_json::Value) -> Self {
        Self::new(
            status,
            "application/json; charset=utf-8",
            serde_json::to_vec(body).unwrap_or_default(),
        )
    }

    pub fn text(status: u16, content_type: &str, body: impl Into<Vec<u8>>) -> Self {
        Self::new(status, content_type, body.into())
    }

    pub fn new(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: vec![
                ("content-type".to_string(), content_type.to_string()),
                ("cache-control".to_string(), "no-store".to_string()),
            ],
            body,
        }
    }

    pub fn with_cache(mut self, value: &str) -> Self {
        if let Some((_, v)) = self.headers.iter_mut().find(|(k, _)| k == "cache-control") {
            *v = value.to_string();
        } else {
            self.headers
                .push(("cache-control".to_string(), value.to_string()));
        }
        self
    }
}

pub fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        426 => "Upgrade Required",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

pub fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn parse_query(qs: &str) -> Vec<(String, String)> {
    if qs.is_empty() {
        return Vec::new();
    }
    qs.split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let dec = |part: &str| {
                let plus = part.replace('+', " ");
                percent_decode(&plus).unwrap_or(plus)
            };
            (dec(k), dec(v))
        })
        .collect()
}

/// Normalize a request target path the way `new URL(req.url, "http://x")` does:
/// strip query/fragment, collapse `.` and `..` segments (including `%2e` / `%2e%2e`),
/// and preserve a trailing slash when dot-segments collapse at the end.
pub fn split_url(raw: &str) -> (String, Vec<(String, String)>) {
    let without_hash = raw.split('#').next().unwrap_or(raw);
    let (raw_path, raw_query) = without_hash.split_once('?').unwrap_or((without_hash, ""));
    let mut segs: Vec<&str> = Vec::new();
    let mut trailing_slash = raw_path.ends_with('/');
    for part in raw_path.split('/') {
        if part.is_empty() {
            continue;
        }
        let lower = part.to_ascii_lowercase();
        if lower == "." || lower == "%2e" {
            trailing_slash = true;
            continue;
        }
        if lower == ".." || lower == "%2e." || lower == ".%2e" || lower == "%2e%2e" {
            segs.pop();
            trailing_slash = true;
            continue;
        }
        trailing_slash = false;
        segs.push(part);
    }
    let mut path = String::from("/");
    path.push_str(&segs.join("/"));
    if trailing_slash && !path.ends_with('/') {
        path.push('/');
    }
    (path, parse_query(raw_query))
}

pub fn read_request<R: Read>(stream: R) -> io::Result<Option<Request>> {
    let mut reader = BufReader::new(stream);
    read_request_buffered(&mut reader)
}

pub fn read_request_buffered<R: Read>(reader: &mut BufReader<R>) -> io::Result<Option<Request>> {
    let mut line = String::new();
    let n = reader
        .by_ref()
        .take((MAX_HEADER_BYTES + 1) as u64)
        .read_line(&mut line)?;
    if n == 0 {
        return Ok(None);
    }
    let mut total = n;
    if total > MAX_HEADER_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too large"));
    }
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    let mut parts = trimmed.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let raw_url = parts.next().unwrap_or("/").to_string();
    let version = parts.next().unwrap_or("HTTP/1.1").to_string();
    let mut headers = HashMap::new();
    let mut terminated = false;
    loop {
        line.clear();
        let rem = (MAX_HEADER_BYTES + 1).saturating_sub(total) as u64;
        let m = reader.by_ref().take(rem).read_line(&mut line)?;
        if m == 0 {
            break;
        }
        total += m;
        if total > MAX_HEADER_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "headers too large"));
        }
        let h = line.trim_end_matches(&['\r', '\n'][..]);
        if h.is_empty() {
            terminated = true;
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    if !terminated {
        return Ok(None);
    }
    let (pathname, query) = split_url(&raw_url);
    Ok(Some(Request {
        method,
        raw_url,
        version,
        pathname,
        query,
        headers,
    }))
}

pub fn wants_keep_alive(req: &Request) -> bool {
    if req.headers.contains_key("transfer-encoding") {
        return false;
    }
    if let Some(cl) = req.headers.get("content-length") {
        if cl.trim() != "0" {
            return false;
        }
    }
    let conn = req
        .headers
        .get("connection")
        .map(|v| v.to_ascii_lowercase())
        .unwrap_or_default();
    if conn.contains("close") {
        return false;
    }
    if req.version.eq_ignore_ascii_case("HTTP/1.0") {
        return conn.contains("keep-alive");
    }
    true
}

pub fn write_response<W: Write>(stream: &mut W, resp: &Response) -> io::Result<()> {
    write_response_keep_alive(stream, resp, false)
}

pub fn write_response_keep_alive<W: Write>(
    stream: &mut W,
    resp: &Response,
    keep_alive: bool,
) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {} {}\r\n",
        resp.status,
        reason_phrase(resp.status)
    )?;
    for (k, v) in &resp.headers {
        write!(stream, "{k}: {v}\r\n")?;
    }
    write!(stream, "content-length: {}\r\n", resp.body.len())?;
    if keep_alive {
        write!(
            stream,
            "connection: keep-alive\r\nkeep-alive: timeout={KEEP_ALIVE_TIMEOUT_SECS}, max={MAX_KEEP_ALIVE_REQS}\r\n\r\n"
        )?;
    } else {
        write!(stream, "connection: close\r\n\r\n")?;
    }
    stream.write_all(&resp.body)?;
    stream.flush()
}

pub fn write_sse_headers<W: Write>(stream: &mut W) -> io::Result<()> {
    stream.write_all(
        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-store\r\nconnection: keep-alive\r\n\r\n: connected\n\n",
    )?;
    stream.flush()
}

pub fn build_tls_config(cert_pem: &str, key_pem: &str) -> Result<Arc<ServerConfig>, String> {
    let mut cert_reader = Cursor::new(cert_pem.as_bytes());
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("invalid TLS cert PEM: {e}"))?;
    if certs.is_empty() {
        return Err("no certificates found in TLS cert PEM".to_string());
    }
    let mut key_reader = Cursor::new(key_pem.as_bytes());
    let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut key_reader)
        .map_err(|e| format!("invalid TLS key PEM: {e}"))?
        .ok_or_else(|| "no private key found in TLS key PEM".to_string())?;
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS protocol config failed: {e}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("TLS cert/key pair rejected: {e}"))?;
    Ok(Arc::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_url_collapses_encoded_dot_segments_with_trailing_slash() {
        let (path, q) = split_url("/api/runs/proj/%2e%2e?t=abc&expand=foo");
        assert_eq!(path, "/api/runs/");
        assert_eq!(
            q,
            vec![
                ("t".into(), "abc".into()),
                ("expand".into(), "foo".into())
            ]
        );
    }

    #[test]
    fn read_and_write_http_roundtrip() {
        let raw = b"GET /api/runs?expand=a+b HTTP/1.1\r\nHost: localhost\r\n\r\n";
        let req = read_request(&raw[..]).unwrap().unwrap();
        assert_eq!(req.method, "GET");
        assert_eq!(req.pathname, "/api/runs");
        assert_eq!(req.query_get("expand"), Some("a b"));

        let mut out = Vec::new();
        write_response(&mut out, &Response::json(200, &serde_json::json!({"ok": true}))).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(text.ends_with("{\"ok\":true}"));
    }

    #[test]
    fn keep_alive_reads_multiple_requests_and_rejects_truncated_or_bodied() {
        let pipelined = b"GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nConnection: close\r\n\r\n";
        let mut reader = BufReader::new(&pipelined[..]);
        let r1 = read_request_buffered(&mut reader).unwrap().unwrap();
        assert_eq!(r1.pathname, "/a");
        assert!(wants_keep_alive(&r1));
        let r2 = read_request_buffered(&mut reader).unwrap().unwrap();
        assert_eq!(r2.pathname, "/b");
        assert!(!wants_keep_alive(&r2));
        assert!(read_request_buffered(&mut reader).unwrap().is_none());

        // Truncated headers (EOF before blank line) return None, not a partial request.
        let truncated = b"GET /a HTTP/1.1\r\nHost: x\r\n";
        assert!(read_request(&truncated[..]).unwrap().is_none());

        // Non-zero Content-Length or HTTP/1.0 without keep-alive disables keep-alive.
        let with_body = read_request(&b"POST /a HTTP/1.1\r\nContent-Length: 4\r\n\r\n"[..])
            .unwrap()
            .unwrap();
        assert!(!wants_keep_alive(&with_body));
        let http10 = read_request(&b"GET /a HTTP/1.0\r\nHost: x\r\n\r\n"[..])
            .unwrap()
            .unwrap();
        assert!(!wants_keep_alive(&http10));
    }
}
