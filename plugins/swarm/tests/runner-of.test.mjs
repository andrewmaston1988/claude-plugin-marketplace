import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal } from "node:assert/strict";
import { runnerOf } from "../src/dispatch.mjs";

// ── runnerOf (dispatch) ───────────────────────────────────────────────────────

test("runnerOf: the provider's runnerId decides — claude → claude; env-mode ollama (proxied through claude CLI) → claude; no provider fails closed", () => {
  equal(runnerOf({ provider: "claude", model: "claude-haiku-4-5-20251001" }, {}), "claude");
  equal(runnerOf({ provider: "ollama", model: "glm-4.6:cloud" }, { provider: { mode: "env", url: "x", authToken: "y" } }), "claude");
  // a claude- prefixed id on ollama is still decided by the provider, not the prefix
  equal(runnerOf({ provider: "ollama", model: "claude-looking:cloud" }, { provider: { mode: "launch", launchCmd: "ollama launch claude {args}" } }), "ollama");
  equal(runnerOf({ model: "claude-haiku-4-5-20251001" }, {}), "unknown");
});

test("runnerOf: launch-mode wrapper whose binary isn't claude → that binary name (the rejection trigger)", () => {
  const cfg = { provider: { mode: "launch", launchCmd: "ollama launch claude --model {model} -- {args}" } };
  equal(runnerOf({ provider: "ollama", model: "glm-4.6:cloud" }, cfg), "ollama"); // mutation: return "claude" for launch mode → nothing is ever rejected
  // a launch template that IS a direct claude invocation stays claude
  equal(runnerOf({ provider: "ollama", model: "glm-4.6:cloud" }, { provider: { mode: "launch", launchCmd: "claude {args}" } }), "claude");
});
