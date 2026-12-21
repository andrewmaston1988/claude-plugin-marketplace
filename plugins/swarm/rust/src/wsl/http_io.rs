use serde_json::{Value, json};
use std::collections::HashMap;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

pub(crate) struct ParsedHead {
    pub method: String,
    pub target: String,
    pub headers: HashMap<String, String>,
    pub leftover: Vec<u8>,
}

use crate::http::server::{percent_decode as http_percent_decode, reason_phrase};

pub(crate) fn percent_decode(s: &str) -> Result<String, ()> {
    http_percent_decode(s).ok_or(())
}

pub(crate) fn is_chunked(headers: &HashMap<String, String>) -> bool {
    headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
}

pub(crate) async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: Option<&str>,
    extra_headers: &[(String, String)],
    body: &[u8],
) {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", reason_phrase(status));
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    let _ = stream.write_all(head.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
}

pub(crate) async fn write_json(stream: &mut TcpStream, status: u16, body: &Value) {
    let mut bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    bytes.push(b'\n');
    write_response(stream, status, Some("application/json"), &[], &bytes).await;
}

pub(crate) async fn refuse(stream: &mut TcpStream, status: u16, error: &str) {
    write_json(stream, status, &json!({ "error": error })).await;
}

/// Read only the HTTP/1.1 request line and headers (up to 64 KiB), returning any already-buffered
/// body bytes in `leftover` so callers can either enforce a body cap or stream directly.
pub(crate) async fn read_http_head(stream: &mut TcpStream) -> Result<Option<ParsedHead>, u16> {
    let mut buf = Vec::new();
    let mut tmp = vec![0u8; 8192];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return Err(400);
        }
        let n = stream.read(&mut tmp).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| 400u16)?;
    let mut lines = head_str.split("\r\n");
    let first = lines.next().ok_or(400u16)?;
    let mut parts = first.split_whitespace();
    let method = parts.next().ok_or(400u16)?.to_string();
    let target = parts.next().ok_or(400u16)?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let leftover = buf[header_end + 4..].to_vec();
    Ok(Some(ParsedHead {
        method,
        target,
        headers,
        leftover,
    }))
}

/// Stream an HTTP/1.1 request body (`Transfer-Encoding: chunked` or `Content-Length`) directly
/// into `writer` with optional `max_body` cap (`None` for unbounded streaming on `/v1/git/*`).
pub(crate) async fn stream_body_to_writer<R, W>(
    reader: &mut R,
    headers: &HashMap<String, String>,
    leftover: Vec<u8>,
    writer: &mut W,
    max_body: Option<usize>,
) -> Result<usize, u16>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    if is_chunked(headers) {
        return stream_chunked_body(reader, leftover, writer, max_body).await;
    }
    let content_len: usize = match headers.get("content-length") {
        Some(raw) => raw.parse::<usize>().map_err(|_| 400u16)?,
        None => 0,
    };
    if let Some(limit) = max_body
        && content_len > limit
    {
        return Err(413);
    }
    if content_len == 0 {
        return Ok(0);
    }
    let mut written = 0usize;
    if !leftover.is_empty() {
        let take = leftover.len().min(content_len);
        writer.write_all(&leftover[..take]).await.map_err(|_| 500u16)?;
        written += take;
    }
    let mut tmp = vec![0u8; 64 * 1024];
    while written < content_len {
        let want = (content_len - written).min(tmp.len());
        let n = reader.read(&mut tmp[..want]).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        writer.write_all(&tmp[..n]).await.map_err(|_| 500u16)?;
        written += n;
    }
    Ok(written)
}

async fn fill_until<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    min_len: usize,
) -> Result<bool, u16> {
    let mut tmp = vec![0u8; 64 * 1024];
    while buf.len() < min_len {
        let n = reader.read(&mut tmp).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Ok(false);
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    Ok(true)
}

async fn read_crlf_line<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> Result<String, u16> {
    let mut tmp = vec![0u8; 8192];
    loop {
        if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
            let line = std::str::from_utf8(&buf[..pos])
                .map_err(|_| 400u16)?
                .to_string();
            buf.drain(..pos + 2);
            return Ok(line);
        }
        if buf.len() > 16 * 1024 {
            return Err(400);
        }
        let n = reader.read(&mut tmp).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

async fn stream_chunked_body<R, W>(
    reader: &mut R,
    mut buf: Vec<u8>,
    writer: &mut W,
    max_body: Option<usize>,
) -> Result<usize, u16>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut total = 0usize;
    let mut tmp = vec![0u8; 64 * 1024];
    loop {
        let size_line = read_crlf_line(reader, &mut buf).await?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex_part, 16).map_err(|_| 400u16)?;
        if chunk_size == 0 {
            // Drain trailing headers until empty CRLF line (tolerating EOF).
            loop {
                match read_crlf_line(reader, &mut buf).await {
                    Ok(line) if line.is_empty() => break,
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
            return Ok(total);
        }
        if let Some(limit) = max_body
            && total.saturating_add(chunk_size) > limit
        {
            return Err(413);
        }
        let mut remaining = chunk_size;
        while remaining > 0 {
            if !buf.is_empty() {
                let take = buf.len().min(remaining);
                writer.write_all(&buf[..take]).await.map_err(|_| 500u16)?;
                buf.drain(..take);
                remaining -= take;
                total += take;
            } else {
                let want = remaining.min(tmp.len());
                let n = reader.read(&mut tmp[..want]).await.map_err(|_| 400u16)?;
                if n == 0 {
                    return Err(400);
                }
                writer.write_all(&tmp[..n]).await.map_err(|_| 500u16)?;
                remaining -= n;
                total += n;
            }
        }
        // Consume the CRLF terminating the chunk payload.
        if !fill_until(reader, &mut buf, 2).await? || &buf[..2] != b"\r\n" {
            return Err(400);
        }
        buf.drain(..2);
    }
}

/// Read a bounded HTTP/1.1 request body into memory (`Content-Length` or `Transfer-Encoding: chunked`).
pub(crate) async fn read_http_body(
    stream: &mut TcpStream,
    headers: &HashMap<String, String>,
    leftover: Vec<u8>,
    max_body: usize,
) -> Result<Vec<u8>, u16> {
    let mut body = Vec::new();
    stream_body_to_writer(stream, headers, leftover, &mut body, Some(max_body)).await?;
    Ok(body)
}
