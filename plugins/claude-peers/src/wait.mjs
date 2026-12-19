// Zero-token idle wakeup watcher for Antigravity + claude-peers.
// Polls the local broker's /take-messages endpoint for a given peer ID and
// resolves as soon as 1+ messages arrive, triggering reactive background-task wakeup.

const MIN_POLL_MS = 250;
const REQUEST_TIMEOUT_MS = 3000;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function formatWakeupOutput({ peerId, messages, binPath, pollMs }) {
  const lines = [`=== CLAUDE-PEERS WAKEUP: ${messages.length} message(s) for ${peerId} ===`];
  for (const m of messages) {
    const at = m.sent_at || m.timestamp || "now";
    lines.push(`\nFrom ${m.from_id} (${at}):\n${m.text}`);
  }
  const cmd = `node "${binPath}" wait ${peerId} ${pollMs}`;
  lines.push(
    `\n[RE-ARM INSTRUCTION]: Respond to the peer message(s) above via claude-peers send_message (if appropriate), then immediately re-arm this watcher in the background (WaitMsBeforeAsync=500): ${cmd}`
  );
  return `${lines.join("\n")}\n`;
}

export async function waitForMessages({
  peerId,
  pollMs = 2000,
  port,
  binPath,
  _fetch = fetch,
  _sleep = defaultSleep,
  _write = (s) => process.stdout.write(s),
}) {
  const id = String(peerId ?? "").trim();
  if (!id) throw new Error("wait requires <peer_id>");
  const interval = Math.max(MIN_POLL_MS, Number.isFinite(Number(pollMs)) ? Number(pollMs) : 2000);
  const url = `http://127.0.0.1:${port}/take-messages`;

  while (true) {
    try {
      const res = await _fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.messages) && data.messages.length > 0) {
          _write(formatWakeupOutput({ peerId: id, messages: data.messages, binPath, pollMs: interval }));
          return 0;
        }
      }
    } catch {
      // Broker transiently busy or restarting — keep waiting silently.
    }
    await _sleep(interval);
  }
}
