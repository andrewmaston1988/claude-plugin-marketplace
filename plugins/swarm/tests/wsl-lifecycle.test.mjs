import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { hold, install, shimText, unitText } from "../src/wsl/lifecycle.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";
import { setSink } from "../src/ui.mjs";
import { cmdService } from "../scripts/cmd-service.mjs";
import { USAGE } from "../scripts/usage.mjs";

const CFG = { wsl: { distro: "my-distro" } };

function fakeDistro(scripts) {
  return (distro, script) => {
    scripts.push(script);
    const stdout = script.includes("nvm which 22") ? "/home/ubuntu/.nvm/versions/node/v22.14.0/bin/node\n"
      : script.includes("--input-type=module") ? "/home/ubuntu/.swarm/plugin/0.1.0\n"
      : script.includes("enable-linger") ? "linger-ok\n"
      : script.includes('"$PATH"') ? "/home/ubuntu/.local/bin:/usr/bin:/bin\n"
      : "";
    return { status: 0, stdout, stderr: "" };
  };
}

test("unitText runs the absolute node with SWARM_HOME, the login PATH and restart", () => {
  const u = unitText({ nodePath: "/n/v22/bin/node", entry: "/p/scripts/swarm.mjs", swarmHome: "/mnt/c/Users/a/.swarm", distro: "my-distro", loginPath: "/home/u/.local/bin:/usr/bin" });
  match(u, /^ExecStart="\/n\/v22\/bin\/node" "\/p\/scripts\/swarm\.mjs" service run$/m);
  match(u, /^Environment="SWARM_HOME=\/mnt\/c\/Users\/a\/\.swarm"$/m);
  match(u, /^Environment="WSL_DISTRO_NAME=my-distro"$/m);
  match(u, /^Environment="PATH=\/home\/u\/\.local\/bin:\/usr\/bin"$/m);
  match(u, /^Restart=on-failure$/m);
  match(u, /^WantedBy=default\.target$/m);
});

test("unitText stops only the service process, so a restart leaves live runs alone", () => {
  const u = unitText({ nodePath: "/n/node", entry: "/p/scripts/swarm.mjs", swarmHome: "/h", distro: "d", loginPath: "/usr/bin" });
  match(u, /^KillMode=process$/m);
});

test("unitText caps the service's memory at 75% of physical memory", () => {
  const u = unitText({ nodePath: "/n/node", entry: "/p/scripts/swarm.mjs", swarmHome: "/h", distro: "d", loginPath: "/usr/bin" });
  match(u, /^MemoryMax=75%$/m);
});

test("unitText quotes a home with a space, and escapes % in a node path", () => {
  const u = unitText({ nodePath: "/x/100%/node", entry: "/p/scripts/swarm.mjs", swarmHome: winToWsl("C:\\Users\\First Last\\.swarm"), distro: "my-distro", loginPath: "/usr/bin" });
  match(u, /^Environment="SWARM_HOME=\/mnt\/c\/Users\/First Last\/\.swarm"$/m);
  match(u, /^ExecStart="\/x\/100%%\/node" "\/p\/scripts\/swarm\.mjs" service run$/m);
});

test("install writes the captured login PATH into the unit", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "install-test-token");
  const scripts = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: fakeDistro(scripts),
    health: async () => {
      throw new Error("not running");
    },
    clipboard: () => {},
    log: () => {},
  });
  const write = scripts.find((script) => script.includes("base64 -d > ~/.config/systemd/user/swarm-service.service "));
  const unit = Buffer.from(/printf %s (\S+) \| base64 -d > /.exec(write)[1], "base64").toString();
  match(unit, /^Environment="PATH=\/home\/ubuntu\/\.local\/bin:\/usr\/bin:\/bin"$/m);
});

test("hold exits after two idle polls and not before", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "hold-test-token");
  const live = [0, 3, 0, 0, 9];
  const sleeps = [];
  const polls = await hold({
    cfg: CFG,
    home,
    health: async () => ({ live: live.shift() }),
    sleep: async (ms) => sleeps.push(ms),
    log: () => {},
  });
  equal(polls, 4);
  deepEqual(sleeps, [30_000, 30_000, 30_000]);
  deepEqual(live, [9]);
});

