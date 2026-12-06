// The checks `swarm service doctor` runs against the WSL service. Each check is an injected probe
// resolving to { ok, detail }; defaultProbes(cfg) builds the real ones over wsl.exe and HTTP.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { swarmHome, wslSettings } from "../config.mjs";
import { enabledProviderIds } from "../providers.mjs";
import { defaultProviderRegistry } from "../default-providers.mjs";
import { NODE22_SH, winToWsl } from "./paths.mjs";
import { AGY_PLUGIN_DIR, MARKER as COPY_MARKER, pluginIdentity } from "./plugin-copy.mjs";
import { PROTOCOL } from "./service.mjs";

const UNIT = "swarm-service";
const PLUGIN_ROOT = "~/.swarm/plugin";
const NODE22 = `$(${NODE22_SH})`;
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function runInDistro(distro, script) {
  const r = spawnSync("wsl.exe", ["-d", distro, "--exec", "bash", "-lc", script], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const inHome = (p) => (p.startsWith("~/") ? `$HOME/${shq(p.slice(2))}` : shq(p));
const lastLine = (text) => text.trim().split("\n").pop() ?? "";
const UNIT_FILE = `~/.config/systemd/user/${UNIT}.service`;
const UNIT_PATH_MISSING = `the ${UNIT} unit has no PATH — run swarm service install`;

// The PATH the unit was written with, with unitWord's escapes undone.
const unitPathOf = (text) => {
  const line = /^Environment="PATH=((?:[^"\\]|\\.)*)"$/m.exec(text);
  return line ? line[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%") : null;
};

// wsl.conf is INI. Automount is on unless [automount] sets enabled=false; the last such line wins.
export function automountDisabled(text) {
  let section = "";
  let off = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = head[1].trim().toLowerCase();
      continue;
    }
    const kv = /^([^=]+?)\s*=\s*(.*?)\s*$/.exec(line);
    if (section === "automount" && kv && kv[1].toLowerCase() === "enabled") {
      off = kv[2].replace(/\s+[#;].*$/, "").toLowerCase() === "false";
    }
  }
  return off;
}

export async function runDoctor(probes) {
  const checks = [
    ["unit-active", probes.unitActive],
    ["linger", probes.linger],
    ["port-from-windows", probes.portFromWindows],
    ["token", probes.token],
    ["node-22", probes.node22],
    ["git", probes.git],
    ["claude-signed-in", probes.claudeSignedIn],
    ...probes.providers.map((id) => [`provider-${id}`, () => probes.provider(id)]),
    ["plugin-copy-version", probes.pluginCopyVersion],
    ["agy-plugin-in-distro", probes.agyPluginInDistro],
    ["clone-root-ext4", probes.cloneRootExt4],
    ["tree-root-ext4", probes.treeRootExt4],
    ["mount-root", probes.mountRoot],
    ["automount-off", probes.automountOff],
    ["overrides-resolve", probes.overridesResolve],
  ];
  const results = [];
  for (const [name, probe] of checks) {
    let verdict;
    try {
      verdict = await probe();
    } catch (e) {
      verdict = { ok: false, detail: e.message };
    }
    results.push({ name, ok: verdict.ok === true, detail: verdict.detail });
  }
  return results;
}

const providerJs = [
  "const copy = process.env.SWARM_COPY;",
  'const { loadConfig } = await import(copy + "/src/config.mjs");',
  'const { providerProblems } = await import(copy + "/src/provider-host-check.mjs");',
  "const problems = await providerProblems({ tasks: [{ provider: process.env.SWARM_PROVIDER }] }, loadConfig());",
  "process.stdout.write(JSON.stringify(problems));",
].join("\n");

