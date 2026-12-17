import "./helpers/isolate-home.mjs";
// On Windows a live child process pins its working directory, so the listing shell must not
// stand in the caller's: the run dir it holds stays undeletable until the process exits.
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
