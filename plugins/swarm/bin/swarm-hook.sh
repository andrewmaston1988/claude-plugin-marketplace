#!/bin/sh

case "$0" in
  */*) script_dir=${0%/*} ;;
  *) script_dir=. ;;
esac
plugin_root=$(cd -P -- "$script_dir/.." 2>/dev/null && pwd -P) || exit 1

event=${1:-}
posture=${2:-}
host=${3:-}
target=${4:-}
if [ "$#" -ge 4 ]; then
  shift 4
fi

case "$target" in
  ./*) target_rel=${target#./} ;;
  *) target_rel=$target ;;
esac

normalize_path() {
  p=$1
  p=$(printf '%s' "$p" | tr '\\' '/' | sed 's#//*#/#g')
  if [ -d "$p" ]; then
    phys=$(cd -P -- "$p" 2>/dev/null && pwd -P) && p=$phys
  fi
  case "$p" in
    /|[A-Za-z]:/) ;;
    */)
      while [ "${p%/}" != "$p" ]; do p=${p%/}; done
      [ -n "$p" ] || p=/
      ;;
  esac
  printf '%s' "$p"
}

if [ -n "${SWARM_HOME:-}" ]; then
  state_raw=$SWARM_HOME
  case "$state_raw" in
    /*|[A-Za-z]:[\\/]*) ;;
    *) state_raw="$plugin_root/$state_raw" ;;
  esac
else
  if [ -n "${HOME:-}" ]; then
    home_dir=$HOME
  else
    home_dir=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)
    if [ -z "$home_dir" ]; then
      home_dir=$(awk -F: -v u="$(id -u)" '$3 == u { print $6; exit }' /etc/passwd)
    fi
  fi
  state_raw="$home_dir/.swarm"
fi
state_root=$(normalize_path "$state_raw")
SWARM_HOME=$state_root
export SWARM_HOME

install_key=$(printf '%s' "$plugin_root" | tr '\\' '/' | sed 's#//*#/#g')
while [ "$install_key" != "/" ] && [ "${install_key%/}" != "$install_key" ]; do
  install_key=${install_key%/}
done
key=$(printf '%s' "$install_key" | sha256sum 2>/dev/null | cut -d' ' -f1)
if [ -z "$key" ]; then
  key=$(printf '%s' "$install_key" | shasum -a 256 2>/dev/null | cut -d' ' -f1)
fi
key=$(printf '%s' "$key" | cut -c1-12)

fetch_dir="$state_root/fetch/$key"
manifest="$plugin_root/bin/release.json"
publish_primary="$plugin_root/bin/swarm"
publish_fallback="$state_root/bin/$key/swarm"

start_fetch() {
  fetcher="$plugin_root/bin/fetch-binary.sh"
  [ -f "$fetcher" ] || return 0
  if command -v setsid >/dev/null 2>&1; then
    ( setsid "$fetcher" "$fetch_dir" "$state_root" "$manifest" "$publish_primary" "$publish_fallback" </dev/null >/dev/null 2>&1 & )
  else
    ( "$fetcher" "$fetch_dir" "$state_root" "$manifest" "$publish_primary" "$publish_fallback" </dev/null >/dev/null 2>&1 & )
  fi
}

launcher=
if [ -f "$publish_primary" ]; then
  launcher=$publish_primary
elif [ -f "$publish_fallback" ]; then
  launcher=$publish_fallback
fi

if [ -n "$launcher" ]; then
  exec "$launcher" hook --event "$event" --host "$host" --on-missing-node "$posture" --plugin-root "$plugin_root" --state-dir "$state_root" "$target" "$@"
fi

start_fetch

node_bin=
node_major=0
if node_bin=$(command -v node 2>/dev/null) && [ -n "$node_bin" ]; then
  node_ver=$("$node_bin" --version 2>/dev/null) || node_ver=
  case "$node_ver" in
    v*) node_ver=${node_ver#v} ;;
  esac
  node_major=${node_ver%%.*}
  case "$node_major" in
    ''|*[!0-9]*) node_major=0 ;;
  esac
fi

if [ "$node_major" -ge 22 ] 2>/dev/null; then
  cd "$plugin_root" || exit 1
  exec "$node_bin" "$plugin_root/$target_rel" "$@"
fi

decode_command() {
  awk -v want="$1" '
  function hexval(h,   i, c, v, d) {
    v = 0
    for (i = 1; i <= length(h); i++) {
      c = tolower(substr(h, i, 1))
      d = index("0123456789abcdef", c)
      if (d == 0) return 0
      v = v * 16 + (d - 1)
    }
    return v
  }
  function utf8(cp) {
    if (cp < 128) return sprintf("%c", cp)
    if (cp < 2048) return sprintf("%c%c", 192 + int(cp / 64), 128 + cp % 64)
    if (cp < 65536) return sprintf("%c%c%c", 224 + int(cp / 4096), 128 + int(cp / 64) % 64, 128 + cp % 64)
    return sprintf("%c%c%c%c", 240 + int(cp / 262144), 128 + int(cp / 4096) % 64, 128 + int(cp / 64) % 64, 128 + cp % 64)
  }
  function parse_string(   out, c, e, cp, lo, hex) {
    pos++
    out = ""
    while (pos <= n) {
      c = substr(s, pos, 1)
      if (c == "\"") { pos++; return out }
      if (c == "\\") {
        pos++
        e = substr(s, pos, 1)
        pos++
        if (e == "\"") out = out "\""
        else if (e == "\\") out = out "\\"
        else if (e == "/") out = out "/"
        else if (e == "b") out = out sprintf("%c", 8)
        else if (e == "f") out = out sprintf("%c", 12)
        else if (e == "n") out = out sprintf("%c", 10)
        else if (e == "r") out = out sprintf("%c", 13)
        else if (e == "t") out = out sprintf("%c", 9)
        else if (e == "u") {
          hex = substr(s, pos, 4)
          pos += 4
          cp = hexval(hex)
          if (cp >= 55296 && cp <= 56319 && substr(s, pos, 2) == "\\u") {
            lo = hexval(substr(s, pos + 2, 4))
            if (lo >= 56320 && lo <= 57343) {
              cp = 65536 + (cp - 55296) * 1024 + (lo - 56320)
              pos += 6
            }
          }
          out = out utf8(cp)
        } else out = out e
      } else {
        out = out c
        pos++
      }
    }
    return out
  }
  function skipws(   c) {
    while (pos <= n) {
      c = substr(s, pos, 1)
      if (c == " " || c == "\t" || c == "\n" || c == "\r") pos++
      else break
    }
  }
  function parse_value(path,   c, key, val) {
    if (has) return
    skipws()
    if (pos > n) return
    c = substr(s, pos, 1)
    if (c == "{") {
      pos++
      skipws()
      if (substr(s, pos, 1) == "}") { pos++; return }
      while (pos <= n) {
        skipws()
        if (substr(s, pos, 1) != "\"") return
        key = parse_string()
        skipws()
        if (substr(s, pos, 1) != ":") return
        pos++
        parse_value(path "." key)
        if (has) return
        skipws()
        c = substr(s, pos, 1)
        if (c == ",") { pos++; continue }
        if (c == "}") { pos++; return }
        return
      }
    } else if (c == "[") {
      pos++
      skipws()
      if (substr(s, pos, 1) == "]") { pos++; return }
      while (pos <= n) {
        parse_value(path "[]")
        if (has) return
        skipws()
        c = substr(s, pos, 1)
        if (c == ",") { pos++; continue }
        if (c == "]") { pos++; return }
        return
      }
    } else if (c == "\"") {
      val = parse_string()
      if (path == need) { found = val; has = 1 }
    } else {
      while (pos <= n) {
        c = substr(s, pos, 1)
        if (c == "," || c == "}" || c == "]" || c == " " || c == "\t" || c == "\n" || c == "\r") break
        pos++
      }
    }
  }
  BEGIN {
    need = (want == "antigravity") ? ".toolCall.args.CommandLine" : ".tool_input.command"
  }
  {
    if (NR == 1) s = $0
    else s = s "\n" $0
  }
  END {
    n = length(s)
    pos = 1
    has = 0
    parse_value("")
    if (has) printf "%s", found
  }'
}

json_escape() {
  awk '{
    line = $0
    gsub(/\\/, "\\\\", line)
    gsub(/"/, "\\\"", line)
    gsub(/\t/, "\\t", line)
    gsub(/\r/, "\\r", line)
    if (NR > 1) printf "\\n"
    printf "%s", line
  }'
}

BANG_ALIAS_RE="(^|[^[:alnum:]_])git([^[:alnum:]_]|$)[^;&|]*(-c[[:space:]]+[\"']?alias\\.[[:alnum:]_.-]+=[\"']?!|[^;&|]*([^;&|]*[^[:alnum:]_])?config[^;&|]*alias\\.[[:alnum:]_.-]+[[:space:]]+[\"']?!)"

reason=
if [ "$posture" = "deny" ] && [ "${SWARM_LEAF:-}" = "1" ]; then
  payload=$(cat)
  if [ "$host" = "antigravity" ]; then
    decoded=$(printf '%s' "$payload" | decode_command antigravity)
  else
    decoded=$(printf '%s' "$payload" | decode_command claude)
  fi
  if printf '%s' "$decoded" | LC_ALL=C grep -Eq "$BANG_ALIAS_RE"; then
    reason='swarm leaf guard: a git `!` alias leaks GIT_DIR/GIT_WORK_TREE into everything it runs -- run the command directly instead of through an alias'
  elif [ -n "${SWARM_LEAF_GUARD:-}" ]; then
    reason="leaf guard \"${SWARM_LEAF_GUARD}\" could not run: Node 22 or later is required"
  fi
fi

printf 'swarm-hook: Node 22 or later is required to run %s; fetch log: %s\n' "$target" "$fetch_dir/fetch.log" >&2

if [ "$host" = "antigravity" ]; then
  case "$event" in
    PreToolUse)
      if [ -n "$reason" ]; then
        escaped=$(printf '%s' "$reason" | json_escape)
        printf '{"decision":"deny","reason":"%s"}\n' "$escaped"
      else
        printf '{"decision":"allow"}\n'
      fi
      ;;
    Stop)
      printf '{"decision":"allow"}\n'
      ;;
    *)
      printf '{}\n'
      ;;
  esac
else
  if [ -n "$reason" ]; then
    escaped=$(printf '%s' "$reason" | json_escape)
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}' "$escaped"
  fi
fi
exit 0
