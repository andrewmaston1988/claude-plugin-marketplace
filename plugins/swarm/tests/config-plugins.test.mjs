import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { throws } from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-cfg-"));
}

// swarm's own plugin carries the leaf guard hooks, so no config path may turn it off or on.
for (const [label, config, field] of [
  ["plugins.off", { plugins: { off: ["swarm@some-market"] } }, "plugins.off"],
  ["projects[].plugins.on", { projects: [{ name: "r", plugins: { on: ["swarm@some-market"] } }] }, "projects[0].plugins.on"],
]) {
  test(`a swarm@<marketplace> id in ${label} is refused at load, naming the field, why and an example`, () => {
    const dir = tmp();
    try {
      const p = join(dir, "config.json");
      writeFileSync(p, JSON.stringify(config));
      throws(() => loadConfig(p), (e) =>
        e.message.includes(field) && e.message.includes("swarm@some-market") && e.message.includes("SWARM_LEAF") &&
        /e\.g\. .*superpowers@claude-plugins-official/.test(e.message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
