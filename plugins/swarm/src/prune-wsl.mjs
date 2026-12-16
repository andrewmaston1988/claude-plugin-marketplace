// Measuring a WSL run from Windows: its `wsl.json` names the distro that owns the repos,
// so the same measurement git commands run there through `wsl.exe`, and the distro's
// Linux repo and tree paths count as present rather than missing.
import { join } from "node:path";
import { WSL_RECORD } from "./wsl-record.mjs";
import { winToWsl } from "./wsl/paths.mjs";

// A git runner that sends each measurement command into `distro` as
// `wsl.exe -d <distro> -- git -C <repo> …`, through the injected local runner.
export function runGit(git, distro, { mountRoot = "/mnt" } = {}) {
  return (args, cwd, opts) => {
    if (cwd == null) return git(args, cwd, opts);
    return git(["wsl.exe", "-d", distro, "--", "git", "-C", winToWsl(cwd, mountRoot), ...args], cwd, opts);
  };
}

// The distro a run dir's record names, or the configured one when the record carries no
// host; null when there is no record or its host is not a WSL host. An unreadable record
// leaves the run on the local runner rather than guessing.
export function wslDistroOf(fs, resultsDir, cfg) {
  if (!resultsDir) return null;
  const file = join(resultsDir, WSL_RECORD);
  let present = false;
  try { present = fs.existsSync(file); } catch { present = false; }
  if (!present) return null;
  let record = null;
  try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { record = null; }
  const host = record?.host;
  if (typeof host === "string" && host.startsWith("wsl:")) return host.slice(4) || null;
  if (typeof host === "string") return null;
  return typeof cfg?.wsl?.distro === "string" && cfg.wsl.distro ? cfg.wsl.distro : null;
}

const remotePath = (p) => typeof p === "string"
  && (/^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p));

// For a WSL run, swap in the routed git runner and an fs whose existsSync treats the
// distro's paths as present. Anything else is returned unchanged.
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
