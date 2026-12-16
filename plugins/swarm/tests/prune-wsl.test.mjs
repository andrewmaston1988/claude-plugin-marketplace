import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { join } from "node:path";
import { plan } from "../src/prune.mjs";

const planOpts = (cfg = { worktreeBranchPrefix: "swarm/" }) => ({
  cfg, extraBases: [], measureBytes: true, stopAtBlocker: false, deadline: Infinity, taken: null,
});

// Keep the repository absent locally so measurement depends on WSL routing.
function recordingFs({ dir, tree }) {
  const files = new Map([[join(dir, "wsl.json"), JSON.stringify({ host: "wsl:ubuntu", pathMap: [] })]]);
  return {
    existsSync: (p) => p === tree || files.has(p),
    readFileSync: (p) => {
      if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return files.get(p);
    },
    readdirSync: (p) => (p === tree ? [{ name: "a.txt", isDirectory: () => false }] : []),
    statSync: () => ({ size: 10 }),
  };
}

function distroGit(calls, { exists = () => true, bytes = 0 } = {}) {
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  return (args, cwd, opts = {}) => {
    calls.push({ args, cwd, opts });
    if (args[0] !== "wsl.exe" || args[1] !== "-d" || args[3] !== "--") {
      return { status: 1, stdout: "", stderr: "not routed into the distro" };
    }
    if (args[4] === "test") return { status: exists(args.at(-1)) ? 0 : 1, stdout: "", stderr: "" };
    if (args[4] === "du") return ok(`${bytes}\t${args.at(-1)}`);
    const gitAt = args.indexOf("git");
    if (gitAt === -1 || args[gitAt + 1] !== "-C") {
      return { status: 1, stdout: "", stderr: "not routed into the distro" };
    }
    const cmd = args.slice(gitAt + 3);
    if (cmd[0] === "rev-parse" && cmd[1] === "--show-toplevel") return ok(args[gitAt + 2]);
    if (cmd[0] === "for-each-ref") return ok(cmd.includes("--contains") ? "refs/heads/main" : "");
    if (cmd[0] === "status") return ok(" M a.txt\n M b.txt");
    return { status: 1, stdout: "", stderr: `unexpected git ${cmd.join(" ")}` };
  };
}

test("a WSL row is measured through wsl.exe in the run's distro, not reported Infinity", () => {
  const dir = "/runs/wsl-run";
  const repo = "/home/ubuntu/repo";
  const tree = "/home/ubuntu/.swarm/worktrees/repo/leaf";
  const calls = [];
  const run = {
    live: false,
    repos: [repo],
    resultsDir: dir,
    worktreesKept: [{ name: "leaf", branch: "swarm/run/leaf", path: tree, repo }],
  };
  const { rows } = plan(run, distroGit(calls), recordingFs({ dir, tree }), planOpts());

  equal(rows.length, 1);
  equal(rows[0].unlanded, 0, "the branch is measured inside the distro, not reported unmeasurable");
  equal(rows[0].dirty, 2, "the distro's git status supplies the dirty count");
  ok(calls.length > 0, "measurement must go through the injected runner");
  for (const { args } of calls) {
    deepEqual(
      args.slice(0, 4),
      ["wsl.exe", "-d", "ubuntu", "--"],
      `every probe must target the distro: ${args.join(" ")}`,
    );
  }
  for (const { args } of calls.filter(({ args }) => args[4] === "git")) {
    equal(args[5], "-C", `a distro git call names its directory: ${args.join(" ")}`);
    ok([repo, tree].includes(args[6]), `every measurement call must name the repo or tree: ${args.join(" ")}`);
  }
  ok(calls.some(({ args }) => args[4] === "git" && args[6] === repo && args.includes("for-each-ref")), "the landed check ran in the repo inside the distro");
  ok(calls.some(({ args }) => args[4] === "git" && args[6] === tree && args.includes("status")), "the dirty check ran in the tree inside the distro");
});

test("a distro worktree's bytes are measured in the distro, never read locally as zero", () => {
  const dir = "/runs/wsl-run";
  const repo = "/home/ubuntu/repo";
  const tree = "/home/ubuntu/.swarm/worktrees/repo/leaf";
  const bytes = 2 * 1024 ** 3;
  const calls = [];
  // The host cannot walk a distro path: a local readdir finds nothing, exactly as Windows
  // reading `/home/...` would. Reading that zero is the bug; the row must be sized in the distro.
  const fs = {
    existsSync: (p) => p === repo || p === tree || p === join(dir, "wsl.json"),
    readFileSync: (p) => {
      if (p === join(dir, "wsl.json")) return JSON.stringify({ host: "wsl:ubuntu", pathMap: [] });
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
    readdirSync: () => [],
    statSync: () => ({ size: 0 }),
  };
  const run = {
    live: false,
    repos: [repo],
    resultsDir: dir,
    worktreesKept: [{ name: "leaf", branch: "swarm/run/leaf", path: tree, repo }],
  };
  const { rows } = plan(run, distroGit(calls, { bytes }), fs, planOpts());

  equal(rows.length, 1);
  equal(rows[0].bytes, bytes, "the byte total comes from the distro's own measurement");
  ok(calls.some(({ args }) => args[4] === "du" && args.at(-1) === tree), "the size probe ran in the distro against the tree");
});

test("a local run keeps the injected local runner and never prefixes wsl.exe", () => {
  const dir = "/local/run";
  const repo = "/local/repo";
  const tree = "/local/tree";
  const calls = [];
  const git = (args, cwd, opts = {}) => {
    calls.push({ args, cwd, opts });
    if (args[0] === "wsl.exe") return { status: 1, stdout: "", stderr: "local run must not route to WSL" };
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return { status: 0, stdout: tree, stderr: "" };
    if (args[0] === "for-each-ref") return { status: 0, stdout: args.includes("--contains") ? "refs/heads/main" : "", stderr: "" };
    if (args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const fs = {
    existsSync: (p) => p === repo || p === tree || p === dir,
    readdirSync: () => [],
    statSync: () => ({ size: 0 }),
  };
  const run = {
    live: false,
    repos: [repo],
    resultsDir: dir,
    worktreesKept: [{ name: "leaf", branch: "swarm/run/leaf", path: tree, repo }],
  };
  const { rows } = plan(run, git, fs, planOpts());

  equal(rows.length, 1);
  equal(rows[0].unlanded, 0);
  equal(rows[0].dirty, 0);
  ok(calls.length > 0);
  ok(calls.every(({ args }) => args[0] !== "wsl.exe"), "a run without wsl.json stays local");
});
