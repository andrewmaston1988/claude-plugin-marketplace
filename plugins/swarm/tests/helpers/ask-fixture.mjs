// The fixture shared by the ask tests: a finished run with one askable leaf, and the
// config every ask is driven with. Split out so the claim/lease tests can live in their
// own file without copying the setup.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initResultsDir, writeResult, writeManifestSnapshot } from "../../src/results.mjs";

export const CFG = {
  provider: { mode: "env", url: "http://127.0.0.1:1", authToken: "ollama", allowedRoots: [] },
  // An ask is root-gated for every provider now, Claude included — it does not reload the
  // manifest, so this is the only root check on the path. Every fixture lives under tmpdir.
  providers: { claude: { enabled: true, allowedRoots: [tmpdir()] } },
  timeoutMs: 600000,
};

export function setup(resultOver = {}) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-ask-"));
  initResultsDir(dir);
  writeResult(dir, "leaf", {
    id: "leaf", provider: "claude", model: "claude-haiku-4-5-20251001", ok: true, exit: 0, durationMs: 5,
    output: "original finding", sessionId: "s-1", cwd: tmpdir(), allowedTools: "Read,Grep",
    ...resultOver,
  });
  writeManifestSnapshot(dir, { cwd: tmpdir(), resultsDir: dir, tasks: [{ id: "leaf", provider: "claude", model: "claude-haiku-4-5-20251001" }] });
  return dir;
}
