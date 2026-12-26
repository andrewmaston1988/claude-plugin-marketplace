use serde_json::{Map, Value, json};

use crate::stream::ShellRefusal;
use crate::task_state::TaskState;
use crate::tokens::Tokens;

#[derive(Debug, Clone, Default)]
pub struct TaskRunResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub prompt: Option<String>,
    pub output: String,
    pub raw_output: Option<String>,
    pub output_json: Option<Value>,
    pub session_id: Option<String>,
    pub real_model: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub runner: Option<String>,
    pub tokens: Tokens,
    pub cost_usd: Option<f64>,
    /// The provider's stream says where the bill went: a real key or a subscription.
    pub api_key_source: Option<String>,
    pub num_turns: Option<u64>,
    pub error_code: Option<String>,
    pub stop_reason: Option<String>,
    pub shell_refused: Vec<ShellRefusal>,
    pub quota_hit: bool,
    /// When the provider's limit resets: an instant, or the provider's own words.
    pub quota_resets_at: Option<String>,
    pub rate_limited: bool,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub commits: usize,
    pub claim_lost: Option<String>,
    pub citations: Option<Value>,
    pub coverage: Option<Value>,
    pub prompt_truncations: Vec<Value>,
    /// The part of `tokens` and `cost_usd` an earlier run paid for. Not stored.
    pub carried_tokens: crate::tokens::Tokens,
    pub carried_usd: f64,
    /// The provider's message when a quota limit was met but an earlier answer stood. Not stored.
    pub kept_on_quota: Option<String>,
}

impl TaskRunResult {
    pub fn terminal_state(&self) -> TaskState {
        if self.ok {
            TaskState::Ok
        } else if self.quota_hit {
            TaskState::Quota
        } else if self.rate_limited {
            TaskState::RateLimited
        } else if self.error_code.as_deref() == Some("timeout") {
            TaskState::FailedTimeout
        } else if self.error_code.as_deref() == Some("stopped") {
            TaskState::FailedStopped
        } else {
            TaskState::Failed
        }
    }

    pub fn to_json(&self, task_id: &str, state: &TaskState) -> Value {
        let mut map = Map::new();
        map.insert("id".to_string(), json!(task_id));
        map.insert("state".to_string(), json!(state.as_str()));
        map.insert("ok".to_string(), json!(self.ok));
        if let Some(c) = self.exit_code {
            map.insert("exit".to_string(), json!(c));
        }
        map.insert("durationMs".to_string(), json!(self.duration_ms));
        if let Some(ref p) = self.provider {
            map.insert("provider".to_string(), json!(p));
        }
        if self.provider.as_deref() == Some("claude")
            && let Some(ref rm) = self.real_model
            && !rm.is_empty()
        {
            map.insert("model".to_string(), json!(rm));
            if let Some(ref m) = self.model
                && m != rm
            {
                map.insert("modelAlias".to_string(), json!(m));
            }
        } else if let Some(ref m) = self.model {
            map.insert("model".to_string(), json!(m));
        }
        if let Some(ref r) = self.runner {
            map.insert("runner".to_string(), json!(r));
        }
        if let Some(ref sid) = self.session_id {
            map.insert("sessionId".to_string(), json!(sid));
        }
        if self.tokens.total() > 0 {
            map.insert("tokens".to_string(), self.tokens.to_value());
        }
        if let Some(c) = self.cost_usd {
            map.insert("costUsd".to_string(), json!(c));
        }
        if let Some(ref src) = self.api_key_source {
            map.insert("apiKeySource".to_string(), json!(src));
        }
        if let Some(nt) = self.num_turns {
            map.insert("numTurns".to_string(), json!(nt));
        }
        if let Some(ref ec) = self.error_code {
            map.insert("errorCode".to_string(), json!(ec));
        }
        if matches!(state, TaskState::Quota | TaskState::RateLimited) {
            map.insert("failureClass".to_string(), json!(state.as_str()));
        }
        if let Some(ref at) = self.quota_resets_at {
            map.insert("quotaResetsAt".to_string(), json!(at));
        }
        if let Some(ref sr) = self.stop_reason {
            map.insert("stopReason".to_string(), json!(sr));
        }
        if let Some(ref b) = self.branch {
            map.insert("branch".to_string(), json!(b));
        }
        if let Some(ref w) = self.worktree {
            map.insert("worktree".to_string(), json!(w));
        }
        if let Some(ref oj) = self.output_json {
            map.insert("outputJson".to_string(), oj.clone());
        }
        if let Some(ref ci) = self.citations {
            map.insert("citations".to_string(), ci.clone());
        }
        if let Some(ref cov) = self.coverage {
            map.insert("coverage".to_string(), cov.clone());
        }
        if !self.prompt_truncations.is_empty() {
            map.insert(
                "promptTruncations".to_string(),
                Value::Array(self.prompt_truncations.clone()),
            );
        }
        if let Some(ref pr) = self.prompt {
            map.insert("prompt".to_string(), json!(pr));
        }
        map.insert("output".to_string(), json!(self.output));
        if let Some(ref raw) = self.raw_output {
            map.insert("rawOutput".to_string(), json!(raw));
        }
        Value::Object(map)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_result_stamps_real_model_as_model_and_manifest_as_model_alias() {
        let res = TaskRunResult {
            ok: true,
            output: "hi".to_string(),
            provider: Some("claude".to_string()),
            model: Some("sonnet".to_string()),
            real_model: Some("claude-sonnet-4-5-20250929".to_string()),
            runner: Some("claude".to_string()),
            ..TaskRunResult::default()
        };
        let row = res.to_json("t1", &TaskState::Ok);
        assert_eq!(row["model"], json!("claude-sonnet-4-5-20250929"));
        assert_eq!(row["modelAlias"], json!("sonnet"));

        let ol = TaskRunResult {
            ok: true,
            output: "hi".to_string(),
            provider: Some("ollama".to_string()),
            model: Some("qwen3:cloud".to_string()),
            real_model: Some("claude-fake".to_string()),
            runner: Some("claude".to_string()),
            ..TaskRunResult::default()
        };
        let ol_row = ol.to_json("t2", &TaskState::Ok);
        assert_eq!(ol_row["model"], json!("qwen3:cloud"));
        assert!(ol_row.get("modelAlias").is_none());
    }
}