test("hold does not count a failed poll as idle", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "hold-test-token");
  const replies = [new Error("refused"), { live: 0 }, new Error("refused"), { live: 0 }, { live: 0 }];
  const polls = await hold({
    cfg: CFG,
    home,
    health: async () => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async () => {},
    log: () => {},
  });
  equal(polls, 5);
  deepEqual(replies, []);
});

test("hold gives up after ten failed polls in a row", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "hold-test-token");
  let calls = 0;
  const polls = await hold({
    cfg: CFG,
    home,
    health: async () => {
      calls += 1;
      throw new Error("refused");
    },
    sleep: async () => {},
    log: () => {},
  });
  equal(polls, 10);
  equal(calls, 10);
});

test("the distro shim single-quotes paths with spaces", () => {
  const text = shimText({
    node: "/home/ubuntu/.nvm/versions/node/v22.14.0/bin/node",
    entry: "/home/ubuntu/.swarm/plugin/0.1.0/bin/swarm.mjs",
    home: "C:\\Users\\First Last\\.swarm",
  });
  match(text, /^SWARM_HOME='\/mnt\/c\/Users\/First Last\/\.swarm' SWARM_LEGACY_TREE_ROOTS="\$\('\/home\/ubuntu\/\.nvm\/versions\/node\/v22\.14\.0\/bin\/node' -e '[^']*'\)" exec '\/home\/ubuntu\/\.nvm\/versions\/node\/v22\.14\.0\/bin\/node' '\/home\/ubuntu\/\.swarm\/plugin\/0\.1\.0\/bin\/swarm\.mjs' "\$@"$/m);
});

test("install enables linger before it enables and starts the unit", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "linger-order-token");
  const scripts = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: fakeDistro(scripts),
    health: async () => {
      throw new Error("not running");
    },
    clipboard: () => {},
    log: () => {},
  });
  const linger = scripts.findIndex((script) => script.includes("enable-linger"));
  const enable = scripts.findIndex((script) => script.includes("systemctl --user enable --now swarm-service"));
  ok(linger !== -1 && enable !== -1, "install must run both linger and enable");
  ok(linger < enable, `linger ran at ${linger}, enable ran at ${enable}`);
});

test("install fails naming the linger fix when linger cannot be enabled", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "linger-fail-token");
  const scripts = [];
  const inner = fakeDistro([]);
  const wsl = (distro, script) => {
    scripts.push(script);
    if (script.includes("enable-linger")) return { status: 0, stdout: "linger-needed:ubuntu\n", stderr: "" };
    return inner(distro, script);
  };
  await rejects(
    install({
      cfg: CFG,
      home,
      platform: "linux",
      version: "0.2.0",
      wsl,
      health: async () => {
        throw new Error("not running");
      },
      clipboard: () => {},
      log: () => {},
    }),
    /sudo loginctl enable-linger ubuntu/,
  );
  ok(!scripts.some((script) => script.includes("systemctl --user enable --now")), "the unit must not be enabled when linger failed");
});

test("install restarts an old idle service onto the new copy", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "restart-test-token");
  const scripts = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: fakeDistro(scripts),
    health: async () => ({ version: "0.1.0", live: 0 }),
    clipboard: () => {},
    log: () => {},
  });
  ok(scripts.includes("systemctl --user restart swarm-service"));
});

function diskDistro(files, scripts) {
  const inner = fakeDistro(scripts);
  return (distro, script) => {
    const write = /printf %s (\S+) \| base64 -d > (\S+) /.exec(script);
    if (write) files.set(write[2], Buffer.from(write[1], "base64").toString());
    const read = /^cat (\S+) 2>/.exec(script);
    if (read) return { status: 0, stdout: files.get(read[1]) ?? "", stderr: "" };
    return inner(distro, script);
  };
}

const UNIT_FILE = "~/.config/systemd/user/swarm-service.service";
const SHIM_FILE = "~/.local/bin/swarm-service";

test("install restarts an idle current service when the unit text on disk differs", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "restart-test-token");
  const files = new Map([[UNIT_FILE, "[Unit]\nold\n"]]);
  const scripts = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: diskDistro(files, scripts),
    health: async () => ({ version: "0.2.0", live: 0 }),
    clipboard: () => {},
    log: () => {},
  });
  ok(scripts.includes("systemctl --user restart swarm-service"));
});

