#!/bin/sh

case "$0" in
  */*) script_dir=${0%/*} ;;
  *) script_dir=. ;;
esac

event=${1:-}
posture=${2:-}
host=${3:-}
target=${4:-}
if [ "$#" -ge 4 ]; then
  shift 4
fi

# Hot path: the plugin-tree launcher resolves the state root itself. Touch only
# shell builtins here so the wrapped hook pays no helper process.
if [ -f "$script_dir/swarm" ]; then
  exec "$script_dir/swarm" hook --event "$event" --host "$host" --on-missing-binary "$posture" --plugin-root "$script_dir/.." "$target" "$@"
fi

plugin_root=$(cd -P -- "$script_dir/.." 2>/dev/null && pwd -P) || exit 1

# One normalized spelling: `/` separators, repeated separators collapsed, no
# trailing separator (a bare root keeps its slash). An existing directory is
# resolved to its physical target, so a symlinked state root has one spelling.
normalize_path() {
  p=$1
  p=$(printf '%s' "$p" | tr '\\' '/' | sed 's#//*#/#g')
  if [ -d "$p" ]; then
    phys=$(cd -P -- "$p" 2>/dev/null && pwd -P) && p=$phys
  fi
  case "$p" in
    /) ;;
    */)
      while [ "${p%/}" != "$p" ]; do p=${p%/}; done
      [ -n "$p" ] || p=/
      ;;
  esac
  printf '%s' "$p"
}

# The absolute decision is made on the raw value before separator normalization,
# using the running platform's rules alone: on POSIX only a leading `/` is
# absolute. A drive-form value (`X:/sw`) and an ordinary relative name such as
# `\state` are relative here and resolve against the plugin root — never against
# the caller's working directory and never through the OS's current drive.
if [ -n "${SWARM_HOME:-}" ]; then
  state_raw=$SWARM_HOME
  case "$state_raw" in
    /*) ;;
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
# Normalize lexically first, then create it so the physical spelling (a `..`
# component, a symlink) is stable and identical from every working directory.
state_root=$(normalize_path "$state_raw")
mkdir -p "$state_root" 2>/dev/null || :
state_root=$(normalize_path "$state_root")
SWARM_HOME=$state_root
export SWARM_HOME

publish_primary="$plugin_root/bin/swarm"
install_key=$(normalize_path "$plugin_root")
key=$(printf '%s' "$install_key" | sha256sum 2>/dev/null | cut -d' ' -f1)
if [ -z "$key" ]; then
  key=$(printf '%s' "$install_key" | shasum -a 256 2>/dev/null | cut -d' ' -f1)
fi
key=$(printf '%s' "$key" | cut -c1-12)
publish_fallback="$state_root/bin/$key/swarm"

launcher=
if [ -f "$publish_primary" ]; then
  launcher=$publish_primary
elif [ -n "$key" ] && [ -f "$publish_fallback" ]; then
  launcher=$publish_fallback
fi

if [ -n "$launcher" ]; then
  exec "$launcher" hook --event "$event" --host "$host" --on-missing-binary "$posture" --plugin-root "$plugin_root" --state-dir "$state_root" "$target" "$@"
fi

manifest="$plugin_root/bin/release.json"
fetch_dir="$state_root/fetch/$key"
fetch_log="$fetch_dir/fetch.log"
manifest_error="$fetch_dir/manifest-error.json"

# JSON string escaping for the one path value the fingerprint compares.
json_string() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# The five fingerprint fields in one pass. The record is the fixed pretty-printed JSON the
# fetcher writes, one key per line, so a line-oriented read needs no JSON parser; reading
# them together keeps the per-event cost at one helper process, not five pipelines.
record_fields() {
  awk '
    function value(line) {
      sub(/^[[:space:]]*"[^"]*"[[:space:]]*:[[:space:]]*/, "", line)
      sub(/[[:space:]]+$/, "", line)
      sub(/,$/, "", line)
      return line
    }
    /^[[:space:]]*"manifestPath"[[:space:]]*:/ { path = value($0) }
    /^[[:space:]]*"exists"[[:space:]]*:/ { exists = value($0) }
    /^[[:space:]]*"size"[[:space:]]*:/ { size = value($0) }
    /^[[:space:]]*"mtime"[[:space:]]*:/ { mtime = value($0) }
    /^[[:space:]]*"digest"[[:space:]]*:/ { digest = value($0) }
    END {
      print path
      print exists
      print size
      print mtime
      print digest
    }' "$manifest_error" 2>/dev/null
}

file_size() {
  sz=$(stat -c %s "$1" 2>/dev/null)
  if [ -z "$sz" ]; then sz=$(stat -f %z "$1" 2>/dev/null); fi
  printf '%s' "$sz"
}

file_mtime() {
  mt=$(stat -c %Y "$1" 2>/dev/null)
  if [ -z "$mt" ]; then mt=$(stat -f %m "$1" 2>/dev/null); fi
  printf '%s' "$mt"
}

file_digest() {
  dg=$(sha256sum "$1" 2>/dev/null | cut -d' ' -f1)
  if [ -z "$dg" ]; then dg=$(shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1); fi
  printf '%s' "$dg"
}

