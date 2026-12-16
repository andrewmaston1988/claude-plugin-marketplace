import "./helpers/isolate-home.mjs";
// A process listing is a system-wide query, so the shell that takes it must not stand in
// the caller's directory. On Windows the listing outlives whoever asked for it — the engine
// exits on a stop while a lineage sample is still in flight — and a live process whose
// working directory is a directory keeps that directory undeletable until it exits. That
// held run directories open after the run, so a prune or a fixture teardown could not free
// them.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { tmpdir } from "node:os";
import { listProcessesAsync } from "../src/process-listing.mjs";

test("an async process listing runs outside the caller's working directory", async () => {
  const calls = [];
  const listing = await listProcessesAsync((cmd, args, opts, cb) => {
    calls.push({ cmd, opts });
    cb(null, "");
  });
  equal(calls.length, 1, "the first shell is asked, and answers");
  equal(calls[0].opts.cwd, tmpdir(), "the listing shell gets a directory of its own, not the caller's");
  ok(listing.procs, "an empty listing is a listing, not an error");
});
