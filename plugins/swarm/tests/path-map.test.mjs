import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, throws } from "node:assert/strict";
import { headFor, loadPathMap, snapshotCwd, toLogical, toPhysical } from "../src/path-map.mjs";

const MAP = [{ logical: "C:/code/repo", physical: "/home/u/code/repo", head: "abc", snapshot: "/home/u/.swarm/worktrees/s/repo" }];

test("toPhysical maps a logical prefix case-insensitively", () => {
  equal(toPhysical(MAP, "c:\\Code\\repo\\src"), "/home/u/code/repo/src");
  equal(toPhysical(MAP, "C:/Users/a/m.json"), "/mnt/c/Users/a/m.json");
  equal(toPhysical(null, "C:/code/repo"), "C:/code/repo");
});
test("toPhysical matches only whole path segments", () => {
  equal(toPhysical(MAP, "C:/code/repo2/x"), "/mnt/c/code/repo2/x");
});
test("toPhysical maps a /mnt-spelled requester path through the logical prefix", () => {
  const map = [{ logical: "C:/code/x", physical: "/home/u/code/x" }];
  equal(toPhysical(map, "/mnt/c/code/x/a.md"), "/home/u/code/x/a.md");
  equal(toPhysical(map, "/mnt/c/code/x"), "/home/u/code/x");
  equal(toPhysical(map, "/mnt/d/other/f"), "/mnt/d/other/f");
  equal(toPhysical(map, "/home/u/elsewhere"), "/home/u/elsewhere");
});
test("toLogical maps physical and snapshot prefixes back", () => {
  equal(toLogical(MAP, "/home/u/code/repo/src"), "C:/code/repo/src");
  equal(toLogical(MAP, "/home/u/.swarm/worktrees/s/repo/a"), "C:/code/repo/a");
});
test("headFor returns the head of the entry whose physical toplevel matches", () => {
  equal(headFor(MAP, "/home/u/code/repo"), "abc");
  equal(headFor(MAP, "/home/u/code/other"), null);
});
test("snapshotCwd only maps entries with a snapshot", () => {
  equal(snapshotCwd(MAP, "/home/u/code/repo/src"), "/home/u/.swarm/worktrees/s/repo/src");
  equal(snapshotCwd([{ ...MAP[0], snapshot: null }], "/home/u/code/repo"), null);
});
test("loadPathMap: unset is null, malformed throws naming SWARM_PATH_MAP", () => {
  equal(loadPathMap({}), null);
  throws(() => loadPathMap({ SWARM_PATH_MAP: "{" }), /SWARM_PATH_MAP/);
});
test("loadPathMap parses entries and defaults head and snapshot to null", () => {
  const map = loadPathMap({ SWARM_PATH_MAP: JSON.stringify({ entries: [{ logical: "C:/a", physical: "/home/u/a" }] }) });
  equal(JSON.stringify(map), JSON.stringify([{ logical: "C:/a", physical: "/home/u/a", head: null, snapshot: null }]));
});
