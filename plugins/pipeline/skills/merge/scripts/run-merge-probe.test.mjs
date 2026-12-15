// run-merge-probe.test.mjs — the remote-default probe is bounded.
//
// `git ls-remote --symref origin HEAD` is synchronous, so a slow origin stalls the
// driver before it emits its command. The probe gets a timeout; a killed probe reads
// as "no answer", which the target resolver refuses on rather than guessing.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { REMOTE_PROBE_TIMEOUT_MS, gitQuery, gitTimeoutMs } from "./rebase.mjs";

function sleepingGitShim(t) {
  const dir = mkdtempSync(join(tmpdir(), "run-merge-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (process.platform === "win32") {
    // ping's delay is the portable sleep; kept under the assertion so a lingering
    // grandchild holding the pipe cannot fail the run on its own.
    writeFileSync(join(dir, "git.cmd"), "@echo off\r\nping -n 2 127.0.0.1 >nul\r\nexit /b 1\r\n");
  } else {
    writeFileSync(join(dir, "git"), "#!/bin/sh\nsleep 5\nexit 1\n", { mode: 0o755 });
  }
  return dir;
}

test("gitQuery: the remote-default probe is bounded, not left to stall", (t) => {
  const shim = sleepingGitShim(t);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}${delimiter}${oldPath}`;
  try {
    const started = Date.now();
    equal(gitQuery(["ls-remote", "--symref", "origin", "HEAD"], shim, 250), "");
    equal(Date.now() - started < 2000, true, "the probe must not stall the driver");
  } finally {
    process.env.PATH = oldPath;
  }
});

test("gitTimeoutMs: only the remote probe is bounded", () => {
  equal(gitTimeoutMs(["ls-remote", "--symref", "origin", "HEAD"]), REMOTE_PROBE_TIMEOUT_MS);
  equal(gitTimeoutMs(["status", "--short"]), undefined);
});
