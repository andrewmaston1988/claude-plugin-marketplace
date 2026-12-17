use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

pub struct Install(pub PathBuf);

impl Install {
    pub fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "swarm launcher {} {}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::create_dir(root.join("path")).unwrap();
        Self(if cfg!(unix) {
            root.canonicalize().unwrap()
        } else {
            root
        })
    }

    pub fn launcher(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_swarm"));
        command
            .env("PATH", self.0.join("path"))
            .env("SWARM_HOME", "local/../state")
            .env_remove("SWARM_LEAF")
            .env_remove("SWARM_LEAF_GUARD");
        command
    }

    pub fn hook(&self, event: &str, host: &str, posture: &str) -> Command {
        let mut command = self.launcher();
        command
            .args([
                "hook",
                "--event",
                event,
                "--host",
                host,
                "--on-missing-node",
                posture,
            ])
            .arg("--plugin-root")
            .arg(&self.0)
            .args(["./hooks/unported-hook.mjs", "./hooks/inner.mjs"]);
        command
    }

    #[cfg(not(windows))]
    pub fn node(&self, version: &str) {
        use std::os::unix::fs::PermissionsExt;
        let node = self.0.join("path/node");
        fs::write(
            &node,
            format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then\n  printf x >> \"$SWARM_HOME/probes\"\n  printf '%s\\n' '{version}'\n  exit 0\nfi\nprintf '%s\\n' \"$PWD\" \"$SWARM_HOME\" \"$@\"\n/bin/cat\nprintf '\\377err' >&2\nexit 37\n"
            ),
        )
        .unwrap();
        fs::set_permissions(node, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(self.0.join("state")).unwrap();
    }

    #[cfg(windows)]
    pub fn node(&self, version: &str) {
        let source = self.0.join("node-stub.rs");
        fs::write(
            &source,
            format!(
                "fn main() {{\n    let args: Vec<String> = std::env::args().collect();\n    if args.get(1).map(String::as_str) == Some(\"--version\") {{\n        println!(\"{version}\");\n        return;\n    }}\n    println!(\"{{}}\", std::env::var(\"SWARM_HOME\").unwrap_or_default());\n}}\n"
            ),
        )
        .unwrap();
        let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
        let status = Command::new(rustc)
            .arg("--edition=2021")
            .arg("-o")
            .arg(self.0.join("path/node.exe"))
            .arg(&source)
            .status()
            .unwrap();
        assert!(status.success(), "failed to compile the Windows node stub");
    }
}

impl Drop for Install {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn run(mut command: Command, payload: &[u8]) -> Output {
    // Tests run in parallel and each copies the launcher out of the target
    // directory before exec'ing it; a fork for `spawn` can inherit another
    // thread's still-open write descriptor, so exec fails ETXTBSY until that
    // copy closes. Retry briefly rather than fail the suite on the interleaving.
    let mut child = {
        let mut last = None;
        let mut child = None;
        for _ in 0..100 {
            match command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
            {
                Ok(spawned) => {
                    child = Some(spawned);
                    break;
                }
                Err(e) => {
                    last = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        }
        child.unwrap_or_else(|| panic!("failed to spawn the launcher: {}", last.unwrap()))
    };
    let _ = child.stdin.take().unwrap().write_all(payload);
    child.wait_with_output().unwrap()
}
