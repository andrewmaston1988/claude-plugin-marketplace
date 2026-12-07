// Under the WSL service the engine runs on Linux, a shard index still lists its pages as
// Windows paths, and the leaf reads them at their /mnt mount path. Shapes taken from run
// review-web-api-1b3508d-5f05d27-1 walk-0.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { computeCoverage } from "../src/coverage.mjs";

const WIN = "C:\\Users\\u\\.code-review\\bundles\\b\\round-2";
const MNT = "/mnt/c/Users/u/.code-review/bundles/b/round-2";
const PAGES = ["001-CLAUDE.md.diff", "003-docs.md.diff"];
const INDEX = JSON.stringify({
  entries: PAGES.map((p) => ({ path: `${WIN}\\shards\\${p}`, lines: [[1, 50]] })),
  lanes: [[0, 1]],
});
const readFile = (p) => {
  if (p === `${MNT}/shards/index.json` || p === `${WIN}\\shards\\index.json`) return INDEX;
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};
const mntReads = PAGES.map((p) => ({ file: `${MNT}/shards/${p}`, offset: 1, limit: 2000 }));

test("linux: Windows index entries match the leaf's /mnt reads", () => {
  const cov = computeCoverage([{ index: `${MNT}/shards/index.json`, lane: 0 }], mntReads, { readFile, platform: "linux" });
  equal(cov.status, "complete", JSON.stringify(cov.missed));
  equal(cov.read, 2);
});

test("linux: a direct Windows mustRead path matches its /mnt read", () => {
  const cov = computeCoverage([{ path: `${WIN}\\shards\\${PAGES[0]}`, lines: [[1, 50]] }], mntReads, { readFile, platform: "linux" });
  equal(cov.status, "complete", JSON.stringify(cov.missed));
});

test("win32: a Windows entry stays as written and matches a Windows read", () => {
  const reads = PAGES.map((p) => ({ file: `${WIN}\\shards\\${p}`, offset: 1, limit: 2000 }));
  const cov = computeCoverage([{ index: `${WIN}\\shards\\index.json`, lane: 0 }], reads, { readFile, platform: "win32" });
  equal(cov.status, "complete", JSON.stringify(cov.missed));
  deepEqual(cov.missed, []);
});
