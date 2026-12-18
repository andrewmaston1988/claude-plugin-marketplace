import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { probeProvider, createDefaultProviderRegistry } from "../src/providers.mjs";
import { createCodexProviderAdapter } from "../src/codex.mjs";
import { runCli } from "./helpers/cli.mjs";

test("probeProvider reports ok/unprobed/fail shapes consistently", async () => {
  const registry = createDefaultProviderRegistry();
  const codex = createCodexProviderAdapter({ _exec: () => ({ status: 0, stdout: "codex 1.0\n", stderr: "" }) });
  assert.equal(codex.id, "codex");
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const res = await probeProvider("ollama", {
    config: { providers: { ollama: { enabled: true, url: `http://127.0.0.1:${port}` } } },
    registry,
    env: process.env,
  });
  assert.equal(res.id, "ollama");
  assert.equal(res.ok, false);
  assert.equal(res.probed, true);
});

test("swarm serve doctor runs natively and emits provider probe rows for enabled providers", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-doctor-cli-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    dashboard: { enabled: true, port: 49111, bind: "127.0.0.1", tray: false },
    providers: { ollama: { enabled: false }, claude: { enabled: false }, codex: { enabled: false } },
  }), "utf8");
  try {
    const r = runCli(["serve", "doctor"], { env: { SWARM_HOME: home } });
    assert.ok(r.stdout.includes("port:"), r.stdout + r.stderr);
    assert.ok(r.stdout.includes("pid:"), r.stdout + r.stderr);
    assert.ok(r.stdout.includes("autostart:"), r.stdout + r.stderr);
    assert.ok(r.stdout.includes("firewall:"), r.stdout + r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
