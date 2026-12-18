// End-to-end A/B parity test: compares the Rust native `swarm serve` HTTP/SSE
// server against the JS `createServer` oracle over the same fixture estate.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, realpathSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { createServer } from "../src/serve/server.mjs";
import { getConfig } from "../src/config.mjs";
import { touchHeartbeat, heartbeatPath } from "../src/results.mjs";
import { rustBinary, PLUGIN_ROOT } from "./helpers/rust-bin.mjs";

const NOW = 1_750_000_000_000;

function rawGet(port, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function waitForLine(stream, pattern, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; got:\n${buf}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const m = buf.match(pattern);
      if (m) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolve(m);
      }
    };
    stream.on("data", onData);
  });
}

function buildFixtureHome(root, { token = "secret-tok" } = {}) {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "config.json"),
    JSON.stringify({
      dashboard: { bind: "127.0.0.1", port: 0, token, tray: false, https: false },
      grading: { enabled: true },
      display: { money: false },
    }),
  );
  const rd = join(root, "output", "C--code-demo", "sweep-1");
  mkdirSync(join(rd, "results"), { recursive: true });
  const t = NOW / 1000;
  writeFileSync(
    join(rd, "manifest.json"),
    JSON.stringify({
      goal: "demo sweep",
      tasks: [
        { id: "a", provider: "ollama", model: "glm-5.2:cloud", prompt: "check a" },
        { id: "b", provider: "ollama", model: "minimax-m3:cloud", prompt: "check b" },
      ],
    }),
  );
  writeFileSync(
    join(rd, "run.log"),
    [
      JSON.stringify({
        ts: new Date(NOW - 60_000).toISOString(),
        event: "run-start",
        pid: 1,
        tasks: [
          { id: "a", provider: "ollama", model: "glm-5.2:cloud" },
          { id: "b", provider: "ollama", model: "minimax-m3:cloud" },
        ],
      }),
      JSON.stringify({
        ts: new Date(NOW - 30_000).toISOString(),
        id: "a",
        state: "ok",
        durationMs: 1200,
        tokens: { input: 900, output: 100, cacheCreation: 0, cacheRead: 0 },
      }),
      JSON.stringify({
        ts: new Date(NOW).toISOString(),
        id: "b",
        state: "running",
        tokens: { input: 500, output: 100, cacheCreation: 0, cacheRead: 0 },
      }),
    ].join("\n") + "\n",
  );
  utimesSync(join(rd, "run.log"), t, t);
  touchHeartbeat(rd, new Date(NOW).toISOString(), 1);
  utimesSync(heartbeatPath(rd), t, t);
  writeFileSync(
    join(rd, "results", "a.json"),
    JSON.stringify({
      id: "a",
      provider: "ollama",
      runner: "ollama",
      model: "glm-5.2:cloud",
      ok: true,
      exit: 0,
      durationMs: 1200,
      prompt: "check a",
      output: "looks good",
    }),
  );
  writeFileSync(join(rd, "report.md"), "# Report\n\nAll clear.\n");
  writeFileSync(join(rd, "digest.md"), "# Digest\n\nSummary.\n");
}

