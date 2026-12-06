// Fetches completed run branches into the requester's repo.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "../config.mjs";
import { winToWsl, wslToWin } from "./paths.mjs";
import { gitRemoteUrl, runRemoteGit } from "./remote.mjs";
import { runGit } from "./repos.mjs";

const WSL_RECORD = "wsl.json";
const FETCH_REFLOG = "swarm: fetch from WSL";

export function readWslRecord(resultsDir) {
  const file = join(resolve(resultsDir), WSL_RECORD);
  let rec;
  try {
    rec = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`${file} is unreadable (${err.message}) — fix or delete it`);
  }
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) throw new Error(`${file} is not a WSL record — fix or delete it`);
  return rec;
}

export function writeWslRecord(resultsDir, rec) {
  writeAtomic(join(resolve(resultsDir), WSL_RECORD), rec);
}

function refSha(cwd, ref) {
  const result = runGit(["rev-parse", "--verify", "-q", ref], { cwd });
  return result.status === 0 ? result.stdout.trim() : null;
}

// `checkedOut` is the `git worktree list` lines, or the reason that listing failed.
function installBranch(cwd, branch, sha, checkedOut) {
  const ref = "refs/heads/" + branch;
  const tip = refSha(cwd, ref);
  if (tip === sha) return null;
  if (typeof checkedOut === "string") return checkedOut;
  if (checkedOut.includes("branch " + ref)) return "branch is checked out in a requester worktree";

  if (tip !== null) {
    // Keep delivery ownership in the branch's reflog so core prune can release its commits.
    const last = runGit(["reflog", "show", "-1", "--format=%H %gs", ref], { cwd });
    const delivered = last.status === 0 && last.stdout.trim() === tip + " " + FETCH_REFLOG;
    if (!delivered && runGit(["merge-base", "--is-ancestor", tip, sha], { cwd }).status !== 0) {
      return "requester branch has independent commits";
    }
  }
  const result = runGit(["update-ref", "--create-reflog", "-m", FETCH_REFLOG, ref, sha, tip ?? "0".repeat(sha.length)], { cwd });
  return result.status === 0 ? null : result.error?.message ?? result.stderr.trim();
}

export async function fetchRunBranches({ logical, name, prefix }, { base, token, remoteGit = runRemoteGit }) {
  const cwd = process.platform === "win32" ? wslToWin(logical) ?? logical : winToWsl(logical);
  const refspec = "refs/heads/" + prefix + "*";
  if (runGit(["check-ref-format", "--refspec-pattern", refspec], { cwd }).status !== 0 || !prefix.endsWith("/")) {
    throw new Error("invalid run branch prefix");
  }

  const staging = "refs/swarm/transfer/" + randomUUID() + "/";
  const fetched = [];
  const failed = [];
  try {
    const url = gitRemoteUrl(base, name);
    await remoteGit(["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", url, refspec + ":" + staging + "*"], { cwd, token, url });
    const refs = runGit(["for-each-ref", "--format=%(refname) %(objectname)", staging], { cwd });
    if (refs.status !== 0) throw new Error(refs.error?.message ?? refs.stderr.trim());
    const trees = runGit(["worktree", "list", "--porcelain"], { cwd });
    const checkedOut = trees.status === 0 ? trees.stdout.split(/\r?\n/) : trees.error?.message ?? trees.stderr.trim();
    for (const line of refs.stdout.trim().split(/\r?\n/).filter(Boolean)) {
      const [ref, sha] = line.split(" ");
      const branch = prefix + ref.slice(staging.length);
      const reason = installBranch(cwd, branch, sha, checkedOut);
      if (reason === null) fetched.push({ branch, sha });
      else failed.push({ branch, reason });
    }
  } finally {
    const refs = runGit(["for-each-ref", "--format=delete %(refname)", staging], { cwd });
    if (refs.status === 0 && refs.stdout) runGit(["update-ref", "--stdin"], { cwd, input: refs.stdout + "\n" });
  }
  return { fetched, failed };
}