export function defaultProbes(cfg, { wsl = runInDistro, fetchImpl = globalThis.fetch } = {}) {
  const settings = wslSettings(cfg);
  if (!settings) {
    throw new Error('swarm: service doctor needs a wsl block — add "wsl": {"distro": "<name>"} to ~/.swarm/config.json');
  }
  const sh = (script) => wsl(settings.distro, script);
  const version = pluginIdentity(PLUGIN_DIR);
  const providers = enabledProviderIds(cfg, defaultProviderRegistry()).filter((id) => id !== "claude");
  const tokenPath = join(swarmHome(), "wsl-token");
  const copyDir = `${PLUGIN_ROOT}/${version}`;

  const fsCheck = (key, path) => {
    const r = sh(`p=${inHome(path)}; while [ ! -e $p ] && [ $p != / ]; do p=$(dirname $p); done; stat -f -c %T $p`);
    if (r.status !== 0) return { ok: false, detail: `cannot stat ${path} in the distro: ${lastLine(r.stderr) || "no output"}` };
    const fs = r.stdout.trim();
    const ok = /^ext/.test(fs);
    return { ok, detail: ok ? `${path} is on ${fs}` : `${path} is on ${fs}, not the distro's ext4 — move wsl.${key} under the distro home` };
  };

  const tokenProbe = () => {
    const ok = existsSync(tokenPath) && statSync(tokenPath).size > 0;
    return { ok, detail: ok ? `${tokenPath} present` : `${tokenPath} missing — run swarm service install` };
  };

  async function portFromWindows() {
    if (!existsSync(tokenPath)) return { ok: false, detail: "no token to call the service with — run swarm service install" };
    const token = readFileSync(tokenPath, "utf8").trim();
    const port = settings.port;
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${port}/v1/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch (e) {
      return { ok: false, detail: `nothing answers on 127.0.0.1:${port} (${e.cause?.code ?? e.message}) — run swarm service start` };
    }
    if (res.status === 401) return { ok: false, detail: "the service refused the token in ~/.swarm/wsl-token — run swarm service install" };
    const body = await res.json().catch(() => ({}));
    if (res.status !== 200 || body.protocol !== PROTOCOL) {
      return { ok: false, detail: `answers as ${body.protocol ?? `HTTP ${res.status}`}, not ${PROTOCOL} — run swarm service restart` };
    }
    return { ok: true, detail: `serves ${PROTOCOL} on 127.0.0.1:${port} (version ${body.version}, ${body.live} live)` };
  }

  const servicePath = () => {
    const r = sh(`cat ${inHome(UNIT_FILE)}`);
    return r.status === 0 ? unitPathOf(r.stdout) : null;
  };

  const providerProbe = (id) => {
    const path = servicePath();
    if (path === null) return { ok: false, detail: UNIT_PATH_MISSING };
    const b64 = Buffer.from(providerJs).toString("base64");
    const r = sh(
      `printf %s ${b64} | base64 -d | env PATH=${shq(path)} SWARM_COPY=${inHome(copyDir)} SWARM_HOME=${shq(winToWsl(swarmHome()))} SWARM_PROVIDER=${shq(id)} ${NODE22} --input-type=module`
    );
    if (r.status !== 0) return { ok: false, detail: `the provider check did not run in the distro: ${lastLine(r.stderr) || "no output"}` };
    let problems;
    try {
      problems = JSON.parse(lastLine(r.stdout));
    } catch {
      return { ok: false, detail: "the provider check printed no result" };
    }
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    return { ok: true, detail: `${id} answers in the distro` };
  };

  return {
    unitActive: () => {
      const state = sh(`systemctl --user is-active ${UNIT}`).stdout.trim();
      return { ok: state === "active", detail: `${UNIT} is ${state || "not reported"}` };
    },
    linger: () => {
      const on = sh("loginctl show-user $(id -un) -p Linger --value").stdout.trim() === "yes";
      return { ok: on, detail: on ? "linger on — the service outlives the login session" : "linger off — run sudo loginctl enable-linger $USER in the distro" };
    },
    portFromWindows,
    token: tokenProbe,
    node22: () => {
      const r = sh(NODE22_SH);
      const path = r.stdout.trim();
      const ok = r.status === 0 && path.includes("/");
      return { ok, detail: ok ? path : "no Node 22 or later in the distro, through nvm or on the login PATH — install one there (nvm install 22)" };
    },
    git: () => {
      const r = sh("git --version");
      const ok = r.status === 0;
      return { ok, detail: ok ? r.stdout.trim() : "git is not on the distro PATH — install git in the distro" };
    },
    claudeSignedIn: () => {
      const path = servicePath();
      if (path === null) return { ok: false, detail: UNIT_PATH_MISSING };
      if (sh(`env PATH=${shq(path)} claude --version`).status !== 0) {
        return { ok: false, detail: "claude is not on the unit's PATH — install Claude Code in the distro, then run swarm service install" };
      }
      let account = null;
      try {
        account = JSON.parse(sh("cat ~/.claude.json").stdout).oauthAccount ?? null;
      } catch {
        account = null;
      }
      if (!account) return { ok: false, detail: "not signed in to Claude in the distro — run claude in the distro and sign in" };
      return { ok: true, detail: `signed in as ${account.emailAddress ?? "an account with no recorded email"}` };
    },
    providers,
    provider: providerProbe,
    pluginCopyVersion: () => {
      const ok = sh(`test -f ${inHome(`${copyDir}/${COPY_MARKER}`)} && echo yes`).stdout.trim() === "yes";
      return { ok, detail: ok ? `plugin copy ${version} present` : `no plugin copy ${version} in the distro — run swarm service install` };
    },
    agyPluginInDistro: () => {
      if (!providers.includes("antigravity")) return { ok: true, detail: "antigravity is not enabled" };
      const installed = sh(`cat ${inHome(`${AGY_PLUGIN_DIR}/${COPY_MARKER}`)} 2>/dev/null`).stdout.trim();
      if (installed === version) return { ok: true, detail: `the distro's agy runs swarm ${version} hooks` };
      return {
        ok: false,
        detail: installed
          ? `the distro's agy has swarm ${installed}, not ${version} — run swarm service install`
          : "no swarm plugin in the distro's agy, so its leaves run without leaf-guard — run swarm service install",
      };
    },
    cloneRootExt4: () => fsCheck("cloneRoot", settings.cloneRoot),
    treeRootExt4: () => fsCheck("treeRoot", settings.treeRoot),
    mountRoot: () => {
      const ok = sh("test -d /mnt/c && echo yes").stdout.trim() === "yes";
      return { ok, detail: ok ? "/mnt/c is mounted" : "/mnt/c is missing — Windows drives are not mounted in the distro" };
    },
    // Sandbox report: informational only, so ok is always true.
    automountOff: () => {
      const off = automountDisabled(sh("cat /etc/wsl.conf 2>/dev/null").stdout);
      return {
        ok: true,
        detail: off
          ? "automount is off in /etc/wsl.conf — Windows drives are not mounted in the distro, so the sandbox holds"
          : "automount is on (the default unless /etc/wsl.conf sets [automount] enabled=false) — Windows drives are visible to the distro; informational, not a refusal",
      };
    },
    overridesResolve: () => {
      const words = ["claudePath", "notifyCmd"]
        .map((key) => settings.overrides[key])
        .filter((value) => typeof value === "string" && value)
        .map((value) => value.split(/\s+/)[0]);
      if (!words.length) return { ok: true, detail: "no command overrides set" };
      const missing = sh(words.map((w) => `command -v ${shq(w)} >/dev/null 2>&1 || echo ${shq(w)}`).join("; ")).stdout
        .split("\n")
        .filter(Boolean);
      const ok = missing.length === 0;
      return { ok, detail: ok ? `${words.join(", ")} resolve in the distro` : `not on the distro PATH: ${missing.join(", ")} — fix wsl.overrides in ~/.swarm/config.json` };
    },
  };
}
