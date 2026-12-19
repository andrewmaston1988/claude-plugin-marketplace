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
for tool in sh bash git env mktemp rm mkdir cat printf grep sed tr cp mv ls chmod head kill sleep; do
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
  "claudePath": "$CLEAN_BIN/claude",
  "providers": { "claude": { "enabled": true } }
}
EOF

cat > "$TMP/manifest.json" <<EOF
{
  "goal": "prove swarm runs without node",
  "cwd": "$REPO",
  "tasks": [
    { "id": "t1", "provider": "claude", "model": "claude-haiku-4-5-20251001", "prompt": "say ok" }
  ]
}
EOF

cd "$REPO"

export SWARM_HOME="$STATE"
export SWARM_IMPL_TRACE=1

echo "== 1. list, models, usage, config =="
"$BIN" --plugin-root "$PLUGIN_ROOT" list >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" models >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" usage >/dev/null
"$BIN" --plugin-root "$PLUGIN_ROOT" config init >/dev/null

echo "== 2. run preview & run --confirm (with non-Node claude shim) =="
PREVIEW="$("$BIN" --plugin-root "$PLUGIN_ROOT" run "$TMP/manifest.json" 2>&1)" || {
  echo "node-free-smoke: preview failed:" >&2
  printf '%s\n' "$PREVIEW" >&2
  exit 1
}
printf '%s\n' "$PREVIEW" | grep -q "swarm-impl: rust run:preview"
TOKEN="$(printf '%s\n' "$PREVIEW" | sed -n 's/.*--confirm \([^[:space:]]*\).*/\1/p' | head -n 1)"
if [ -z "$TOKEN" ]; then
  echo "node-free-smoke: no confirm token in preview output:" >&2
  printf '%s\n' "$PREVIEW" >&2
  exit 1
fi
RUN_OUT="$("$BIN" --plugin-root "$PLUGIN_ROOT" run "$TMP/manifest.json" --confirm "$TOKEN" 2>&1)"
printf '%s\n' "$RUN_OUT" | grep -q "swarm-impl: rust run:dispatch"
RUN_DIR="$(printf '%s\n' "$RUN_OUT" | sed -n 's/^results:[[:space:]]*//p' | head -n 1)"
if [ -n "$RUN_DIR" ] && [ -d "$RUN_DIR" ]; then
  "$BIN" --plugin-root "$PLUGIN_ROOT" status "$RUN_DIR" >/dev/null
  "$BIN" --plugin-root "$PLUGIN_ROOT" wait "$RUN_DIR" >/dev/null
  "$BIN" --plugin-root "$PLUGIN_ROOT" report "$RUN_DIR" >/dev/null
fi

echo "== 3. hook (native PreToolUse leaf-guard) =="
HOOK_OUT="$(SWARM_LEAF=1 "$BIN" --plugin-root "$PLUGIN_ROOT" hook --event PreToolUse --host claude --on-missing-node deny hooks/leaf-guard.mjs <<'JSON'
{"tool_name":"Bash","tool_input":{"command":"git status"}}
JSON
)"
printf '%s\n' "$HOOK_OUT" >/dev/null

echo "== 4. prune --dry-run & compact --dry-run =="
if [ -n "$RUN_DIR" ] && [ -d "$RUN_DIR" ]; then
  "$BIN" --plugin-root "$PLUGIN_ROOT" prune "$RUN_DIR" --dry-run >/dev/null
fi
"$BIN" --plugin-root "$PLUGIN_ROOT" compact "$STATE/output" --dry-run >/dev/null

echo "== 5. service run + /health & dashboard serve =="
SVC_PORT=47391
printf 'nf-smoke-token-1234567890abcdef\n' > "$STATE/wsl-token"
cat > "$STATE/config.json" <<EOF
{
  "allowedRoots": ["$TMP"],
  "claudePath": "$CLEAN_BIN/claude",
  "providers": { "claude": { "enabled": true } },
  "dashboard": { "enabled": true },
  "wsl": { "distro": "ubuntu", "port": $SVC_PORT }
}
EOF
"$BIN" --plugin-root "$PLUGIN_ROOT" service run >"$TMP/svc.log" 2>&1 &
SVC_PID=$!
sleep 1
HEALTH="$(bash -c 'exec 3<>/dev/tcp/127.0.0.1/'"$SVC_PORT"'; printf "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:'"$SVC_PORT"'\r\nAuthorization: Bearer nf-smoke-token-1234567890abcdef\r\nConnection: close\r\n\r\n" >&3; cat <&3')"
kill "$SVC_PID" 2>/dev/null || true
printf '%s\n' "$HEALTH" | grep -q '"protocol":"v1"' || {
  echo "node-free-smoke: service /health failed:" >&2
  printf '%s\n' "$HEALTH" >&2
  cat "$TMP/svc.log" >&2
  exit 1
}

DASH_PORT=47392
"$BIN" --plugin-root "$PLUGIN_ROOT" serve --port "$DASH_PORT" --bind 127.0.0.1 >"$TMP/dash.log" 2>&1 &
DASH_PID=$!
sleep 1
DASH="$(bash -c 'exec 3<>/dev/tcp/127.0.0.1/'"$DASH_PORT"'; printf "GET / HTTP/1.1\r\nHost: 127.0.0.1:'"$DASH_PORT"'\r\nConnection: close\r\n\r\n" >&3; cat <&3')"
kill "$DASH_PID" 2>/dev/null || true
printf '%s\n' "$DASH" | grep -q "200 OK" || {
  echo "node-free-smoke: dashboard GET / failed:" >&2
  printf '%s\n' "$DASH" >&2
  cat "$TMP/dash.log" >&2
  exit 1
}

echo "node-free-smoke: ALL PASSED with zero node on PATH"
