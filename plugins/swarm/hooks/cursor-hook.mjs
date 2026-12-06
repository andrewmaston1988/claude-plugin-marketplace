#!/usr/bin/env node
// Cursor `beforeShellExecution` adapter for the leaf guard. Cursor leaves never load
// the plugin's hooks.json, so swarm writes a per-tree `.cursor/hooks.json` pointing
// here (src/cursor.mjs). Reads Cursor's `{command, cwd, …}`, asks leaf-guard's
// `decide`, answers in Cursor's shape: deny = `{permission:"deny"}` + exit 2.
import { pathToFileURL } from "node:url";
import { decide, realRun } from "./leaf-guard.mjs";

export function toLeafGuardPayload(cursor) {
  return { tool_name: "Bash", tool_input: { command: String(cursor?.command ?? "") } };
}

export function toCursorResponse(decision) {
  const out = decision?.hookSpecificOutput;
  if (out?.permissionDecision !== "deny") return { exit: 0, body: { permission: "allow" } };
  const reason = String(out.permissionDecisionReason ?? "denied by the swarm leaf guard");
  return { exit: 2, body: { permission: "deny", user_message: reason, agent_message: reason } };
}

async function main() {
  let response;
  try {
    let stdin = "";
    process.stdin.setEncoding("utf8");
    for await (const c of process.stdin) stdin += c;
    let cursor = null;
    try { cursor = JSON.parse(stdin); } catch { /* null payload fails closed in decide */ }
    const payload = cursor && typeof cursor === "object" ? toLeafGuardPayload(cursor) : null;
    // Swarm writes this hook only into leaf trees, so it is a leaf whether or not
    // Cursor passes the leaf's env through to hook processes.
    const env = { ...process.env, SWARM_LEAF: "1" };
    response = toCursorResponse(decide({ env, payload, run: realRun, cwd: cursor?.cwd || process.cwd() }));
  } catch (err) {
    // Fail closed on our own bug, as leaf-guard does.
    response = toCursorResponse({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: `swarm cursor hook crashed: ${err?.message ?? String(err)}` } });
  }
  process.stdout.write(JSON.stringify(response.body));
  setTimeout(() => process.exit(response.exit), 150);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
