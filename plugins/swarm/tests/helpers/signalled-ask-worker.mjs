import { workerMain } from "../../src/wsl/exec.mjs";

// A real SIGTERM while an ask's engine runs, as the service sends one when the client leaves mid-ask.
await workerMain({
  toLocal: (p) => p,
  inPlace: () => false,
  spawnEngine: async () => {
    process.kill(process.pid, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 50));
    return 0;
  },
});
