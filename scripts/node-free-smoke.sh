#!/usr/bin/env sh
# Behavioural proof (Stage 4E): runs the native Rust `swarm` binary with `node` absent from PATH.
set -eu

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_ROOT="$REPO_ROOT/plugins/swarm"
BIN="${SWARM_BIN:-$PLUGIN_ROOT/rust/target/release/swarm}"
if [ ! -x "$BIN" ]; then
  BIN="$PLUGIN_ROOT/rust/target/debug/swarm"
fi
if [ ! -x "$BIN" ]; then
  echo "node-free-smoke: binary not found at $BIN — build with cargo build --manifest-path plugins/swarm/rust/Cargo.toml --locked" >&2
  exit 1
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/swarm-node-free-XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# Build a clean PATH with standard POSIX tools + git, explicitly excluding node.
CLEAN_BIN="$TMP/bin"
mkdir -p "$CLEAN_BIN"
for tool in sh bash git env mktemp rm mkdir cat printf grep sed tr cp mv ls chmod; do
  found="$(command -v "$tool" 2>/dev/null || true)"
  if [ -n "$found" ] && [ -x "$found" ]; then
    ln -sf "$found" "$CLEAN_BIN/$tool"
  fi
done

# Non-Node fake claude shim emitting stream-json.
cat > "$CLEAN_BIN/claude" <<'EOF'
#!/usr/bin/env sh
printf '{"type":"system","subtype":"init","session_id":"nf-1"}\n'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"node-free ok"}]}}\n'
printf '{"type":"result","subtype":"success","is_error":false,"result":"node-free ok","session_id":"nf-1","num_turns":1,"usage":{"input_tokens":10,"output_tokens":5}}\n'
EOF
chmod +x "$CLEAN_BIN/claude"

export PATH="$CLEAN_BIN"
if command -v node >/dev/null 2>&1; then
  echo "node-free-smoke: node is still on PATH!" >&2
  exit 1
fi

STATE="$TMP/state"
REPO="$TMP/repo"
mkdir -p "$STATE" "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.name "Smoke"
git -C "$REPO" config user.email "smoke@example.invalid"
printf 'hello\n' > "$REPO/README.md"
git -C "$REPO" add README.md
git -C "$REPO" commit -q -m "init"

cat > "$STATE/config.json" <<EOF
{
  "allowedRoots": ["$TMP"],
  "providers": { "claude": { "enabled": true, "command": ["$CLEAN_BIN/claude"] } }
}
EOF

cat > "$TMP/manifest.json" <<EOF
{
  "name": "node-free-smoke",
  "goal": "prove swarm runs without node",
  "project": "$REPO",
  "tasks": [
    { "id": "t1", "role": "worker", "provider": "claude", "model": "haiku", "prompt": "say ok" }
  ]
}
EOF

export SWARM_HOME="$STATE"
export SWARM_IMPL_TRACE=1

echo "== 1. list & models & usage & config =="
"$BIN" --plugin-root "$PLUGIN_ROOT" list >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" usage >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" config init >/dev/null

echo "== 2. validate & run preview =="
"$BIN" --plugin-root "$PLUGIN_ROOT" validate "$TMP/manifest.json" >/dev/null
PREVIEW="$("$BIN" --plugin-root "$PLUGIN_ROOT" run "$TMP/manifest.json" 2>&1)"
printf '%s\n' "$PREVIEW" | grep -q "swarm-impl: rust run:preview"

echo "== 3. hook (native PreToolUse leaf-guard) =="
HOOK_OUT="$(SWARM_LEAF=1 "$BIN" --plugin-root "$PLUGIN_ROOT" hook --event PreToolUse --host claude --on-missing-node deny hooks/leaf-guard.mjs <<'JSON'
{"tool_name":"Bash","tool_input":{"command":"git status"}}
JSON
)"
printf '%s\n' "$HOOK_OUT" >/dev/null

echo "== 4. prune --dry-run & compact --dry-run =="
"$BIN" --plugin-root "$PLUGIN_ROOT" prune --dry-run >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" compact --dry-run >/dev/null

echo "node-free-smoke: ALL PASSED with zero node on PATH"
