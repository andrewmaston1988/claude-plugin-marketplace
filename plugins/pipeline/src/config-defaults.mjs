export const PIPELINE_DEFAULTS = {
  models: {
    dev_default:    "claude-haiku-4-5",
    review_default: "claude-sonnet-4-6",
    governor:       "claude-sonnet-4-6",
  },
  tiers: {
    haiku:  "claude-haiku-4-5",
    sonnet: "claude-sonnet-4-6",
    opus:   "claude-opus-4-8",
  },
  tier_efforts: {
    haiku:  ["low", "medium", "high"],
    sonnet: ["low", "medium", "high", "max"],
    opus:   ["low", "medium", "high", "xhigh", "max"],
  },
  proxy: {
    // Anthropic-format proxy URL that any non-claude-* model routes through.
    // Operator runs the proxy (e.g. claude-code-proxy on this port) with
    // OPENAI_BASE_URL set to the real upstream (Ollama, cloud endpoint, etc.).
    url:        "http://localhost:18081",
    auth_token: "dummy-local-key",
  },
  notifications: {
    // Governance / reports channel — where Cache Health, monthly governance,
    // ad-hoc reports go. Distinct from pipeline_channel so report content
    // can stay in a curated channel without spamming orchestrator pings.
    // Backward-compat: a legacy `slack_channel` key is still read by the
    // forwarder/doctor when `governance_channel` is unset, so existing
    // configs continue to work for one release.
    governance_channel: null,
    // Pipeline-event channel — orchestrator events (spawn, park, dev-complete,
    // review-pass, etc). Falls back to governance_channel when null.
    pipeline_channel:   null,
    // Legacy: on_write fallback for one release (see hooks.on_notification).
    on_write:         null,
    fallback_dir:     null,
  },
  hooks: {
    // Array of { command: "..." } objects — Claude Code hook shape.
    // on_notification: fired on every published notification/report.
    //   argv[1]: path to JSON envelope file (schema_version, kind, title, body)
    // on_merge_ready: fired when a row reaches stage=merge.
    //   env: PIPELINE_PROJECT, PIPELINE_FEATURE, PIPELINE_BRANCH, PIPELINE_TARGET_BRANCH
    on_notification: null,   // null | string (legacy) | [{command}]
    on_merge_ready:  null,   // null | string | [{command}]
  },
  autoMerge:  false,
  review:     { skill: "/code-review", deep_flag: "" },
  devRetryBudget: 2,
  plansDir:   "plans",
  // Branch-name prefixes recognised as orchestration branches. Used by the
  // queue lint to warn (not error) when --target-branch carries an unfamiliar
  // prefix. Defaults cover orchestrator-spawned and operator-driven sessions.
  recognised_branch_types: ["autonomous", "interactive"],
  // Branch prefixes merge strips to reach the feature slug. A non-empty
  // configured list replaces these defaults; an empty list falls back to them.
  session_branch_types: ["autonomous", "interactive"],
  session_templates_dir: null,
  // Single worktree per feature. The orchestrator creates this on first spawn;
  // review/test sessions create it if missing. Phase 3b default.
  worktree_base: "{root_parent}/.worktrees/{project}/{feature}",
  // Per-kind reports dir under the single feature worktree. Placeholders: {project}, {feature}.
  report_subpath: {
    "code-review": "reports",
    "qa-test":     "test-reports",
  },
  // Side-branch the stash-switchback dance publishes reports to. Placeholders: {kind}, {feature}.
  report_publish_branch_template: "{kind}/{feature}",
  web: {
    // Port the web dashboard listens on.  Operator can override via
    // cfg.web.port (config.json) or --port on the CLI.
    port: 8765,
    // Host the web dashboard binds to.  "127.0.0.1" = loopback-only (default);
    // use "0.0.0.0" or "::" to bind all interfaces (LAN access).
    host: "127.0.0.1",
  },
  governor: {
    enabled:       false,
    project:       null,
    template_path: null,
    reports_dir:   null,
    session_dir:   null,
    log_dir:       null,
  },
  orch: {
    // "feature" (default): each feature gets its own concurrency slot; multiple
    // features in the same project can run concurrently up to --max-concurrent.
    // "project": legacy behaviour — at most one session per project at a time.
    concurrency_scope: "feature",
    // Global cap on concurrent sessions. CLI --max-concurrent overrides this.
    max_concurrent: 3,
  },
};
