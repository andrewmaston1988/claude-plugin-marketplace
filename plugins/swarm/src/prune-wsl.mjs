import { join } from "node:path";
import { readWslRecord, WSL_RECORD } from "./wsl-record.mjs";
import { winToWsl } from "./wsl/paths.mjs";

export function runGit(git, distro, { mountRoot = "/mnt" } = {}) {
  return (args, cwd, opts) => {
    if (cwd == null) return git(args, cwd, opts);
    return git(["wsl.exe", "-d", distro, "--", "git", "-C", winToWsl(cwd, mountRoot), ...args], cwd, opts);
  };
}

// Older records may need the configured distro as a fallback.
export function wslDistroOf(fs, resultsDir, cfg) {
  if (!resultsDir) return null;
  const file = join(resultsDir, WSL_RECORD);
  let present = false;
  try { present = fs.existsSync(file); } catch { present = false; }
  if (!present) return null;
  let record = null;
  try { record = readWslRecord(resultsDir, () => fs.readFileSync(file, "utf8")); } catch { record = null; }
  const host = record?.host;
  if (typeof host === "string" && host.startsWith("wsl:")) return host.slice(4) || null;
  if (typeof host === "string") return null;
  return typeof cfg?.wsl?.distro === "string" && cfg.wsl.distro ? cfg.wsl.distro : null;
}

const remotePath = (p) => typeof p === "string"
  && (/^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p));

// The requester cannot stat distro paths, so let Git check them in the distro.
export function wslDeps(resultsDir, git, fs, cfg) {
  const distro = wslDistroOf(fs, resultsDir, cfg);
  if (!distro) return { git, fs };
  const routedFs = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === "existsSync") {
        return (p) => {
          let found = false;
          try { found = target.existsSync(p); } catch { found = false; }
          return found || remotePath(p);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { git: runGit(git, distro), fs: routedFs };
}
