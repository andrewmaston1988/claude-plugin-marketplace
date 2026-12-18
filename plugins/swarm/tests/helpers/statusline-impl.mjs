// Implementation-agnostic statusline harness: dispatches render(opts) to the
// JS module or the compiled Rust binary when SWARM_STATUSLINE_UNDER_TEST=rust.
import { spawnSync } from "node:child_process";
import { render as renderJs, liveRuns } from "../../statusline/swarm-statusline.mjs";
import { rustBinary } from "./rust-bin.mjs";

export { liveRuns };

export function render(opts = {}) {
  if (process.env.SWARM_STATUSLINE_UNDER_TEST !== "rust") {
    return renderJs(opts);
  }
  const bin = rustBinary();
  const args = ["statusline", "render"];
  if (opts.home != null) args.push("--state-dir", String(opts.home));
  const env = { ...process.env };
  if (opts.now != null) env.SWARM_STATUSLINE_NOW_MS = String(opts.now);
  else delete env.SWARM_STATUSLINE_NOW_MS;
  const input = opts.session != null ? JSON.stringify(opts.session) : "";
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    input,
    env,
    windowsHide: true,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`rust statusline render exited ${r.status}: ${r.stderr}`);
  }
  return (r.stdout || "").replace(/\r?\n$/, "");
}
