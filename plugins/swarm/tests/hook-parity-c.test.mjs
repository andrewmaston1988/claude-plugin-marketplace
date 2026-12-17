import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { assertParity, realTempDir, runEntry, writeFile } from "./helpers/hook-entry.mjs";

const eq = assert.equal;

test("parity: ultraswarm (SessionStart armed/unarmed/setup, UserPromptSubmit keyword, CORRELATION_ID)", () => {
  const root = realTempDir("swarm-us-root-");
  const outside = realTempDir("swarm-us-out-");
  try {
    const armedCfg = { swarm: { always: true }, provider: { allowedRoots: [root] } };

    const { rust: setupOut } = assertParity("session-start-unconfigured-setup", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    });
    assert.match(setupOut.stdout, /\/swarm:swarm setup/);

    const { rust: armedOut } = assertParity("session-start-armed", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    }, (s) => writeFile(s, "config.json", JSON.stringify(armedCfg)));
    assert.match(armedOut.stdout, /swarm leaves launchable here/);

    const { rust: unarmedOut } = assertParity("session-start-unarmed", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: outside }),
    }, (s) => writeFile(s, "config.json", JSON.stringify(armedCfg)));
    assert.match(unarmedOut.stdout, /cwd outside every allowedRoots/);

    assertParity("session-start-always-false-configured-silent", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    }, (s) => writeFile(s, "config.json", JSON.stringify({ provider: { allowedRoots: [root] } })));

    const { rust: kwOut } = assertParity("prompt-keyword", {
      target: "hooks/ultraswarm.mjs",
      event: "UserPromptSubmit",
      stdin: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "please ULTRASWARM this", cwd: root }),
    }, (s) => writeFile(s, "config.json", JSON.stringify(armedCfg)));
    assert.match(kwOut.stdout, /`ultraswarm` in this prompt/);

    for (const prompt of [
      "ordinary prompt",
      "edit hooks/ultraswarm.mjs",
      "tests/ultraswarm.test.mjs failed",
      "see ultraswarm-notes",
    ]) {
      assertParity(`prompt-negative:${prompt}`, {
        target: "hooks/ultraswarm.mjs",
        event: "UserPromptSubmit",
        stdin: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, cwd: root }),
      }, (s) => writeFile(s, "config.json", JSON.stringify(armedCfg)));
    }

    assertParity("correlation-id-silent", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      env: { CORRELATION_ID: "leaf-123" },
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    }, (s) => writeFile(s, "config.json", JSON.stringify(armedCfg)));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("parity: ultraswarm cached usage (claude, ollama, codex, antigravity, stale banner)", () => {
  const root = realTempDir("swarm-us-usage-");
  try {
    const now = Date.now();
    const futureReset = new Date(now + 3 * 3600_000).toISOString();
    const cfg = {
      swarm: { always: true },
      allowedRoots: [root],
      providers: {
        claude: { enabled: true },
        ollama: { enabled: true, cloud: { ollama: { enabled: true } } },
        codex: { enabled: true },
        cursor: { enabled: true },
        antigravity: { enabled: true },
      },
    };
    const spec = {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    };

    const { rust: exOut } = assertParity("claude-and-ollama-exhausted", spec, (s) => {
      writeFile(s, "config.json", JSON.stringify(cfg));
      writeFile(s, "quota-cache.json", JSON.stringify({
        fetchedAt: now - 10_000,
        result: {
          exhausted: true,
          limits: [{ kind: "weekly_all", percent: 100, resetsAt: futureReset }],
        },
      }));
      writeFile(s, "ollama-usage.json", JSON.stringify({
        fetchedAt: now - 10_000,
        result: {
          state: "ok",
          sessionPctUsed: 100,
          sessionResetsAt: futureReset,
          weeklyPctUsed: 40,
          resetsAt: futureReset,
        },
      }));
      writeFile(s, "codex-usage.json", JSON.stringify({
        fetchedAt: now - 10_000,
        result: {
          provider: "codex",
          buckets: [{
            kind: "rate-limit",
            limitId: "codex",
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((now + 3600_000) / 1000) },
          }],
        },
      }));
      writeFile(s, "antigravity-usage.json", JSON.stringify({
        fetchedAt: now - 10_000,
        result: {
          provider: "antigravity",
          buckets: [{ kind: "weekly", percent: 100, resetsAt: futureReset, scope: "gemini" }],
        },
      }));
    });
    assert.match(exOut.stdout, /claude: weekly allowance exhausted/);
    assert.match(exOut.stdout, /ollama: session limit reached/);
    assert.match(exOut.stdout, /antigravity: weekly allowance exhausted/);

    const { rust: staleOut } = assertParity("ollama-stale-banner", spec, (s) => {
      writeFile(s, "config.json", JSON.stringify(cfg));
      writeFile(s, "ollama-usage.json", JSON.stringify({
        fetchedAt: now - 3 * 3600_000,
        lastError: "expired-cookie",
        lastErrorAt: now - 60_000,
        result: { state: "ok", weeklyPctUsed: 50 },
      }));
    });
    assert.match(staleOut.stdout, /Cookie Expired/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no-node: ultraswarm runs with empty PATH", () => {
  const root = realTempDir("swarm-us-nonode-root-");
  const stateDir = realTempDir("swarm-us-nonode-state-");
  try {
    writeFile(stateDir, "config.json", JSON.stringify({
      swarm: { always: true },
      provider: { allowedRoots: [root] },
    }));
    const r = runEntry("rust", {
      target: "hooks/ultraswarm.mjs",
      event: "SessionStart",
      stateDir,
      noNode: true,
      stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
    });
    eq(r.status, 0);
    assert.match(r.stdout, /swarm is PRE-AUTHORISED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
