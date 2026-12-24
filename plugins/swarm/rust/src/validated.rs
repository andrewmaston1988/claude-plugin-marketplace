use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};

use crate::clock;
use crate::fsx;
use crate::json as js_json;
use crate::markers;
use crate::sha256;

static NONCE: AtomicU64 = AtomicU64::new(0);

pub fn validated_dir(home: &Path) -> PathBuf {
    home.join("validated")
}

pub fn token_path(home: &Path, key: &str) -> PathBuf {
    validated_dir(home).join(key)
}

/// Port of `validationKey(files, args)` (`src/validated.mjs:28-38`):
/// SHA-256 over length-prefixed raw file bytes in load order plus `JSON.stringify(canonicalize(args))`.
pub fn validation_key(files: &[PathBuf], args: Option<&Value>) -> io::Result<String> {
    let mut buf = Vec::new();
    for file in files {
        let bytes = fs::read(file)?;
        buf.extend_from_slice(format!("{}\n", bytes.len()).as_bytes());
        buf.extend_from_slice(&bytes);
    }
    let json = match args {
        Some(v) => js_json::to_canonical_json_js(v),
        None => "null".to_string(),
    };
    buf.extend_from_slice(json.as_bytes());
    Ok(sha256::hex(&buf))
}

/// 12 hex chars (48 bits) matching `mintToken()` (`src/validated.mjs:42-44`).
fn mint_token() -> String {
    let mut seed = Vec::with_capacity(32);
    seed.extend_from_slice(&std::process::id().to_le_bytes());
    seed.extend_from_slice(&clock::now_ms().to_le_bytes());
    seed.extend_from_slice(&NONCE.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    let addr = (&seed as *const Vec<u8>) as usize;
    seed.extend_from_slice(&addr.to_le_bytes());
    sha256::prefix(&seed)
}

/// Port of `issueToken(key)` (`src/validated.mjs:58-63`).
pub fn issue_token(home: &Path, key: &str) -> io::Result<String> {
    markers::sweep_spent(home, markers::SPENT_MAX_AGE_MS);
    let token = mint_token();
    let body = format!(
        "{}\n",
        js_json::to_string_js(&json!({ "token": token, "issuedAt": clock::now_iso() }))
    );
    fsx::write_text_atomic(&token_path(home, key), &body)?;
    Ok(token)
}

/// Port of `consumeToken(key, token)` (`src/validated.mjs:69-82`).
pub fn consume_token(home: &Path, key: &str, token: &str) -> bool {
    let path = token_path(home, key);
    let Some(stored) = fsx::read_json(&path)
        .and_then(|v| v.get("token").and_then(Value::as_str).map(str::to_string))
    else {
        return false;
    };
    if token != stored {
        return false;
    }
    let _ = fs::remove_file(&path);
    markers::mark_spent(home, &stored);
    true
}

/// The manifest spelling the caller used. The WSL service runs a staged translated copy
/// that it deletes with the run, so the `confirm:` line must name the caller's file.
pub fn display_manifest_ref(manifest_ref: &str) -> String {
    std::env::var("SWARM_CONFIRM_REF")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| manifest_ref.to_string())
}

/// Port of `confirmLine(ref, args, token)` (`src/validated.mjs:87-90`).
pub fn confirm_line(manifest_ref: &str, args: Option<&Value>, token: &str) -> String {
    let manifest_ref = display_manifest_ref(manifest_ref);
    let manifest_ref = manifest_ref.as_str();
    let shown = match args {
        Some(a) if !a.is_null() => {
            let escaped = js_json::to_string_js(a).replace('\'', "'\\''");
            format!("{manifest_ref} --args '{escaped}'")
        }
        _ => manifest_ref.to_string(),
    };
    format!("confirm: swarm run {shown} --confirm {token}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;

    #[test]
    fn issue_consume_and_replay_refusal() {
        let dir = swarm_temp_dir("validated-").unwrap();
        let manifest = dir.join("m.json");
        fs::write(&manifest, b"{\"tasks\":[]}\n").unwrap();

        let key = validation_key(&[manifest], Some(&json!({ "b": 2, "a": 1 }))).unwrap();
        assert_eq!(key.len(), 64);

        let tok = issue_token(&dir, &key).unwrap();
        assert_eq!(tok.len(), 12);
        assert!(!consume_token(&dir, &key, "wrongtoken00"));
        assert!(consume_token(&dir, &key, &tok));
        assert!(!consume_token(&dir, &key, &tok));
        assert!(markers::is_spent(&dir, &tok));

        let line = confirm_line("demo.json", Some(&json!({ "k": "a'b" })), &tok);
        assert_eq!(
            line,
            format!("confirm: swarm run demo.json --args '{{\"k\":\"a'\\''b\"}}' --confirm {tok}")
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
