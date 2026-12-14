import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match } from "node:assert/strict";
import { wslToWin, winToWsl } from "../src/wsl/paths.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { askFixture, call } from "./helpers/wsl-exec-fixture.mjs";

test("a forwarded wait given a drive-backed mount spelling resolves the same run and keeps the requester spelling", async (t) => {
  const { f } = await askFixture("");
  const spelled = winToWsl(f.requesterDir);
  const driveBacked = wslToWin(spelled);
  if (driveBacked === null) {
    t.skip("this host's fixture temp dir is not drive-backed, so winToWsl leaves it unchanged");
    return;
  }
  match(spelled, /^\/mnt\/[a-z]\//);
  equal(driveBacked.replace(/\\/g, "/"), f.requesterDir.replace(/\\/g, "/"));

  const stored = "C:\\Users\\a\\runs\\results";
  writeWslRecord(f.resultsDir, { ...readWslRecord(f.resultsDir), requester: stored });
  let engineArgs;
  const { code, lines } = await call(f, {
    cmd: "wait", argv: [spelled], stub: "", pushed: false,
    seams: { spawnEngine: async ({ args }) => { engineArgs = args.slice(1); return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(engineArgs[0], "wait");
  equal(engineArgs[1], f.resultsDir);
  equal(readWslRecord(f.resultsDir).requester, stored);
});
