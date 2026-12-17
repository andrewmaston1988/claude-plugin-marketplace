// The checks `swarm service doctor` runs against the WSL service. Each check is an injected probe
// resolving to { ok, detail }; defaultProbes(cfg) builds the real ones over wsl.exe and HTTP.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fetchStateDir, swarmHome, wslSettings } from "../config.mjs";
import { enabledProviderIds } from "../providers.mjs";
import { defaultProviderRegistry } from "../default-providers.mjs";
import { lastLine, readToken, runInDistro, shq, tokenPath as tokenPathOf } from "./distro.mjs";
import { AGY_VERSION_FILE, UNIT } from "./lifecycle.mjs";
import { NODE22_SH, SERVICE_UNIT_REL, trimSep, winToWsl } from "./paths.mjs";
import { AGY_PLUGIN_DIR, MARKER, PENDING_MARKER, PLUGIN_COPY_ROOT, PLUGIN_DIR, SPAWN_ERROR, completeCopyTest, pluginIdentity } from "./plugin-copy.mjs";
import { FETCH_LIMITS_ERROR } from "./plugin-copy-lock.mjs";
import { PROTOCOL } from "./service.mjs";

const NODE22 = `$(${NODE22_SH})`;
const PROBE_TIMEOUT_MS = 60_000;
const MANIFEST_ERROR = "manifest-error.json";

// Both path operands enter the distro namespace before they are compared, so a Windows-host
// `C:\…` record and a `/mnt/c/…` record for one directory are equal.
const distroPath = (p) => winToWsl(String(p));
const pathKey = (p) => trimSep(distroPath(p));
const samePath = (a, b) => pathKey(a) === pathKey(b);

// The fetcher records the pair it used on one line. Both producers write compact JSON
// (`{"attemptedAt":…,"stateRoot":"…","fetchDir":"…"}`), so parse the object first; the
// legacy `state-root=… fetch-dir=…` text form is still accepted for older logs.
export function fetchLogPair(text) {
  const fromJson = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const record = JSON.parse(trimmed);
      if (record && typeof record.stateRoot === "string" && typeof record.fetchDir === "string") {
        return { stateRoot: record.stateRoot, fetchDir: record.fetchDir };
      }
    } catch { /* a non-JSON line falls through to the text parser */ }
    return null;
  };
  const field = (name) => new RegExp(`(?:^|\\s)${name}\\s*[=:]?\\s*(?:"([^"]*)"|'([^']*)'|(\\S+))`, "i");
  const rootRe = field("state[ _-]?root");
  const dirRe = field("fetch[ _-]?dir");
  const value = (m) => m[1] ?? m[2] ?? m[3];
  let pair = null;
  for (const line of String(text).split(/\r?\n/)) {
    const json = fromJson(line);
    if (json) { pair = json; continue; }
    const root = rootRe.exec(line);
    const dir = dirRe.exec(line);
    if (root && dir) pair = { stateRoot: value(root), fetchDir: value(dir) };
  }
  return pair;
}

const inHome = (p) => (p.startsWith("~/") ? `$HOME/${shq(p.slice(2))}` : shq(p));
const UNIT_FILE = `~/${SERVICE_UNIT_REL}`;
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
    ["fetch-state", probes.fetchState],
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

