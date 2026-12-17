import os from "node:os";
import { posix } from "node:path";

// The service's identity and the three files that name a copy: the installer writes them and
// the pruner reads them, so both spell them from here.
export const SERVICE_UNIT = "swarm-service";
export const SERVICE_UNIT_REL = `.config/systemd/user/${SERVICE_UNIT}.service`;
export const SERVICE_ENTRY_REL = "scripts/swarm.mjs";
export const SERVICE_SHIM_ENTRY_REL = "bin/swarm.mjs";

// The entry points a running copy names. The unit/shim readers and both process readers match
// a copy on this one suffix set, so a rename through the constants keeps pruning correct.
export const SERVICE_ENTRY_RELS = [SERVICE_ENTRY_REL, SERVICE_SHIM_ENTRY_REL];
export const isServiceEntry = (path) => SERVICE_ENTRY_RELS.some((rel) => path.endsWith(`/${rel}`));

// The service's own entry point in the distro, home-relative. It is not `swarm`, so a swarm
// plugin installed in the distro's own Claude keeps `~/.local/bin/swarm` for itself.
export const SERVICE_SHIM = ".local/bin/swarm-service";

// The service's state dir in the distro, home-relative: its snapshots, runs and configs.
export const SERVICE_DIR = ".swarm-service";

// Prints the distro's Node 22+ binary: nvm's Node 22 when nvm has one, else `node` on the login
// PATH when it is v22 or later. Exits non-zero with no output when neither exists.
export const NODE22_SH = `{ [ -s ~/.nvm/nvm.sh ] && . ~/.nvm/nvm.sh >/dev/null 2>&1 && nvm which 22 2>/dev/null; } || { n=$(command -v node) && "$n" -e 'process.exit(process.versions.node.split(".")[0] < 22 ? 1 : 0)' && echo "$n"; }`;

/** A `~/`-relative path under this user's home, spelled for the distro; any other path as given. */
export const expandHome = (path) => (path.startsWith("~/") ? posix.join(os.homedir(), path.slice(2)) : path);

export const isWindowsPath = (p) => /^[A-Za-z]:[\\/]/.test(p);

// A path without its trailing separators, keeping a bare root (`/`, `X:/`) intact.
export const trimSep = (p) => {
  if (p.length <= 1) return p;
  const trimmed = p.replace(/\/+$/, "");
  if (trimmed === "") return "/";
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed;
};

export function winToWsl(p, mountRoot = "/mnt") {
  if (!isWindowsPath(p)) return p;
  return `${mountRoot}/${p[0].toLowerCase()}/${p.slice(3).replace(/\\/g, "/")}`;
}

const escapeRegex = (text) => text.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");

export function rewritePathText(text, rewrite = winToWsl, roots = []) {
  // Bare paths with spaces need a known prefix. Quoted paths can contain spaces anywhere.
  const prefixes = [...new Set(roots.map((root) => root.replace(/\\/g, "/")))].sort((a, b) => b.length - a.length)
    .map((root) => root.split("/").map(escapeRegex).join("[/\\\\]"));
  const known = prefixes.length ? "(?:" + prefixes.join("|") + ")" + /(?=[/\\]|$|[\s"'\x60),:;])[/\\]?[^\s"'\x60),:;<>]*|/.source : "";
  const quotedPath = /(?<![\w/\\])(["'\x60])((?:[a-z]:[/\\]|[/\\]{2}|\/)(?!\/).*?)\1/.source;
  const barePath = /(?:[a-z]:[/\\]|[/\\]{2}|\/)(?!\/)[^\s"'\x60),:;<>]+/.source;
  const paths = new RegExp(quotedPath + /|(?<![\w/\\:])/.source + "(" + known + barePath + ")", "gi");
  return text.replace(paths, (whole, quote, quoted, bare, offset) => {
    if (bare?.startsWith("/") && text[offset - 1] === ".") return whole;
    const translated = rewrite(bare ?? quoted);
    return quote ? quote + translated + quote : translated;
  });
}

export function wslToWin(p, mountRoot = "/mnt") {
  const prefix = `${mountRoot}/`;
  if (!p.startsWith(prefix)) return null;
  const rest = p.slice(prefix.length);
  if (!/^[A-Za-z]\//.test(rest)) return null;
  return `${rest[0].toUpperCase()}:\\${rest.slice(2).replace(/\//g, "\\")}`;
}

export function hostId(env = process.env, hostname = os.hostname()) {
  return env.WSL_DISTRO_NAME ? `wsl:${env.WSL_DISTRO_NAME}` : `${process.platform}:${hostname}`;
}