# The fingerprint describes the input file only: a missing manifest is the
# stable {exists:false,size:0,mtime:0,digest:""} and a same-size, same-whole-
# second repair still differs through its content digest.
record_matches_fingerprint() {
  [ -f "$manifest_error" ] || return 1
  if [ -f "$manifest" ]; then
    cur_exists=true
    cur_size=$(file_size "$manifest")
    cur_mtime=$(file_mtime "$manifest")
    cur_digest=$(file_digest "$manifest")
    [ -n "$cur_size" ] || cur_size=0
    [ -n "$cur_mtime" ] || cur_mtime=0
  else
    cur_exists=false
    cur_size=0
    cur_mtime=0
    cur_digest=
  fi
  rec_path=
  rec_exists=
  rec_size=
  rec_mtime=
  rec_digest=
  fields=$(record_fields)
  {
    IFS= read -r rec_path
    IFS= read -r rec_exists
    IFS= read -r rec_size
    IFS= read -r rec_mtime
    IFS= read -r rec_digest
  } <<EOF
$fields
EOF
  rec_digest=${rec_digest#\"}
  rec_digest=${rec_digest%\"}
  [ "$rec_path" = "\"$(json_string "$manifest")\"" ] || return 1
  [ "$rec_exists" = "$cur_exists" ] || return 1
  [ "$rec_size" = "$cur_size" ] || return 1
  [ "$rec_mtime" = "$cur_mtime" ] || return 1
  [ "$rec_digest" = "$cur_digest" ] || return 1
  return 0
}

# Start the fetcher detached with all three streams closed, so it neither holds
# the hook's stdin pipe open (the host waits for EOF before reading the answer)
# nor writes into the JSON the hook prints.
spawn_fetch() {
  fetcher="$plugin_root/bin/fetch-binary.sh"
  [ -f "$fetcher" ] || return 0
  if command -v setsid >/dev/null 2>&1; then
    ( setsid "$fetcher" "$fetch_dir" "$state_root" "$manifest" "$publish_primary" "$publish_fallback" </dev/null >/dev/null 2>&1 & )
  else
    ( "$fetcher" "$fetch_dir" "$state_root" "$manifest" "$publish_primary" "$publish_fallback" </dev/null >/dev/null 2>&1 & )
  fi
}

# Admission gates the spawn, never the hook evaluation. The unsupported record is
# a terminal, install-scoped outcome read before any bucket is claimed. An
# unchanged manifest-error fingerprint retries at most hourly; otherwise the
# claim is one per 60 s bucket, so an outage costs one attempt a minute rather
# than one per hook call.
if [ -n "$key" ] && [ ! -e "$fetch_dir/unsupported.json" ]; then
  epoch=$(date +%s 2>/dev/null)
  case "$epoch" in ''|*[!0-9]*) epoch=0 ;; esac
  admitted=0
  if record_matches_fingerprint; then
    hour=$((epoch / 3600))
    mkdir -p "$fetch_dir/manifest" 2>/dev/null
    if mkdir "$fetch_dir/manifest/$hour" 2>/dev/null; then
      admitted=1
      # Hourly buckets older than two hours are the winning caller's to remove.
      for old in "$fetch_dir"/manifest/*; do
        [ -d "$old" ] || continue
        old_hour=${old##*/}
        case "$old_hour" in ''|*[!0-9]*) continue ;; esac
        if [ "$old_hour" -le "$((hour - 3))" ]; then
          rm -rf "$old" 2>/dev/null
        fi
      done
    fi
  else
    if [ -f "$manifest_error" ]; then
      rm -f "$manifest_error" 2>/dev/null
      rm -rf "$fetch_dir/manifest" 2>/dev/null
    fi
    mkdir -p "$fetch_dir/spawn" 2>/dev/null
    if mkdir "$fetch_dir/spawn/$((epoch / 60))" 2>/dev/null; then
      admitted=1
    fi
  fi
  if [ "$admitted" = 1 ]; then
    spawn_fetch
  fi
fi

json_escape() {
  awk 'BEGIN {
    for (i = 1; i < 32; i++) escapes[sprintf("%c", i)] = sprintf("\\u%04x", i)
    escapes["\\"] = "\\\\"
    escapes["\""] = "\\\""
  }
  {
    if (NR > 1) printf "\n"
    for (i = 1; i <= length($0); i++) {
      c = substr($0, i, 1)
      printf "%s", (c in escapes ? escapes[c] : c)
    }
  }'
}

message="swarm: native binary missing at $publish_primary — reinstall the plugin or rerun its fetch"
if [ -f "$manifest_error" ] || [ -s "$fetch_log" ]; then
  message="$message; manifest: $manifest; log: $fetch_log"
fi
if [ "$host" = "cursor" ]; then
  if [ "$posture" = "deny" ]; then
    reason=$(printf '%s\n' "$message" | json_escape)
    printf '{"permission":"deny","user_message":"%s","agent_message":"%s"}\n' "$reason" "$reason"
    exit 2
  fi
  printf '%s\n' "$message" >&2
  printf '{"permission":"allow"}\n'
  exit 0
elif [ "$host" != "antigravity" ] && [ "$event" = "SessionStart" ]; then
  printf '{"systemMessage":"%s"}\n' "$(printf '%s\n' "$message" | json_escape)"
elif [ "$posture" = "deny" ] && [ "${SWARM_LEAF:-}" = "1" ]; then
  reason=$(printf '%s\n' "$message" | json_escape)
  if [ "$host" = "antigravity" ]; then
    printf '{"decision":"deny","reason":"%s"}\n' "$reason"
  else
    event_json=$(printf '%s\n' "$event" | json_escape)
    printf '{"hookSpecificOutput":{"hookEventName":"%s","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$event_json" "$reason"
  fi
else
  printf '%s\n' "$message" >&2
  if [ "$host" = "antigravity" ]; then
    case "$event" in
      PreToolUse|Stop) printf '{"decision":"allow"}\n' ;;
      *) printf '{}\n' ;;
    esac
  fi
fi
exit 0