export function defaultProbes(cfg, { wsl = (distro, script) => runInDistro(distro, script, { timeout: PROBE_TIMEOUT_MS }), fetchImpl = globalThis.fetch, pluginRoot = PLUGIN_DIR } = {}) {
  const settings = wslSettings(cfg);
  if (!settings) {
    throw new Error('swarm: service doctor needs a wsl block — add "wsl": {"distro": "<name>"} to ~/.swarm/config.json');
  }
  const sh = (script) => wsl(settings.distro, script);
  const version = pluginIdentity(pluginRoot);
  const providers = enabledProviderIds(cfg, defaultProviderRegistry()).filter((id) => id !== "claude");
  const tokenPath = tokenPathOf(swarmHome());
  const copyDir = `${PLUGIN_COPY_ROOT}/${version}`;
  const installState = fetchStateDir(pluginRoot);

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
    const token = readToken(swarmHome(), { missingOk: true });
    if (token === null) return { ok: false, detail: "no token to call the service with — run swarm service install" };
    const port = settings.port;
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${port}/${PROTOCOL}/health`, {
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

  // Read once: every provider probe needs it, and each read is a wsl.exe round trip.
  let unitPath;
  const servicePath = () => {
    if (unitPath !== undefined) return unitPath;
    const r = sh(`cat ${inHome(UNIT_FILE)}`);
    unitPath = r.status === 0 ? unitPathOf(r.stdout) : null;
    return unitPath;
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
      // Complete is tested first, so a copy carrying both markers is complete; but the marker
      // alone never vouches for a launcher. The readiness test is the one the copy code uses.
      const p = inHome(copyDir);
      const state = sh(`p=${p}; if ${completeCopyTest('"$p"')}; then echo complete; elif [ -f "$p/${MARKER}" ]; then echo incomplete; elif [ -f "$p/${PENDING_MARKER}" ]; then echo pending; else echo absent; fi`).stdout.trim();
      const detail = {
        complete: `plugin copy ${version} present`,
        incomplete: `plugin copy ${version} is marked complete but has no executable bin/swarm — run swarm service install`,
        pending: `plugin copy ${version} is pending — its fetch has not published bin/swarm yet; run swarm service install to retry`,
        absent: `no plugin copy ${version} in the distro — run swarm service install`,
      }[state] ?? `cannot read plugin copy ${version} in the distro — run swarm service install`;
      return { ok: state === "complete", detail };
    },
    agyPluginInDistro: () => {
      if (!providers.includes("antigravity")) return { ok: true, detail: "antigravity is not enabled" };
      const vendored = inHome(AGY_PLUGIN_DIR);
      const src = inHome(copyDir);
      const out = sh([
        `s=${src}`,
        `${completeCopyTest('"$s"')} && echo src-complete || echo src-pending`,
        `[ -x ${vendored}/bin/swarm ] && echo vendored-launcher || echo no-launcher`,
        `printf '%s' "$(cat ${vendored}/${AGY_VERSION_FILE} 2>/dev/null)"`,
      ].join("; ")).stdout;
      const lines = out.trim().split(/\r?\n/).map((line) => line.trim());
      let record = null;
      try {
        record = JSON.parse(lines.find((line) => line.startsWith("{")) ?? "");
      } catch {
        record = null;
      }
      if (!record) return { ok: false, detail: "no swarm plugin in the distro's agy, so its leaves run without leaf-guard — run swarm service install" };
      if (record.identity !== version) {
        return { ok: false, detail: `the distro's agy has swarm ${record.identity}, not ${version} — run swarm service install` };
      }
      if (record.complete !== true) {
        return {
          ok: false,
          detail: lines.includes("src-complete")
            ? "the distro's agy was registered from a complete copy but is not marked complete — automatic completion did not run; run swarm service install"
            : "the distro's agy was registered from a pending copy — hooks run on the distro's Node until the fetch completes",
        };
      }
      if (!lines.includes("vendored-launcher")) {
        return { ok: false, detail: `the distro's agy names swarm ${version} but its vendored ${AGY_PLUGIN_DIR} has no executable bin/swarm — run swarm service install` };
      }
      return { ok: true, detail: `the distro's agy runs swarm ${version} hooks` };
    },
    fetchState: () => {
      const names = process.platform === "win32" ? ["swarm.exe", "swarm"] : ["swarm"];
      const primaryPaths = names.map((name) => distroPath(join(pluginRoot, "bin", name)));
      const derivedRoot = distroPath(installState.stateRoot);
      const derivedFetch = distroPath(installState.fetchDir);
      // One distro call answers the log, the recorded pointer, both launcher checks, the
      // bounded spawn record and the manifest error; only a pair that points elsewhere costs
      // a second call at that pair.
      const read = (dir, root) => {
        const fallbackPaths = names.map((name) => `${trimSep(root)}/bin/${installState.key}/${name}`);
        const script = [
          `printf '\\n@@log@@\\n'; cat ${shq(`${trimSep(dir)}/fetch.log`)} 2>/dev/null || true`,
          `printf '\\n@@pointer@@\\n'; cat ${shq(`${trimSep(derivedRoot)}/state-root`)} 2>/dev/null || true`,
          `printf '\\n@@error@@\\n'; cat ${shq(`${trimSep(dir)}/${MANIFEST_ERROR}`)} 2>/dev/null || true`,
          `printf '\\n@@spawn@@\\n'; cat ${shq(`${trimSep(dir)}/${SPAWN_ERROR}`)} 2>/dev/null || true`,
          `printf '\\n@@launchers@@\\n'`,
          ...[...primaryPaths, ...fallbackPaths].map((path) => `test -x ${shq(path)} && printf '@@launcher@@%s\\n' ${shq(path)} || true`),
        ].join("\n");
        const found = { log: [], pointer: [], error: [], spawn: [], launchers: new Set() };
        let section = null;
        for (const line of sh(script).stdout.split(/\r?\n/)) {
          if (line === "@@log@@") section = "log";
          else if (line === "@@pointer@@") section = "pointer";
          else if (line === "@@error@@") section = "error";
          else if (line === "@@spawn@@") section = "spawn";
          else if (line === "@@launchers@@") section = null;
          else if (line.startsWith("@@launcher@@")) found.launchers.add(line.slice("@@launcher@@".length));
          else if (section) found[section].push(line);
        }
        return {
          logText: found.log.join("\n"),
          pointer: lastLine(found.pointer.join("\n")) ?? "",
          errorText: found.error.join("\n").trim(),
          spawnText: found.spawn.join("\n").trim(),
          primary: primaryPaths.find((path) => found.launchers.has(path)),
          fallback: fallbackPaths.find((path) => found.launchers.has(path)),
          root,
          dir,
        };
      };
      let state = read(derivedFetch, derivedRoot);
      let pair = fetchLogPair(state.logText);
      if (!pair && state.pointer && !samePath(state.pointer, derivedRoot)) {
        state = read(`${trimSep(distroPath(state.pointer))}/fetch/${installState.key}`, distroPath(state.pointer));
        pair = fetchLogPair(state.logText);
      }
      if (pair) {
        const pairRoot = distroPath(pair.stateRoot);
        const pairDir = distroPath(pair.fetchDir);
        if (!samePath(pairRoot, state.root) || !samePath(pairDir, state.dir)) state = read(pairDir, pairRoot);
      }
      const { root, dir, primary, fallback, errorText, spawnText, logText } = state;
      let manifestError = null;
      try {
        manifestError = errorText ? JSON.parse(errorText) : null;
      } catch {
        manifestError = { reason: `unreadable ${MANIFEST_ERROR}` };
      }
      let spawnError = null;
      try {
        spawnError = spawnText ? JSON.parse(spawnText) : null;
      } catch {
        spawnError = { error: `unreadable ${SPAWN_ERROR}` };
      }
      const logPath = `${trimSep(dir)}/fetch.log`;
      const parts = [];
      if (primary) parts.push(`binary ${primary}`);
      else if (fallback) parts.push(`the plugin tree has no launcher; using the state-root install ${fallback}`);
      else parts.push(`no launcher at ${distroPath(join(pluginRoot, "bin", names[0]))} or ${trimSep(root)}/bin/${installState.key}/${names[0]}`);
      parts.push(`state root ${root}`, `fetch dir ${dir}`);
      if (root !== derivedRoot || dir !== derivedFetch) parts.push(`the fetcher recorded that pair, not the derived ${derivedRoot} and ${derivedFetch}`);
      if (manifestError) {
        parts.push(`manifest error ${manifestError.manifestPath ?? `${trimSep(root)}/bin/release.json`} (${trimSep(dir)}/${MANIFEST_ERROR}): ${manifestError.reason}`);
      }
      if (spawnError) parts.push(`spawn error (${trimSep(dir)}/${SPAWN_ERROR}): ${spawnError.error ?? "unreadable"}`);
      if (FETCH_LIMITS_ERROR) parts.push(`fetch timing unusable (${FETCH_LIMITS_ERROR}) — pending copies are preserved until it is fixed`);
      parts.push(logText.trim() ? `log ${logPath}` : `no fetch log at ${logPath}`);
      return { ok: Boolean(primary || fallback), detail: parts.join("; ") };
    },
    cloneRootExt4: () => fsCheck("cloneRoot", settings.cloneRoot),
    treeRootExt4: () => fsCheck("treeRoot", settings.treeRoot),
    mountRoot: () => {
      const ok = sh("test -d /mnt/c && echo yes").stdout.trim() === "yes";
      return { ok, detail: ok ? "/mnt/c is mounted" : "/mnt/c is missing — Windows drives are not mounted in the distro" };
    },
    // Informational only, so ok is always true; mount-root is the check that fails when drives are gone.
    automountOff: () => {
      const off = automountDisabled(sh("cat /etc/wsl.conf 2>/dev/null").stdout);
      return {
        ok: true,
        detail: off
          ? "automount is off in /etc/wsl.conf — the service reads its config, token and plugin source through /mnt/c, so re-enable it"
          : "automount is on (the default unless /etc/wsl.conf sets [automount] enabled=false) — the service needs it for its config, token and plugin source",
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
