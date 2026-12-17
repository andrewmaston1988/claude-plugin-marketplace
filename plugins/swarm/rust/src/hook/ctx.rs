use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct Ctx {
    pub plugin_root: PathBuf,
    pub state_dir: PathBuf,
    pub env: BTreeMap<String, String>,
}

impl Ctx {
    pub fn from_env(plugin_root: PathBuf, state_dir: PathBuf) -> Self {
        let mut map = BTreeMap::new();
        for (k, v) in env::vars() {
            map.insert(k, v);
        }
        Self {
            plugin_root,
            state_dir,
            env: map,
        }
    }

    pub fn env_var(&self, key: &str) -> Option<&str> {
        #[cfg(windows)]
        {
            if let Some(v) = self.env.get(key) {
                return Some(v.as_str());
            }
            self.env
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.as_str())
        }
        #[cfg(not(windows))]
        {
            self.env.get(key).map(String::as_str)
        }
    }

    pub fn with_env(&self, key: &str, value: &str) -> Self {
        let mut next = self.clone();
        next.env.insert(key.to_string(), value.to_string());
        next
    }

    pub fn engine_path(&self) -> PathBuf {
        self.plugin_root.join("scripts").join("swarm.mjs")
    }

    pub fn config_path(&self) -> PathBuf {
        self.state_dir.join("config.json")
    }

    pub fn cwd(&self) -> PathBuf {
        env::current_dir().unwrap_or_else(|_| self.plugin_root.clone())
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }
}
