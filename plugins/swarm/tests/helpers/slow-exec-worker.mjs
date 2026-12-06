import { workerMain } from "../../src/wsl/exec.mjs";

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let first = true;

// The first path lookup is the first step of preparing a request; holding it up stands in for a slow clone.
await workerMain({
  toLocal: (p) => {
    if (first) sleep(3000);
    first = false;
    return p;
  },
});
