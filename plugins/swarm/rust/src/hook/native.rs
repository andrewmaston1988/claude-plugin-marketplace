use std::ffi::OsString;
use std::panic::{AssertUnwindSafe, catch_unwind};

use crate::hook::ctx::Ctx;
use crate::hook::output::Outcome;
use crate::hook::{
    agent_nudge, agy, cursor, dispatch_gate, foreground_guard, grade_nudge, leaf_guard,
    leaf_write_guard, output_guard, port_nudge, prune_nudge, skill_ack, ultraswarm, workflow_nudge,
};

#[derive(Clone, Copy)]
pub enum FailMode {
    Silent,
    LeafGuard,
    Cursor,
    Agy,
}

#[derive(Clone, Copy)]
pub struct NativeEntry {
    pub name: &'static str,
    pub fail_mode: FailMode,
    pub run: fn(&Ctx, &[OsString], Option<&str>) -> Outcome,
}

pub const TABLE: &[NativeEntry] = &[
    NativeEntry {
        name: "leaf-guard.mjs",
        fail_mode: FailMode::LeafGuard,
        run: |ctx, _args, stdin| leaf_guard::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "leaf-write-guard.mjs",
        fail_mode: FailMode::Silent,
        run: leaf_write_guard::run_with_stdin,
    },
    NativeEntry {
        name: "foreground-guard.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| foreground_guard::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "output-guard.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| output_guard::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "dispatch-gate.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| dispatch_gate::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "skill-ack.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| skill_ack::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "agent-nudge.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| agent_nudge::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "workflow-nudge.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| workflow_nudge::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "agy-hook.mjs",
        fail_mode: FailMode::Agy,
        run: agy::run_with_stdin,
    },
    NativeEntry {
        name: "cursor-hook.mjs",
        fail_mode: FailMode::Cursor,
        run: |ctx, _args, stdin| cursor::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "prune-nudge.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| prune_nudge::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "grade-nudge.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| grade_nudge::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "ultraswarm.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| ultraswarm::run_with_stdin(ctx, stdin),
    },
    NativeEntry {
        name: "port-nudge.mjs",
        fail_mode: FailMode::Silent,
        run: |ctx, _args, stdin| port_nudge::run_with_stdin(ctx, stdin),
    },
];

pub fn lookup(target_file_name: &str) -> Option<NativeEntry> {
    TABLE.iter().copied().find(|e| e.name == target_file_name)
}

pub fn invoke_guarded(
    entry: NativeEntry,
    ctx: &Ctx,
    args: &[OsString],
    stdin_opt: Option<&str>,
) -> Outcome {
    match catch_unwind(AssertUnwindSafe(|| (entry.run)(ctx, args, stdin_opt))) {
        Ok(outcome) => outcome,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                .unwrap_or("panic");
            match entry.fail_mode {
                FailMode::Silent => Outcome::silent(),
                FailMode::LeafGuard => leaf_guard::crash_outcome(msg),
                FailMode::Cursor => cursor::crash_outcome(msg),
                FailMode::Agy => agy::crash_outcome(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_table_matches_fixture() {
        let raw = include_str!("../../../tests/fixtures/native-hook-targets.json");
        let expected: Vec<String> = serde_json::from_str(raw).expect("valid fixture JSON");
        let actual: Vec<&str> = TABLE.iter().map(|e| e.name).collect();
        assert_eq!(actual, expected);
    }
}
