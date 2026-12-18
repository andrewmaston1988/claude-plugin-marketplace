use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Value, json};

use crate::sha1;

pub const ICON_SIZES: &[u32] = &[180, 192, 512];
pub const MASKABLE_SIZES: &[u32] = &[192, 512];

const PAGE_HTML: &str = include_str!("../../../src/serve/page.html");
const DESKTOP_CSS: &str = include_str!("../../../src/serve/desktop.css");
const COMPONENTS_JS: &str = include_str!("../../../src/serve/components.js");
const PROVIDER_NAMES_JS: &str = include_str!("../../../src/serve/provider-names.js");
const LOGOS_JS: &str = include_str!("../../../src/serve/logos.js");
const PERF_JS: &str = include_str!("../../../src/serve/perf.js");
const DESKTOP_JS: &str = include_str!("../../../src/serve/desktop.js");
const LIVE_JS: &str = include_str!("../../../src/serve/live.js");

const LOGO_CLAUDE: &str = include_str!("../../../src/serve/logos/claude.svg");
const LOGO_CODEX: &str = include_str!("../../../src/serve/logos/codex.svg");
const LOGO_OLLAMA: &str = include_str!("../../../src/serve/logos/ollama.svg");
const LOGO_CURSOR: &str = include_str!("../../../src/serve/logos/cursor.svg");
const LOGO_ANTIGRAVITY: &str = include_str!("../../../src/serve/logos/antigravity.svg");

const ICON_180: &[u8] = include_bytes!("../../../src/serve/brand/icon-180.png");
const ICON_192: &[u8] = include_bytes!("../../../src/serve/brand/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../../../src/serve/brand/icon-512.png");
const ICON_MASKABLE_192: &[u8] = include_bytes!("../../../src/serve/brand/icon-maskable-192.png");
const ICON_MASKABLE_512: &[u8] = include_bytes!("../../../src/serve/brand/icon-maskable-512.png");
const SWARM_32: &[u8] = include_bytes!("../../../src/serve/brand/swarm-32.png");
const SWARM_TEXTURED: &[u8] = include_bytes!("../../../src/serve/brand/swarm-textured.png");
const SWARM_NAV_SVG: &[u8] = include_bytes!("../../../src/serve/brand/swarm-nav.svg");
const SWARM_SVG: &[u8] = include_bytes!("../../../src/serve/brand/swarm.svg");

pub fn brand_bytes(name: &str) -> Option<&'static [u8]> {
    match name {
        "icon-180.png" => Some(ICON_180),
        "icon-192.png" => Some(ICON_192),
        "icon-512.png" => Some(ICON_512),
        "icon-maskable-192.png" => Some(ICON_MASKABLE_192),
        "icon-maskable-512.png" => Some(ICON_MASKABLE_512),
        "swarm-32.png" => Some(SWARM_32),
        "swarm-textured.png" => Some(SWARM_TEXTURED),
        "swarm-nav.svg" => Some(SWARM_NAV_SVG),
        "swarm.svg" => Some(SWARM_SVG),
        _ => None,
    }
}

pub fn icon_png(size: u32, maskable: bool) -> Option<&'static [u8]> {
    let name = if maskable {
        format!("icon-maskable-{size}.png")
    } else {
        format!("icon-{size}.png")
    };
    brand_bytes(&name)
}

pub fn js_asset(path: &str) -> Option<&'static str> {
    match path {
        "/perf.js" => Some(PERF_JS),
        "/desktop.js" => Some(DESKTOP_JS),
        "/live.js" => Some(LIVE_JS),
        _ => None,
    }
}

fn inline_body(name: &str) -> Option<&'static str> {
    match name {
        "page.html" => Some(PAGE_HTML),
        "desktop.css" => Some(DESKTOP_CSS),
        "components.js" => Some(COMPONENTS_JS),
        "provider-names.js" => Some(PROVIDER_NAMES_JS),
        "logos.js" => Some(LOGOS_JS),
        "perf.js" => Some(PERF_JS),
        "desktop.js" => Some(DESKTOP_JS),
        "live.js" => Some(LIVE_JS),
        _ => None,
    }
}

pub fn inline_page_html(
    page: &str,
    overrides: &std::collections::HashMap<String, String>,
) -> Result<String, String> {
    static MARKER: OnceLock<Regex> = OnceLock::new();
    static CLOSING: OnceLock<Regex> = OnceLock::new();
    let marker = MARKER.get_or_init(|| Regex::new(r"/\*@inline ([\w.-]+)\*/").unwrap());
    let closing = CLOSING.get_or_init(|| Regex::new(r"(?i)</(script|style)").unwrap());

    let mut out = String::with_capacity(page.len() + 32_768);
    let mut last = 0;
    for cap in marker.captures_iter(page) {
        let m = cap.get(0).unwrap();
        let name = cap.get(1).unwrap().as_str();
        out.push_str(&page[last..m.start()]);
        let body: &str = overrides
            .get(name)
            .map(String::as_str)
            .or_else(|| inline_body(name))
            .ok_or_else(|| format!("unknown inline asset: {name}"))?;
        if closing.is_match(body) {
            return Err(format!(
                "{name} cannot be inlined: it contains a closing </script> or </style>"
            ));
        }
        out.push_str(body);
        last = m.end();
    }
    out.push_str(&page[last..]);
    Ok(out)
}

pub fn page_html_from(page: &str) -> Result<String, String> {
    inline_page_html(page, &std::collections::HashMap::new())
}

pub fn page_html() -> Result<String, String> {
    page_html_from(PAGE_HTML)
}

pub fn brand_version() -> &'static str {
    static VER: OnceLock<String> = OnceLock::new();
    VER.get_or_init(|| {
        let parts: Vec<&[u8]> = [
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
        sha1::hex_slices(&parts)[..8].to_string()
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

pub fn logos_script() -> &'static str {
    static SCRIPT: OnceLock<String> = OnceLock::new();
    SCRIPT.get_or_init(|| {
        let marks = json!({
            "claude": LOGO_CLAUDE,
            "codex": LOGO_CODEX,
            "ollama": LOGO_OLLAMA,
            "cursor": LOGO_CURSOR,
            "antigravity": LOGO_ANTIGRAVITY,
        });
        let serialized = serde_json::to_string(&marks).unwrap_or_else(|_| "{}".to_string());
        format!(
            "{PROVIDER_NAMES_JS}\n{}",
            LOGOS_JS.replace("__SWARM_LOGO_SVGS__", &serialized)
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_html_inlines_assets_and_stamps_brand_urls() {
        let html = page_html().unwrap();
        assert!(!html.contains("/*@inline"));
        let stamped = stamp_brand_urls(&html, Some("a b"));
        assert!(stamped.contains(&format!("?v={}&t=a%20b", brand_version())));
        assert!(!stamped.contains("__BRAND_V__"));
    }

    #[test]
    fn manifest_signs_start_url_and_icons_when_token_present() {
        let m = manifest_for(Some("tok"));
        assert_eq!(m["start_url"], "/?t=tok");
        assert!(m["icons"][0]["src"].as_str().unwrap().ends_with("&t=tok"));
    }
}
