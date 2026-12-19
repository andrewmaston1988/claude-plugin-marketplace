import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForMessages } from "../src/wait.mjs";

test("waitForMessages skips empty and failed polls, prints wakeup + re-arm, and returns 0", async () => {
  let calls = 0;
  const sleeps = [];
  let output = "";
  const _fetch = async (url, opts) => {
    calls++;
    assert.equal(url, "http://127.0.0.1:7899/take-messages");
    assert.deepEqual(JSON.parse(opts.body), { id: "peer1234" });
    if (calls === 1) throw new TypeError("fetch failed");
    if (calls === 2) return { ok: true, json: async () => ({ messages: [] }) };
    return {
      ok: true,
      json: async () => ({
        messages: [{ from_id: "other99", sent_at: "2026-12-19T10:20:00Z", text: "hello peer" }],
      }),
    };
  };

  const code = await waitForMessages({
    peerId: "peer1234",
    pollMs: 1500,
    port: 7899,
    binPath: "/path/to/claude-peers.mjs",
    _fetch,
    _sleep: async (ms) => { sleeps.push(ms); },
    _write: (s) => { output += s; },
  });

  assert.equal(code, 0);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1500, 1500]);
  assert.match(output, /=== CLAUDE-PEERS WAKEUP: 1 message\(s\) for peer1234 ===/);
  assert.match(output, /From other99 \(2026-12-19T10:20:00Z\):\nhello peer/);
  assert.match(output, /\[RE-ARM INSTRUCTION\].*node "\/path\/to\/claude-peers\.mjs" wait peer1234 1500/);
});

test("waitForMessages clamps tiny pollMs to minimum 250ms", async () => {
  let calls = 0;
  const sleeps = [];
  const code = await waitForMessages({
    peerId: "p1",
    pollMs: 10,
    port: 7899,
    binPath: "bin.mjs",
    _fetch: async () => {
      calls++;
      return { ok: true, json: async () => ({ messages: calls < 2 ? [] : [{ from_id: "a", text: "hi" }] }) };
    },
    _sleep: async (ms) => { sleeps.push(ms); },
    _write: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(sleeps, [250]);
});
