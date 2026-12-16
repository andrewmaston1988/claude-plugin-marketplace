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
  exec "$script_dir/swarm" hook --event "$event" --host "$host" --on-missing-node "$posture" --plugin-root "$script_dir/.." "$target" "$@"
fi

plugin_root=$(cd -P -- "$script_dir/.." 2>/dev/null && pwd -P) || exit 1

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

publish_primary="$plugin_root/bin/swarm"
launcher=$publish_primary
if [ ! -f "$launcher" ]; then
  install_key=$(printf '%s' "$plugin_root" | tr '\\' '/' | sed 's#//*#/#g')
  while [ "$install_key" != "/" ] && [ "${install_key%/}" != "$install_key" ]; do
    install_key=${install_key%/}
  done
  key=$(printf '%s' "$install_key" | sha256sum 2>/dev/null | cut -d' ' -f1)
  if [ -z "$key" ]; then
    key=$(printf '%s' "$install_key" | shasum -a 256 2>/dev/null | cut -d' ' -f1)
  fi
  key=$(printf '%s' "$key" | cut -c1-12)
  launcher="$state_root/bin/$key/swarm"
fi

if [ -f "$launcher" ]; then
  exec "$launcher" hook --event "$event" --host "$host" --on-missing-node "$posture" --plugin-root "$plugin_root" --state-dir "$state_root" "$target" "$@"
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
if [ "$host" != "antigravity" ] && [ "$event" = "SessionStart" ]; then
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
