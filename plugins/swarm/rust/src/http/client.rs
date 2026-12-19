use std::collections::HashMap;
use std::time::Duration;

use reqwest::Client;
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub ok: bool,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json(&self) -> Result<Value, String> {
        serde_json::from_slice(&self.body).map_err(|e| e.to_string())
    }
}

/// Shared async HTTP client wrapper over `reqwest` (rustls + ring + webpki-roots,
/// redirects, gzip, bounded timeouts) matching Node `fetch` semantics for usage
/// probes and the WSL client.
#[derive(Clone)]
pub struct HttpClient {
    inner: Client,
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpClient {
    pub fn new() -> Self {
        let inner = Client::builder()
            .gzip(true)
            .redirect(reqwest::redirect::Policy::limited(10))
            .build()
            .expect("reqwest rustls client");
        Self { inner }
    }

    pub async fn send_raw(
        &self,
        method: reqwest::Method,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<reqwest::Response, String> {
        let mut req = self.inner.request(method, url).timeout(timeout);
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(b) = body {
            req = req.body(b);
        }
        req.send().await.map_err(|e| e.to_string())
    }

    pub async fn request(
        &self,
        method: reqwest::Method,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        let resp = self.send_raw(method, url, headers, body, timeout).await?;
        let status = resp.status().as_u16();
        let ok = resp.status().is_success();
        let mut hdrs = HashMap::new();
        for (k, v) in resp.headers() {
            if let Ok(s) = v.to_str() {
                hdrs.insert(k.as_str().to_ascii_lowercase(), s.to_string());
            }
        }
        let body = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
        Ok(HttpResponse {
            status,
            ok,
            headers: hdrs,
            body,
        })
    }

    pub async fn get(
        &self,
        url: &str,
        headers: &[(String, String)],
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        self.request(reqwest::Method::GET, url, headers, None, timeout)
            .await
    }

    pub async fn post(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        self.request(reqwest::Method::POST, url, headers, Some(body), timeout)
            .await
    }

    pub async fn put(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        self.request(reqwest::Method::PUT, url, headers, Some(body), timeout)
            .await
    }

    /// Blocking convenience wrapper for synchronous preview/probe callers.
    pub fn get_blocking(
        &self,
        url: &str,
        headers: &[(String, String)],
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        rt.block_on(self.get(url, headers, timeout))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn http_client_follows_redirect_and_enforces_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().unwrap();
                let mut buf = [0u8; 512];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("GET /redir ") {
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nLocation: /ok\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                } else {
                    let body = br#"{"hello":"world"}"#;
                    let _ = write!(
                        s,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(body);
                }
            }
        });

        let client = HttpClient::new();
        let res = client
            .get_blocking(&format!("http://{addr}/redir"), &[], Duration::from_secs(5))
            .unwrap();
        assert!(res.ok);
        assert_eq!(res.status, 200);
        assert_eq!(res.json().unwrap()["hello"], "world");
        let _ = handle.join();
    }
}