test("install restarts an idle current service when the shim on disk differs", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "restart-test-token");
  const files = new Map([[SHIM_FILE, "#!/bin/sh\nold\n"]]);
  const scripts = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: diskDistro(files, scripts),
    health: async () => ({ version: "0.2.0", live: 0 }),
    clipboard: () => {},
    log: () => {},
  });
  ok(scripts.includes("systemctl --user restart swarm-service"));
});

test("install leaves an idle current service running when the unit and shim are unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "restart-test-token");
  const files = new Map();
  const scripts = [];
  const opts = {
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: diskDistro(files, scripts),
    clipboard: () => {},
    log: () => {},
  };
  await install({ ...opts, health: async () => { throw new Error("not running"); } });
  scripts.length = 0;
  await install({ ...opts, health: async () => ({ version: "0.2.0", live: 0 }) });
  ok(!scripts.some((script) => script.includes("systemctl --user restart")));
});

test("install leaves a busy old service running and names swarm service restart", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "restart-test-token");
  const scripts = [];
  const printed = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: fakeDistro(scripts),
    health: async () => ({ version: "0.1.0", live: 2 }),
    clipboard: () => {},
    log: (line) => printed.push(line),
  });
  ok(!scripts.some((script) => script.includes("systemctl --user restart")));
  match(printed.join("\n"), /the service is busy \(2 live\) — run swarm service restart when it is idle/);
});

test("install generates a token once and never prints it", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  const scripts = [];
  const printed = [];
  const icacls = [];
  const opts = {
    cfg: CFG,
    home,
    platform: "win32",
    user: "andrew",
    wsl: fakeDistro(scripts),
    icacls: (args) => {
      icacls.push(args);
      return { status: 0 };
    },
    health: async () => {
      throw new Error("not running");
    },
    clipboard: () => {},
    log: (line) => printed.push(line),
  };

  await install(opts);
  const token = readFileSync(join(home, "wsl-token"), "utf8");
  match(token, /^[0-9a-f]{64}$/);

  await install(opts);
  equal(readFileSync(join(home, "wsl-token"), "utf8"), token);

  const output = [...printed, ...scripts, ...icacls.flat()].join("\n");
  equal(output.includes(token), false);
  deepEqual(icacls.at(-1), [join(home, "wsl-token"), "/inheritance:r", "/grant:r", "andrew:F"]);
});

test("install replaces a blank token file with a new token", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), " \n");
  const printed = [];
  await install({
    cfg: CFG,
    home,
    platform: "linux",
    version: "0.2.0",
    wsl: fakeDistro([]),
    health: async () => {
      throw new Error("not running");
    },
    clipboard: () => {},
    log: (line) => printed.push(line),
  });
  match(readFileSync(join(home, "wsl-token"), "utf8"), /^[0-9a-f]{64}$/);
  match(printed.join("\n"), /wsl token generated at /);
});

test("swarm service with no subcommand prints usage and exits 1", async () => {
  const stdout = [];
  const stderr = [];
  const capture = (lines) => ({ write: (text) => lines.push(text) });
  const restore = setSink({ stdout: capture(stdout), stderr: capture(stderr) });
  let code;
  try {
    code = await cmdService([]);
  } finally {
    restore();
  }
  equal(code, 1);
  deepEqual(stdout, []);
  equal(stderr.join(""), `${USAGE}\n`);
});

