use std::sync::OnceLock;

use regex::Regex;
use rust_embed::RustEmbed;
use serde_json::{Value, json};

use crate::sha1;

pub const ICON_SIZES: &[u32] = &[180, 192, 512];
pub const MASKABLE_SIZES: &[u32] = &[192, 512];

#[derive(RustEmbed)]
#[folder = "../web/dist"]
struct DistAssets;

pub fn dist_files() -> Vec<String> {
    DistAssets::iter().map(|s| s.into_owned()).collect()
}

pub fn dist_get(path: &str) -> Option<Vec<u8>> {
    let clean = path.trim_start_matches('/');
    if clean.is_empty() || clean == ".built" {
        return None;
    }
    DistAssets::get(clean).map(|f| f.data.into_owned())
}

pub fn dist_mime(path: &str) -> String {
    mime_guess::from_path(path)
        .first_or_octet_stream()
        .essence_str()
        .to_string()
}

pub fn index_html() -> Result<String, String> {
    let bytes = DistAssets::get("index.html")
        .ok_or_else(|| "embedded web/dist/index.html missing".to_string())?;
    String::from_utf8(bytes.data.into_owned()).map_err(|e| format!("invalid utf-8 index.html: {e}"))
}

pub fn brand_bytes(name: &str) -> Option<Vec<u8>> {
    dist_get(name)
}

pub fn icon_png(size: u32, maskable: bool) -> Option<Vec<u8>> {
    let name = if maskable {
        format!("icon-maskable-{size}.png")
    } else {
        format!("icon-{size}.png")
    };
    brand_bytes(&name)
}

pub fn brand_version() -> &'static str {
    static VER: OnceLock<String> = OnceLock::new();
    VER.get_or_init(|| {
        let owned: Vec<Vec<u8>> = [
            "icon-180.png",
            "icon-192.png",
            "icon-512.png",
            "icon-maskable-192.png",
            "icon-maskable-512.png",
            "swarm-32.png",
            "swarm-textured.png",
            "swarm-nav.svg",
        ]
        .into_iter()
        .filter_map(brand_bytes)
        .collect();
        if owned.is_empty() {
            return "00000000".to_string();
        }
        let slices: Vec<&[u8]> = owned.iter().map(Vec::as_slice).collect();
        sha1::hex_slices(&slices)[..8].to_string()
    })
}

fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let unescaped = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if unescaped {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

pub fn manifest_for(token: Option<&str>) -> Value {
    let v = brand_version();
    let tok = token.filter(|t| !t.is_empty()).map(encode_uri_component);
    let start_url = match &tok {
        Some(t) => format!("/?t={t}"),
        None => "/".to_string(),
    };
    let icon_src = |base: String| match &tok {
        Some(t) => format!("{base}&t={t}"),
        None => base,
    };
    json!({
        "name": "swarm",
        "short_name": "swarm",
        "start_url": start_url,
        "display": "standalone",
        "launch_handler": { "client_mode": "navigate-existing" },
        "background_color": "#101219",
        "theme_color": "#101219",
        "icons": [
            { "src": icon_src(format!("/icon-192.png?v={v}")), "sizes": "192x192", "type": "image/png", "purpose": "any" },
            { "src": icon_src(format!("/icon-512.png?v={v}")), "sizes": "512x512", "type": "image/png", "purpose": "any" },
            { "src": icon_src(format!("/icon-maskable-512.png?v={v}")), "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
        ]
    })
}

pub fn stamp_brand_urls(html: &str, token: Option<&str>) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(<(?:link|img)\b[^>]*?\b(?:href|src))="(/(?:manifest\.webmanifest|favicon\.svg|icon-\d+\.png|swarm-32\.png|swarm-textured\.png))""#,
        )
        .unwrap()
    });
    let v = brand_version();
    let suffix = match token.filter(|t| !t.is_empty()) {
        Some(t) => format!("?v={v}&t={}", encode_uri_component(t)),
        None => format!("?v={v}"),
    };
    let replaced = re.replace_all(html, |caps: &regex::Captures| {
        format!("{}=\"{}{suffix}\"", &caps[1], &caps[2])
    });
    replaced.replace("__BRAND_V__", v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_index_html_loads_and_stamps_brand_urls() {
        let html = index_html().unwrap();
        assert!(html.contains("<html"));
        let stamped = stamp_brand_urls(
            r#"<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/favicon.svg">"#,
            Some("a b"),
        );
        assert!(stamped.contains(&format!("?v={}&t=a%20b", brand_version())));
    }

    #[test]
    fn manifest_signs_start_url_and_icons_when_token_present() {
        let m = manifest_for(Some("tok"));
        assert_eq!(m["start_url"], "/?t=tok");
        assert!(m["icons"][0]["src"].as_str().unwrap().ends_with("&t=tok"));
    }
}
