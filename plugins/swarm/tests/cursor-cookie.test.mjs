import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as cli from "../scripts/swarm.mjs";
import { normalizeCursor, usageLines, notableLines } from "../src/usage.mjs";

const period = { billingCycleStart: "1764000000000", billingCycleEnd: "1764600000000", planUsage: { totalPercentUsed: 42 } };
const fetchFixture = async (url, init) => {
  assert.equal(init.headers.Cookie, "session=synthetic; cursor-csrf-token=synthetic-csrf");
  assert.equal(init.headers["x-csrf-token"], "synthetic-csrf");
  return new Response(JSON.stringify(url.endsWith("get-current-period-usage") ? period : { series: [] }));
};

async function run(value, fetch = fetchFixture) {
  const dir = mkdtempSync(join(tmpdir(), "cursor-cookie-"));
  const lines = [];
  try {
    const code = await cli.cmdCursorUsage(["--cookie", value], { env: { SWARM_HOME: dir }, fetchImpl: fetch, write: (s) => lines.push(s) });
    return { code, lines, cookie: existsSync(join(dir, "cursor-cookie.txt")) ? readFileSync(join(dir, "cursor-cookie.txt"), "utf8") : null };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("cookie save and injected-fetch read round-trip", async () => {
  for (const prefix of ["", "Cookie: "]) {
    const result = await run(`${prefix}session=synthetic; cursor-csrf-token=synthetic-csrf`);
    assert.equal(result.code, 0);
    assert.equal(result.cookie.trim(), "session=synthetic; cursor-csrf-token=synthetic-csrf");
    assert.match(result.lines.join("\n"), /cursor weekly \(account-wide\): 42%/);
    assert.doesNotMatch(result.lines.join("\n"), /synthetic/);
  }
});

test("CLI dispatches cursor-usage and keeps the cookie out of both streams", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-cli-"));
  const previousHome = process.env.SWARM_HOME;
  const previousFetch = globalThis.fetch;
  let output = "";
  try {
    process.env.SWARM_HOME = dir;
    globalThis.fetch = fetchFixture;
    const stream = { write: (chunk) => { output += chunk; } };
    assert.equal(await cli.main(["cursor-usage", "--cookie", "session=synthetic; cursor-csrf-token=synthetic-csrf"], { stdout: stream, stderr: stream }), 0);
    assert.match(output, /cursor weekly \(account-wide\): 42%/);
    assert.doesNotMatch(output, /synthetic/);
  } finally {
    process.env.SWARM_HOME = previousHome;
    globalThis.fetch = previousFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing csrf refuses without writing or fetching", async () => {
  const result = await run("session=synthetic", () => assert.fail("must not fetch"));
  assert.equal(result.code, 1);
  assert.equal(result.cookie, null);
  assert.match(result.lines.join("\n"), /cursor-csrf-token/);
});

test("cookie value is never echoed on success or refusal", async () => {
  for (const value of ["cursor-csrf-token=synthetic-secret", "session=synthetic-secret"]) {
    const result = await run(value, async () => { throw new Error("offline"); });
    assert.ok(!result.lines.join("\n").includes(value));
    assert.ok(!result.lines.join("\n").includes("synthetic-secret"));
  }
});

test("normalizeCursor renders the account-wide pool and exact refresh command", () => {
  const live = normalizeCursor({ pool: { percentUsed: 42, resetAt: null, provenance: "live" } });
  assert.equal(live.state, "ok");
  assert.match(usageLines([live]).join("\n"), /cursor weekly \(account-wide\): 42%/);
  const unknown = normalizeCursor({ pool: { percentUsed: null, resetAt: null, provenance: "unknown" }, error: "no-cookie" });
  assert.equal(unknown.state, "unknown");
  assert.match(notableLines([unknown]).join("\n"), /swarm cursor-usage --cookie '<value>'/);
});