// The agy step runs for real under a POSIX shell, against a fake agy that vendors the copy the
// way the real one does, so the version check is exercised, not just its text.
function agyDistro({ copy, home, calls, agyOnPath = true }) {
  const bin = join(home, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "agy"), [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(calls)}`,
    'mkdir -p "$HOME/.gemini/config/plugins/swarm" && cp "$3/.swarm-copy-complete" "$HOME/.gemini/config/plugins/swarm/"',
    "",
  ].join("\n"), { mode: 0o755 });
  const inner = fakeDistro([]);
  return (distro, script) => {
    if (script.includes("--input-type=module")) return { status: 0, stdout: `${copy}\n`, stderr: "" };
    if (!script.includes("command -v agy")) return inner(distro, script);
    const path = agyOnPath ? `${bin}:/usr/bin:/bin` : "/usr/bin:/bin";
    return spawnSync("sh", ["-c", script], { encoding: "utf8", env: { HOME: home, PATH: path } });
  };
}

const ANTIGRAVITY_ON = (() => {
  const base = loadConfig();
  return { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: true } } };
})();
const POSIX_ONLY = { skip: process.platform === "win32" && "the distro script needs a POSIX sh" };

test("the distro shim exports the distro-local legacy tree root computed by the distro's node", POSIX_ONLY, () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-shim-"));
  const entry = join(home, "print-env.mjs");
  writeFileSync(entry, "process.stdout.write(process.env.SWARM_LEGACY_TREE_ROOTS ?? '');\n");
  const text = shimText({ node: process.execPath, entry, home: "C:\\Users\\me\\.swarm" });
  const r = spawnSync("sh", ["-c", text], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
  equal(r.status, 0, r.stderr);
  deepEqual(JSON.parse(r.stdout), [join(home, ".swarm", "worktrees")]);
});

async function installWith({ cfg = ANTIGRAVITY_ON, version, wsl, logs = [] }) {
  const home = mkdtempSync(join(tmpdir(), "swarm-lifecycle-"));
  writeFileSync(join(home, "wsl-token"), "agy-test-token");
  await install({ cfg, home, platform: "linux", version, wsl, health: async () => { throw new Error("not running"); }, clipboard: () => {}, log: (l) => logs.push(l) });
  return logs;
}

function agyFixture(version) {
  const root = mkdtempSync(join(tmpdir(), "swarm-agy-"));
  const copy = join(root, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, ".swarm-copy-complete"), `${version}\n`);
  return { root, copy, calls: join(root, "agy-calls") };
}

const agyCalls = (calls) => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);

test("install vendors the plugin into the distro agy once per version", POSIX_ONLY, async () => {
  const { root, copy, calls } = agyFixture("0.2.0");
  const wsl = agyDistro({ copy, home: root, calls });
  const logs = await installWith({ version: "0.2.0", wsl });
  deepEqual(agyCalls(calls), [`plugin install ${copy}`]);
  ok(logs.some((l) => l.includes("swarm plugin 0.2.0 installed into the my-distro agy")), logs.join("\n"));

  await installWith({ version: "0.2.0", wsl });
  equal(agyCalls(calls).length, 1, "a current vendored copy must not be reinstalled");

  writeFileSync(join(copy, ".swarm-copy-complete"), "0.3.0\n");
  await installWith({ version: "0.3.0", wsl });
  equal(agyCalls(calls).length, 2, "a new version must replace the stale vendored copy");
});

test("install names a missing agy when antigravity is enabled", POSIX_ONLY, async () => {
  const { root, copy, calls } = agyFixture("0.2.0");
  const logs = await installWith({ version: "0.2.0", wsl: agyDistro({ copy, home: root, calls, agyOnPath: false }) });
  deepEqual(agyCalls(calls), []);
  ok(logs.some((l) => l.includes("agy is not on the my-distro login PATH")), logs.join("\n"));
});

test("install leaves agy alone when antigravity is not enabled", async () => {
  const scripts = [];
  await installWith({ cfg: CFG, version: "0.2.0", wsl: fakeDistro(scripts) });
  ok(!scripts.some((s) => s.includes("agy")), "no agy step without the antigravity provider");
});

function oldShimDistro(home) {
  const inner = fakeDistro([]);
  return (distro, script) => {
    if (!script.includes("~/.local/bin/swarm;")) return inner(distro, script);
    return spawnSync("sh", ["-c", script], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
  };
}

test("install removes the old service shim at ~/.local/bin/swarm but keeps a native swarm's", POSIX_ONLY, async () => {
  for (const [text, kept] of [
    [shimText({ node: "/n/node", entry: "/c/bin/swarm.mjs", home: "C:/Users/me/.swarm" }), false],
    ['#!/usr/bin/env bash\nexec "/n/node" "/h/.local/bin/swarm-resolver.mjs" bin/swarm.mjs "$@"\n', true],
  ]) {
    const home = mkdtempSync(join(tmpdir(), "swarm-oldshim-"));
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "swarm"), text);
    await installWith({ cfg: CFG, version: "0.2.0", wsl: oldShimDistro(home) });
    equal(existsSync(join(home, ".local", "bin", "swarm")), kept);
  }
});
