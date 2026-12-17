// The WSL swarm service's lifecycle: install into the distro, the systemctl verbs, status,
// the unit's run entry, and hold, which releases once the service has been idle.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { getConfig, swarmHome as defaultSwarmHome, wslSettings } from "../config.mjs";
import { lastLine, readToken, runInDistro, shq, tokenPath } from "./distro.mjs";
import {
  NODE22_SH, SERVICE_ENTRY_REL, SERVICE_SHIM, SERVICE_SHIM_ENTRY_REL, SERVICE_UNIT, SERVICE_UNIT_REL, winToWsl,
} from "./paths.mjs";
import { enabledProviderIds } from "../providers.mjs";
import { defaultProviderRegistry } from "../default-providers.mjs";
import { AGY_PENDING, AGY_PLUGIN_DIR, PLUGIN_COPY_ROOT, PLUGIN_DIR, completeCopyTest, pluginIdentity } from "./plugin-copy.mjs";
import { PROTOCOL, startService } from "./service.mjs";
import { serviceRunsRoot } from "./run-dirs.mjs";

export const UNIT = SERVICE_UNIT;
const HOLD_INTERVAL_MS = 30_000;
const HOLD_IDLE_POLLS = 2;
const HOLD_FAILED_POLLS = 10;

function fetchHealth({ port, token }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: `/${PROTOCOL}/health`, headers: { authorization: `Bearer ${token}` }, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`health answered ${res.statusCode}`));
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("health timed out")));
    req.on("error", reject);
    req.end();
  });
}

const DEFAULT_IO = {
  wsl: runInDistro,
  icacls: (args) => spawnSync("icacls", args, { encoding: "utf8", windowsHide: true }),
  clipboard: (text) => spawnSync("clip", { input: text, windowsHide: true }),
  health: fetchHealth,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.log(line),
};

// systemd double-quoted word: \ and " escaped, and % doubled so no specifier expands.
const unitWord = (text) => `"${String(text).replace(/[\\"%]/g, (c) => (c === "%" ? "%%" : `\\${c}`))}"`;
// An ExecStart word also expands $NAME, so a literal $ is written $$.
const execWord = (text) => unitWord(String(text).replace(/\$/g, "$$$$"));

