// `swarm service` — the WSL swarm service: install it into the distro, drive its systemd
// unit, print its health, hold until it goes idle, or check the rig. The lifecycle and doctor
// modules load lazily, so the other subcommands never pay for them.
import { getConfig } from "../src/config.mjs";
import { out, err } from "../src/ui.mjs";
import { USAGE } from "./usage.mjs";

const VERBS = ["install", "start", "stop", "restart", "status", "run", "hold", "doctor"];

export async function cmdService(rest) {
  const verb = rest[0];
  if (!VERBS.includes(verb)) { err(USAGE); return 1; }
  if (verb === "doctor") return await doctor();
  const lifecycle = await import("../src/wsl/lifecycle.mjs");
  switch (verb) {
    case "install":
      await lifecycle.install();
      return 0;
    case "start": return await lifecycle.start();
    case "stop": return await lifecycle.stop();
    case "restart": return await lifecycle.restart();
    case "status": return await lifecycle.status();
    case "run":
      await lifecycle.run();
      return await new Promise(() => {}); // the dispatcher exits once this returns, so stay up while serving
    case "hold":
      await lifecycle.hold();
      return 0;
  }
}

async function doctor() {
  const { runDoctor, defaultProbes } = await import("../src/wsl/doctor.mjs");
  const results = await runDoctor(defaultProbes(getConfig()));
  for (const r of results) out(`${(r.ok ? "ok" : "FAIL").padEnd(4)}  ${r.name.padEnd(26)} ${r.detail}`);
  return results.every((r) => r.ok) ? 0 : 1;
}
