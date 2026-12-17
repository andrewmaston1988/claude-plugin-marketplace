use serde_json::Value;
use std::fs;
use std::io;
use std::path::Path;

use crate::fsx;

pub const WSL_RECORD: &str = "wsl.json";

pub fn read_wsl_record(results_dir: &Path) -> Result<Option<Value>, String> {
    let file = results_dir.join(WSL_RECORD);
    let raw = match fs::read_to_string(&file) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{} is unreadable ({e}) — fix or delete it", file.display())),
    };
    let rec: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{} is unreadable ({e}) — fix or delete it", file.display()))?;
    if !rec.is_object() {
        return Err(format!("{} is not a WSL record — fix or delete it", file.display()));
    }
    Ok(Some(rec))
}

pub fn write_wsl_record(results_dir: &Path, rec: &Value) -> io::Result<()> {
    fsx::write_json_atomic(&results_dir.join(WSL_RECORD), rec)
}