export function unitText({ nodePath, entry, swarmHome, distro, loginPath }) {
  return [
    "[Unit]",
    "Description=Swarm WSL service",
    "",
    "[Service]",
    `ExecStart=${execWord(nodePath)} ${execWord(entry)} service run`,
    `Environment=${unitWord(`SWARM_HOME=${swarmHome}`)}`,
    // User services do not inherit WSL_DISTRO_NAME, and hostId and the engine's host check read it.
    `Environment=${unitWord(`WSL_DISTRO_NAME=${distro}`)}`,
    // systemd sets no PATH for a user unit, and a native claude lives in ~/.local/bin.
    `Environment=${unitWord(`PATH=${loginPath}`)}`,
    "Restart=on-failure",
    // Engines and exec workers are the service's children; the default control-group kill would end every live run.
    "KillMode=process",
    // One runaway engine must not exhaust the distro; 75% leaves headroom to recover.
    "MemoryMax=75%",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

// A running copy is named by its identity, so the copy's own mtimes never enter the name.
function runningVersion(root = PLUGIN_DIR) {
  const copyRoot = resolve(homedir(), PLUGIN_COPY_ROOT.slice(2));
  return resolve(dirname(root)) === copyRoot ? basename(root) : pluginIdentity(root);
}

function settingsOf(cfg) {
  const settings = wslSettings(cfg);
  if (!settings) throw new Error('swarm service needs a wsl block — e.g. "wsl": {"distro": "my-distro"} in ~/.swarm/config.json');
  return settings;
}

const base64 = (text) => Buffer.from(text).toString("base64");

// The distro-local legacy tree root is computed by the distro's own Node, and JSON.stringify
// escapes a home containing a quote or a backslash — never interpolated into a JSON literal.
const LEGACY_TREE_ROOTS = 'process.stdout.write(JSON.stringify([require("node:path").posix.join(require("node:os").homedir(), ".swarm/worktrees")]))';

export function shimText({ node, entry, home }) {
  const legacyRoots = `"$(${shq(node)} -e ${shq(LEGACY_TREE_ROOTS)})"`;
  return `#!/bin/sh\nSWARM_HOME=${shq(winToWsl(home))} SWARM_LEGACY_TREE_ROOTS=${legacyRoots} exec ${shq(node)} ${shq(entry)} "$@"\n`;
}

const writeScript = (file, text, mode) =>
  `mkdir -p ${posix.dirname(file)} && printf %s ${base64(text)} | base64 -d > ${file} && chmod ${mode} ${file}`;

function inDistro(io, distro, script, what) {
  const r = io.wsl(distro, script);
  if (r.status !== 0) throw new Error(`swarm: ${what} failed in ${distro}: ${(r.stderr || r.error?.message || "no output").trim()}`);
  return (r.stdout ?? "").trim();
}

function ensureToken(home, { platform, user, io }) {
  const file = tokenPath(home);
  mkdirSync(home, { recursive: true });
  if (existsSync(file) && readFileSync(file, "utf8").trim() !== "") {
    io.log(`wsl token kept at ${file}`);
  } else {
    rmSync(file, { force: true });
    writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    io.log(`wsl token generated at ${file}`);
  }
  if (platform === "win32") {
    const r = io.icacls([file, "/inheritance:r", "/grant:r", `${user}:F`]);
    if (r.status !== 0) throw new Error(`swarm: could not restrict ${file} to ${user} — icacls exited ${r.status}`);
  }
}

// The vendored record names the identity it was registered from and whether that source copy
// was complete when it was registered. A pending copy records complete: false before the
// attempt, so an absent agy still leaves it; the detached fetch re-runs the command once the
// launcher lands. `complete: null` decides from the copy's own markers inside the distro, so
// enabling antigravity after the fetch already finished registers complete in one step.
export const AGY_VERSION_FILE = ".swarm-agy-version";

export function agyRegistrationCommand({ copy, version, complete }) {
  const vendored = `$HOME/${AGY_PLUGIN_DIR.slice(2)}`;
  const record = `${vendored}/${AGY_VERSION_FILE}`;
  const identity = `"identity":"${version}"`;
  const readiness = complete === null
    ? `ready=0; ${completeCopyTest(shq(copy))} && ready=1`
    : `ready=${complete ? 1 : 0}`;
  const write = (value) => `printf '%s' ${shq(JSON.stringify({ identity: version, complete: value }))} > ${record}.tmp-$$ && mv ${record}.tmp-$$ ${record}`;
  return [
    readiness,
    `rec=$(cat ${record} 2>/dev/null)`,
    `if [ "$ready" = 1 ]; then case "$rec" in *'${identity},"complete":true'*) echo agy-current; exit 0;; esac; else case "$rec" in *'${identity}'*) echo agy-current; exit 0;; esac; mkdir -p ${vendored}; ${write(false)}; fi`,
    "command -v agy >/dev/null 2>&1 || { echo agy-absent; exit 0; }",
    `agy plugin install ${shq(copy)} >/dev/null 2>&1 || { echo agy-failed; exit 0; }`,
    `[ -d ${vendored} ] || { echo agy-failed; exit 0; }`,
    `if [ "$ready" = 1 ]; then ${write(true)}; fi`,
    "echo agy-registered",
  ].join("; ");
}

/** Runs inside the distro, from the fetched launcher's completion step. */
export function completeAgyRegistration(copy, identity) {
  if (!existsSync(join(copy, AGY_PENDING))) return null;
  const r = spawnSync("sh", ["-c", agyRegistrationCommand({ copy, version: identity, complete: true })], { encoding: "utf8" });
  const out = lastLine(r.stdout ?? "");
  if (out === "agy-registered" || out === "agy-current") rmSync(join(copy, AGY_PENDING), { force: true });
  return out;
}

// Antigravity loads hooks only from a plugin installed into agy, and agy vendors a copy, so a
// leaf in the distro runs unguarded until the current copy is installed there.
function registerAgyPlugin(io, distro, copy, version) {
  const out = inDistro(io, distro, agyRegistrationCommand({ copy, version, complete: null }), "register the plugin with agy");
  if (out.includes("agy-absent")) io.log(`antigravity is enabled but agy is not on the ${distro} login PATH — install agy there, then rerun swarm service install`);
  if (out.includes("agy-registered")) io.log(`swarm plugin ${version} installed into the ${distro} agy`);
}

function enableLinger(io, distro) {
  const out = inDistro(io, distro, "if [ \"$(loginctl show-user $(id -un) -p Linger --value)\" = yes ] || sudo -n loginctl enable-linger $USER; then echo linger-ok; else echo linger-needed:$USER; fi", "enable linger");
  const needed = /linger-needed:(\S+)/.exec(out);
  if (!needed) return;
  const command = `sudo loginctl enable-linger ${needed[1]}`;
  io.clipboard(command);
  throw new Error(`swarm: could not enable linger in ${distro} — run in ${distro}: ${command} (copied to the clipboard), then rerun swarm service install`);
}

const readInDistro = (io, distro, file) => io.wsl(distro, `cat ${file} 2>/dev/null; true`).stdout ?? "";

async function restartIfIdle(io, { distro, port, home, version, changed }) {
  const health = await io.health({ port, token: readToken(home) }).catch(() => null);
  if (!health || (health.version === version && !changed)) return;
  if (health.live === 0) {
    inDistro(io, distro, `systemctl --user restart ${UNIT}`, "restart the service");
  } else if (health.live > 0) {
    io.log(`swarm: the service is busy (${health.live} live) — run swarm service restart when it is idle`);
  }
}

export async function install({
  cfg = getConfig(),
  home = defaultSwarmHome(),
  pluginRoot = PLUGIN_DIR,
  version = pluginIdentity(pluginRoot),
  platform = process.platform,
  user = process.env.USERNAME || userInfo().username,
  ...seams
} = {}) {
  const io = { ...DEFAULT_IO, ...seams };
  const { distro, port } = settingsOf(cfg);
  ensureToken(home, { platform, user, io });

  const node = lastLine(inDistro(io, distro, NODE22_SH, "resolve Node 22"));
  const loginPath = lastLine(inDistro(io, distro, 'printf %s "$PATH"', "read the login PATH"));
  if (!loginPath) throw new Error(`swarm: the login PATH in ${distro} is empty — check the distro's shell profile`);
  const wslPlugin = winToWsl(pluginRoot);
  const distroHome = winToWsl(home);
  // The provider gate is decided once, here, and travels into the copy so a pending copy
  // carries `.swarm-agy-pending` before its detached fetch spawns.
  const agy = enabledProviderIds(cfg, defaultProviderRegistry()).includes("antigravity");
  const copyJs = [
    `import { ensurePluginCopy } from ${JSON.stringify(`${wslPlugin}/src/wsl/plugin-copy.mjs`)};`,
    `process.stdout.write(ensurePluginCopy(${JSON.stringify(wslPlugin)}, ${JSON.stringify(version)}, ${JSON.stringify(PLUGIN_COPY_ROOT)}, { agy: ${agy} }));`,
  ].join("\n");
  // SWARM_HOME matches the unit and shim, so install-time and service-startup fetches derive
  // one state root; the resolved Node 22 runs the copy, so its process.execPath is the
  // completion executable the detached fetch is handed.
  const copy = lastLine(inDistro(io, distro,
    `printf %s ${base64(copyJs)} | base64 -d | SWARM_HOME=${shq(distroHome)} ${shq(node)} --input-type=module -`, "copy the plugin"));

  if (agy) registerAgyPlugin(io, distro, copy, version);

  const entry = posix.join(copy, SERVICE_ENTRY_REL);
  const unit = unitText({ nodePath: node, entry, swarmHome: winToWsl(home), distro, loginPath });
  const unitChanged = readInDistro(io, distro, `~/${SERVICE_UNIT_REL}`) !== unit;
  inDistro(io, distro, writeScript(`~/${SERVICE_UNIT_REL}`, unit, 644), "write the unit");
  // Linger must be on before the unit starts, or the service dies with the last WSL session.
  enableLinger(io, distro);
  inDistro(io, distro, `systemctl --user daemon-reload && systemctl --user enable --now ${UNIT}`, "enable the unit");

  const shim = shimText({ node, entry: posix.join(copy, SERVICE_SHIM_ENTRY_REL), home });
  const shimChanged = readInDistro(io, distro, `~/${SERVICE_SHIM}`) !== shim;
  await restartIfIdle(io, { distro, port, home, version, changed: unitChanged || shimChanged });

  inDistro(io, distro, writeScript(`~/${SERVICE_SHIM}`, shim, 755), "write the shim");
  // Earlier installs wrote the shim as ~/.local/bin/swarm; remove only that one, never a native swarm's.
  inDistro(io, distro, `f=~/.local/bin/swarm; if sed -n 2p "$f" 2>/dev/null | grep -q '^SWARM_HOME='; then rm -f "$f"; fi`, "remove the old shim");
  io.log(`swarm service installed in ${distro} from ${copy}`);
}

function control(verb, { cfg = getConfig(), ...seams } = {}) {
  const io = { ...DEFAULT_IO, ...seams };
  const { distro } = settingsOf(cfg);
  const r = io.wsl(distro, `systemctl --user ${verb} ${UNIT}`);
  if (r.status !== 0) {
    io.log(`swarm service ${verb} failed: ${(r.stderr ?? "").trim() || `exit ${r.status}`}`);
    return r.status ?? 1;
  }
  return 0;
}

export const start = (opts) => control("start", opts);
export const stop = (opts) => control("stop", opts);
export const restart = (opts) => control("restart", opts);

export async function status({ cfg = getConfig(), home = defaultSwarmHome(), ...seams } = {}) {
  const io = { ...DEFAULT_IO, ...seams };
  const { port } = settingsOf(cfg);
  const token = readToken(home);
  try {
    io.log(JSON.stringify(await io.health({ port, token })));
    return 0;
  } catch (err) {
    io.log(`swarm service unreachable on port ${port}: ${err.message}`);
    return 1;
  }
}

export function run({ cfg = getConfig(), home = defaultSwarmHome(), version = runningVersion() } = {}) {
  const { port, cloneRoot } = settingsOf(cfg);
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  return startService({ port, cloneRoot, runsRoot: serviceRunsRoot(), readToken: () => readToken(home), version, heartbeatMs });
}

export async function hold({ cfg = getConfig(), home = defaultSwarmHome(), ...seams } = {}) {
  const io = { ...DEFAULT_IO, ...seams };
  const { port } = settingsOf(cfg);
  const token = readToken(home);
  let polls = 0;
  let idle = 0;
  let failed = 0;
  while (idle < HOLD_IDLE_POLLS && failed < HOLD_FAILED_POLLS) {
    if (polls > 0) await io.sleep(HOLD_INTERVAL_MS);
    polls += 1;
    try {
      const { live } = await io.health({ port, token });
      failed = 0;
      idle = live === 0 ? idle + 1 : 0;
    } catch (err) {
      io.log(`swarm service: health poll failed — ${err.message}`);
      failed += 1;
      idle = 0;
    }
  }
  io.log(failed < HOLD_FAILED_POLLS
    ? `swarm service idle for ${HOLD_IDLE_POLLS} polls — hold released`
    : `swarm service gone after ${HOLD_FAILED_POLLS} failed polls — hold released`);
  return polls;
}
