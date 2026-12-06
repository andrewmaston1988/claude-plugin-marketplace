import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { fetchRunBranches } from "../src/wsl/push-back.mjs";
import { fixture, git, pushFixture, refOf } from "./helpers/wsl-exec-fixture.mjs";

const PREFIX = "swarm/r1/";
const BRANCH = PREFIX + "leaf";

function setup() {
  const f = fixture();
  pushFixture(f);
  git(f.clonePath, ["checkout", "--detach", f.head]);
  const deliveries = [];
  const fetchBranches = () => fetchRunBranches({
    logical: f.logical, name: f.repos[0].remote.name, prefix: PREFIX,
  }, {
    base: "http://unused.invalid/v1",
    token: "local-only",
    remoteGit: async (args, { cwd, url }) => {
      deliveries.push(url);
      git(cwd, [...args.slice(0, -2), f.clonePath, args.at(-1)]);
    },
  });
  return { ...f, fetchBranches, deliveries };
}

function branchFrom(dir, head, branch, title) {
  git(dir, ["checkout", "--detach", head]);
  git(dir, ["commit", "-qm", title, "--allow-empty"]);
  const tip = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["branch", "-f", branch, tip]);
  return tip;
}

test("fetch promotes only the run's branches and clears temporary refs", async () => {
  const f = setup();
  const tip = branchFrom(f.clonePath, f.head, BRANCH, "leaf work");
  branchFrom(f.clonePath, f.head, "swarm/r2/other", "different run");
  deepEqual(await f.fetchBranches(), { fetched: [{ branch: BRANCH, sha: tip }], failed: [] });
  equal(refOf(f.logical, BRANCH), tip);
  equal(refOf(f.logical, "swarm/r2/other"), null);
  equal(git(f.logical, ["for-each-ref", "refs/swarm/transfer"]), "");
  equal(f.deliveries.length, 1);
});

test("fetch accepts a rewrite of a previously delivered branch", async () => {
  const f = setup();
  branchFrom(f.clonePath, f.head, BRANCH, "first");
  await f.fetchBranches();
  const next = branchFrom(f.clonePath, f.head, BRANCH, "rebased");
  deepEqual(await f.fetchBranches(), { fetched: [{ branch: BRANCH, sha: next }], failed: [] });
  equal(refOf(f.logical, BRANCH), next);
});

test("fetch preserves independent requester work after a delivery", async () => {
  const f = setup();
  const first = branchFrom(f.clonePath, f.head, BRANCH, "first");
  await f.fetchBranches();
  const local = branchFrom(f.logical, first, BRANCH, "requester edit");
  branchFrom(f.clonePath, first, BRANCH, "independent service edit");
  const { fetched, failed } = await f.fetchBranches();
  deepEqual(fetched, []);
  match(failed[0].reason, /independent commits/);
  equal(refOf(f.logical, BRANCH), local);
});

test("fetch leaves a checked-out requester branch in place", async () => {
  const f = setup();
  const first = branchFrom(f.clonePath, f.head, BRANCH, "first");
  await f.fetchBranches();
  git(f.logical, ["checkout", BRANCH]);
  branchFrom(f.clonePath, first, BRANCH, "next");
  const { fetched, failed } = await f.fetchBranches();
  deepEqual(fetched, []);
  match(failed[0].reason, /checked out/);
  equal(refOf(f.logical, BRANCH), first);
});
