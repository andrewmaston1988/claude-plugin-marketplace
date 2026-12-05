import { writeFileSync } from "node:fs";
import { workerMain } from "../../src/wsl/exec.mjs";

let first = true;

// A real SIGTERM raised while the request is being prepared, as the service sends one when a client leaves then;
// the signal reaches the worker's listener only once the event loop turns.
await workerMain({
  toLocal: (p) => {
    if (first) process.kill(process.pid, "SIGTERM");
    first = false;
    return p;
  },
  inPlace: () => false,
  spawnEngine: async () => {
    writeFileSync(process.env.SWARM_TEST_SPAWNED, "");
    return 0;
  },
});
