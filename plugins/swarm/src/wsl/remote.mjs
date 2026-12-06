import { spawn } from "node:child_process";
import { basename, dirname } from "node:path";
import { logicalOf } from "./capture.mjs";
import { runGit } from "./repos.mjs";

export const gitRemoteUrl = (base, name) => base + "/git/" + encodeURIComponent(name);

export function cloneOrigin(toplevel) {
  const result = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: toplevel });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr.trim());
  const common = result.stdout.trim();
  const root = basename(common) === ".git" ? dirname(common) : toplevel;
  return { name: basename(root), logical: logicalOf(root) };
}

export function runRemoteGit(args, { cwd, token, url }) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    SWARM_GIT_AUTHORIZATION: "Authorization: Bearer " + token,
  };
  return new Promise((resolve, reject) => {
    const child = spawn("git", [
      "-c", "credential.helper=",
      "-c", "http.followRedirects=false",
      "-c", "http." + url + ".proxy=",
      "--config-env=http." + url + ".extraHeader=SWARM_GIT_AUTHORIZATION",
      ...args,
    ], { cwd, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.once("error", reject);
    child.once("close", (status) => {
      if (status === 0) resolve();
      else reject(new Error(stderr.trim() || "git exited with status " + status));
    });
  });
}