test("serve Rust vs JS A/B parity: HTML, assets, token gate, traversal, runs/detail/leaf/report/digest, SSE, and CLI verbs", async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-serve-ab-")));
  const home = join(base, "home");
  buildFixtureHome(home, { token: "secret-tok" });

  // Start JS oracle server on ephemeral port
  const prevHome = process.env.SWARM_HOME;
  const prevCfg = process.env.SWARM_CONFIG;
  process.env.SWARM_HOME = home;
  process.env.SWARM_CONFIG = join(home, "config.json");
  const cfg = getConfig();
  const jsServer = createServer({
    home,
    cfg,
    now: () => NOW,
    _refreshPrices: async () => {},
    _refreshRoster: async () => {},
  });
  await new Promise((r) => jsServer.listen(0, "127.0.0.1", r));
  const jsPort = jsServer.address().port;

  // Start Rust native server on ephemeral port
  const rustChild = spawn(
    rustBinary(),
    ["--plugin-root", PLUGIN_ROOT, "--state-dir", home, "serve", "--bind", "127.0.0.1", "--port", "0"],
    {
      env: {
        ...process.env,
        SWARM_HOME: home,
        SWARM_CONFIG: join(home, "config.json"),
        SWARM_SERVE_NOW_MS: String(NOW),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let rustPort;
  try {
    const match = await waitForLine(rustChild.stdout, /serving ~\/\.swarm\/runs on port (\d+)/);
    rustPort = Number(match[1]);

    const q = "?t=secret-tok";
    const exactRoutes = [
      "/",
      `/${q}`,
      `/manifest.webmanifest${q}`,
      `/swarm-32.png${q}`,
      `/swarm-nav.svg${q}`,
      `/swarm-textured.png${q}`,
      `/favicon.svg${q}`,
      `/icon-192.png${q}`,
      `/icon-maskable-512.png${q}`,
      `/icon-999.png${q}`,
      `/perf.js${q}`,
      `/desktop.js${q}`,
      `/live.js${q}`,
      `/logos.js${q}`,
      `/api/runs${q}`,
      `/api/runs/C--code-demo/sweep-1${q}`,
      `/api/runs/C--code-demo/sweep-1/report${q}`,
      `/api/runs/C--code-demo/sweep-1/digest${q}`,
      `/api/runs/C--code-demo/sweep-1/leaves/a${q}`,
      `/api/runs/C--code-demo/sweep-1/leaves/b${q}`,
      `/api/runs/C--code-demo/%2e%2e${q}`,
      `/api/cost${q}`,
      `/api/perf?aspect=bogus&t=secret-tok`,
    ];

    for (const path of exactRoutes) {
      const [js, rust] = await Promise.all([rawGet(jsPort, path), rawGet(rustPort, path)]);
      assert.equal(rust.status, js.status, `status mismatch on ${path}`);
      assert.equal(rust.headers["content-type"], js.headers["content-type"], `content-type mismatch on ${path}`);
      assert.equal(rust.headers["cache-control"], js.headers["cache-control"], `cache-control mismatch on ${path}`);
      if (js.headers["content-type"]?.includes("application/json")) {
        assert.deepEqual(
          JSON.parse(rust.body.toString("utf8")),
          JSON.parse(js.body.toString("utf8")),
          `JSON body mismatch on ${path}`,
        );
      } else {
        assert.equal(Buffer.compare(rust.body, js.body), 0, `body byte mismatch on ${path}`);
      }
    }

    // 405 GET-only parity
    {
      const [js, rust] = await Promise.all([rawGet(jsPort, `/${q}`, "POST"), rawGet(rustPort, `/${q}`, "POST")]);
      assert.equal(rust.status, 405);
      assert.equal(rust.status, js.status);
    }

    // SSE /events emits `: connected\n\n`
    await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: rustPort, path: `/events${q}` }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["content-type"], "text/event-stream");
        res.once("data", (chunk) => {
          assert.equal(chunk.toString("utf8"), ": connected\n\n");
          req.destroy();
          resolve();
        });
      });
      req.on("error", (e) => {
        if (e.code !== "ECONNRESET") reject(e);
      });
    });

    // CLI verb check: `serve status` sees the live Rust daemon, `serve disable`/`enable` toggles config
    const st = spawnSync(
      rustBinary(),
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", home, "serve", "status"],
      { encoding: "utf8", env: { ...process.env, SWARM_HOME: home }, windowsHide: true },
    );
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /dashboard: running/);

    const dis = spawnSync(
      rustBinary(),
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", home, "serve", "disable"],
      { encoding: "utf8", env: { ...process.env, SWARM_HOME: home, SWARM_CONFIG: join(home, "config.json") }, windowsHide: true },
    );
    assert.equal(dis.status, 0, dis.stderr);
    assert.match(dis.stdout, /dashboard: disabled/);
  } finally {
    rustChild.kill();
    await new Promise((r) => jsServer.close(r));
    if (prevHome === undefined) delete process.env.SWARM_HOME;
    else process.env.SWARM_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.SWARM_CONFIG;
    else process.env.SWARM_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});
