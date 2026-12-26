//! Typed task lifecycle states for the swarm scheduler, run log replay, and views.
//!
//! Wire format stays byte-for-byte identical to the historical string states (`"ok"`,
//! `"skipped"`, `"failed:timeout"`, etc.), with [`TaskState::Other`] preserving unknown
//! strings from older or newer logs without failing deserialization.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TaskState {
    Pending,
    Running,
    Retrying,
    RateLimited,
    Quota,
    Ok,
    Skipped,
    Blocked,
    Aborted,
    Failed,
    FailedTimeout,
    FailedStopped,
    /// Forward-compatible fallback for unrecognized state strings (e.g. `failed:<reason>`).
    Other(String),
}

impl TaskState {
    pub fn parse(s: &str) -> Self {
        match s {
            "pending" => Self::Pending,
            "running" => Self::Running,
            "retrying" => Self::Retrying,
            "rate-limited" => Self::RateLimited,
            "quota" => Self::Quota,
            "ok" => Self::Ok,
            "skipped" => Self::Skipped,
            "blocked" => Self::Blocked,
            "aborted" => Self::Aborted,
            "failed" => Self::Failed,
            "failed:timeout" => Self::FailedTimeout,
            "failed:stopped" => Self::FailedStopped,
            other => Self::Other(other.to_string()),
        }
    }

    pub fn as_str(&self) -> &str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Retrying => "retrying",
            Self::RateLimited => "rate-limited",
            Self::Quota => "quota",
            Self::Ok => "ok",
            Self::Skipped => "skipped",
            Self::Blocked => "blocked",
            Self::Aborted => "aborted",
            Self::Failed => "failed",
            Self::FailedTimeout => "failed:timeout",
            Self::FailedStopped => "failed:stopped",
            Self::Other(s) => s.as_str(),
        }
    }

    /// Pending, running, or retrying — the task has not settled yet.
    pub fn is_alive(&self) -> bool {
        matches!(self, Self::Pending | Self::Running | Self::Retrying)
    }

    /// Currently executing or waiting to retry in flight.
    pub fn is_running(&self) -> bool {
        matches!(self, Self::Running | Self::Retrying)
    }

    /// Completed cleanly (`ok`) or gated off by `when: false` (`skipped`).
    pub fn is_settled_ok(&self) -> bool {
        matches!(self, Self::Ok | Self::Skipped)
    }

    /// Hard failure or blocked state (takes precedence over transient quota/rate-limit in rollups).
    pub fn is_hard_failed(&self) -> bool {
        match self {
            Self::Failed | Self::FailedTimeout | Self::FailedStopped | Self::Blocked => true,
            Self::Other(s) => s.starts_with("failed") || s.starts_with("blocked"),
            _ => false,
        }
    }

    /// Failed, blocked, rate-limited, quota-exhausted, or any `failed*`/`blocked*` variant.
    pub fn is_failed(&self) -> bool {
        self.is_hard_failed() || matches!(self, Self::Quota | Self::RateLimited)
    }

    pub fn is_terminal(&self) -> bool {
        !self.is_alive()
    }
}

impl fmt::Display for TaskState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl From<&str> for TaskState {
    fn from(s: &str) -> Self {
        Self::parse(s)
    }
}

impl Serialize for TaskState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for TaskState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Ok(Self::parse(&s))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CANONICAL: &[(&str, TaskState)] = &[
        ("pending", TaskState::Pending),
        ("running", TaskState::Running),
        ("retrying", TaskState::Retrying),
        ("rate-limited", TaskState::RateLimited),
        ("quota", TaskState::Quota),
        ("ok", TaskState::Ok),
        ("skipped", TaskState::Skipped),
        ("blocked", TaskState::Blocked),
        ("aborted", TaskState::Aborted),
        ("failed", TaskState::Failed),
        ("failed:timeout", TaskState::FailedTimeout),
        ("failed:stopped", TaskState::FailedStopped),
    ];

    #[test]
    fn canonical_states_round_trip_strings_and_json() {
        for (raw, expected) in CANONICAL {
            let parsed = TaskState::parse(raw);
            assert_eq!(&parsed, expected);
            assert_eq!(parsed.as_str(), *raw);
            assert_eq!(parsed.to_string(), *raw);
            let encoded = serde_json::to_string(&parsed).unwrap();
            assert_eq!(encoded, format!("\"{raw}\""));
            let decoded: TaskState = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, parsed);
        }
    }

    #[test]
    fn unknown_states_preserve_wire_string_and_failed_prefix() {
        let oom = TaskState::parse("failed:oom");
        assert_eq!(oom, TaskState::Other("failed:oom".to_string()));
        assert_eq!(oom.as_str(), "failed:oom");
        assert!(oom.is_failed());
        assert!(!oom.is_alive());
        assert!(!oom.is_settled_ok());

        let future = TaskState::parse("something-new");
        assert_eq!(future, TaskState::Other("something-new".to_string()));
        assert_eq!(serde_json::to_string(&future).unwrap(), "\"something-new\"");
        assert!(!future.is_failed());
        assert!(!future.is_alive());
        assert!(!future.is_settled_ok());
    }

    #[test]
    fn predicates_match_historical_state_sets() {
        for (raw, st) in CANONICAL {
            assert_eq!(
                st.is_alive(),
                matches!(*raw, "pending" | "running" | "retrying"),
                "{raw}"
            );
            assert_eq!(st.is_terminal(), !st.is_alive(), "{raw}");
            assert_eq!(
                st.is_running(),
                matches!(*raw, "running" | "retrying"),
                "{raw}"
            );
            assert_eq!(st.is_settled_ok(), matches!(*raw, "ok" | "skipped"), "{raw}");
            assert_eq!(
                st.is_hard_failed(),
                matches!(*raw, "failed" | "failed:timeout" | "failed:stopped" | "blocked"),
                "{raw}"
            );
            assert_eq!(
                st.is_failed(),
                matches!(
                    *raw,
                    "failed" | "failed:timeout" | "failed:stopped" | "blocked" | "quota" | "rate-limited"
                ),
                "{raw}"
            );
        }
        assert!(!TaskState::Aborted.is_failed());
    }
}
