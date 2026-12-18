use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::clock;

static SEQ: AtomicU64 = AtomicU64::new(0);

/// Port of `swarmTempDir(prefix)` (`src/temp-dir.mjs:8-12`): creates a unique
/// directory under `<tmpdir>/swarm/<prefix>...` so leftovers are findable in one place.
pub fn swarm_temp_dir(prefix: &str) -> io::Result<PathBuf> {
    swarm_temp_dir_in(&std::env::temp_dir(), prefix)
}

pub fn swarm_temp_dir_in(base_tmp: &Path, prefix: &str) -> io::Result<PathBuf> {
    let parent = base_tmp.join("swarm");
    fs::create_dir_all(&parent)?;
    let pid = std::process::id();
    for _ in 0..64 {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!("{prefix}{pid}-{}-{n}", clock::now_ms()));
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate unique swarm temp dir",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_unique_dir_under_swarm_parent() {
        let d1 = swarm_temp_dir("unit-test-").unwrap();
        let d2 = swarm_temp_dir("unit-test-").unwrap();
        assert_ne!(d1, d2);
        assert_eq!(d1.parent().unwrap().file_name().unwrap(), "swarm");
        let _ = fs::remove_dir(&d1);
        let _ = fs::remove_dir(&d2);
    }
}
