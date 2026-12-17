# POSIX fetcher helpers, sourced by fetch-binary.sh. They operate on the caller's
# variables (fetch_dir, manifest_path, publish_primary/publish_fallback, the deadline,
# attempt start, lock_owned and the selected asset/tag) and are not a standalone
# program.

epoch() { date +%s 2>/dev/null; }

rand_suffix() {
  r=$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' \n')
  [ -n "$r" ] || r="$$$(date +%s 2>/dev/null)"
  printf '%s' "$r"
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\t' ' ' | tr -d '\r\n'
}

# One JSON object per line. Every line carries the stateRoot/fetchDir pair this
# process was given, so the doctor can cross-check the recorded pair by reading it.
log_outcome() {
  outcome=$1
  extra=${2:-}
  at=$(epoch)
  [ -n "$at" ] || at=0
  printf '{"attemptedAt":%s,"stateRoot":"%s","fetchDir":"%s",%s"outcome":"%s"}\n' \
    "$at" "$(json_escape "$state_root")" "$(json_escape "$fetch_dir")" \
    "$extra" "$(json_escape "$outcome")" >>"$fetch_dir/fetch.log" 2>/dev/null || true
}

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" 2>/dev/null | awk '{ print $1; exit }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" 2>/dev/null | awk '{ print $1; exit }'
  fi
}

file_mtime() {
  v=$(stat -c %Y "$1" 2>/dev/null)
  if [ -z "${v:-}" ]; then
    v=$(stat -f %m "$1" 2>/dev/null)
  fi
  printf '%s' "${v:-0}" | tr -d ' \n'
}

# The absolute state root this attempt used; the doctor reads it to detect an
# install-time environment that differs from the one it derives.
write_state_root() {
  if [ -d "$state_root" ] || mkdir -p "$state_root" 2>/dev/null; then
    tmp="$state_root/state-root.tmp-$(rand_suffix)"
    if printf '%s\n' "$state_root" >"$tmp" 2>/dev/null; then
      mv -f "$tmp" "$state_root/state-root" 2>/dev/null || rm -f "$tmp" 2>/dev/null
    else
      rm -f "$tmp" 2>/dev/null
    fi
  fi
}

# ---------------------------------------------------------------------------
# Asset selection: one explicit, total mapping shared with the release job and
# the Windows fetcher. Windows on ARM selects the x64 asset (emulation); every
# pair outside the five-asset table is terminal and install-scoped.
# ---------------------------------------------------------------------------
select_asset() {
  asset=
  platform_name=$(uname -s 2>/dev/null | tr 'A-Z' 'a-z')
  machine_name=$(uname -m 2>/dev/null | tr 'A-Z' 'a-z')
  # An empty probe is a failed probe, not an identified host: only a known pair
  # outside the table may write the terminal record.
  [ -n "$platform_name" ] && [ -n "$machine_name" ] || return 1
  case "$platform_name" in
    linux)
      case "$machine_name" in
        x86_64 | amd64) asset=swarm-linux-x64 ;;
        aarch64 | arm64) asset=swarm-linux-arm64 ;;
      esac
      ;;
    darwin)
      case "$machine_name" in
        x86_64 | amd64) asset=swarm-darwin-x64 ;;
        aarch64 | arm64) asset=swarm-darwin-arm64 ;;
      esac
      ;;
  esac
  return 0
}

write_unsupported() {
  at=$(epoch)
  [ -n "$at" ] || at=0
  tmp="$fetch_dir/unsupported.json.tmp-$(rand_suffix)"
  if {
    printf '{\n'
    printf '  "platform": "%s",\n' "$(json_escape "$platform_name")"
    printf '  "arch": "%s",\n' "$(json_escape "$machine_name")"
    printf '  "attemptedAt": %s\n' "$at"
    printf '}\n'
  } >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$fetch_dir/unsupported.json" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  else
    rm -f "$tmp" 2>/dev/null
  fi
}

# ---------------------------------------------------------------------------
# Strict, Node-free manifest grammar: collapse ASCII whitespace to a single
# space (so whitespace inside a token becomes a space and fails the shape) and
# require the whole file to be exactly the single-key object {"tag":"<tag>"}.
# ---------------------------------------------------------------------------
validate_manifest() {
  manifest_reason=
  if [ ! -e "$manifest_path" ]; then
    manifest_reason=missing
    return 1
  fi
  if [ -d "$manifest_path" ] || [ ! -r "$manifest_path" ]; then
    manifest_reason=unreadable
    return 1
  fi
  collapsed=$(tr -s '[:space:]' ' ' <"$manifest_path" 2>/dev/null)
  manifest_tag=$(printf '%s' "$collapsed" | sed -n \
    's/^[[:space:]]*{[[:space:]]*"tag"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9][A-Za-z0-9._+-]*\)"[[:space:]]*}[[:space:]]*$/\1/p')
  if [ -n "$manifest_tag" ]; then
    return 0
  fi
  if printf '%s' "$collapsed" | grep -Eq \
    '^[[:space:]]*\{[[:space:]]*"tag"[[:space:]]*:[[:space:]]*"[^"]*"[[:space:]]*\}[[:space:]]*$'; then
    manifest_reason=invalid-tag
  else
    manifest_reason=malformed
  fi
  return 1
}

# The hour bucket is claimed before the record becomes visible: a wrapper that
# can read manifest-error.json already finds this hour taken and cannot win a
# second admission in the same minute.
write_manifest_error() {
  reason=$1
  now=$(epoch)
  [ -n "$now" ] || now=0
  hour=$((now / 3600))
  mkdir -p "$fetch_dir/manifest" 2>/dev/null
  mkdir "$fetch_dir/manifest/$hour" 2>/dev/null || true

  if [ -f "$manifest_path" ]; then
    exists=true
    size=$(wc -c <"$manifest_path" 2>/dev/null | tr -d ' \n')
    [ -n "$size" ] || size=0
    mtime=$(file_mtime "$manifest_path")
    digest=$(hash_file "$manifest_path")
  else
    exists=false
    size=0
    mtime=0
    digest=
  fi
  attempted_at=$(epoch)
  [ -n "$attempted_at" ] || attempted_at=0

  tmp="$fetch_dir/manifest-error.json.tmp-$(rand_suffix)"
  if {
    printf '{\n'
    printf '  "reason": "%s",\n' "$(json_escape "$reason")"
    printf '  "manifestPath": "%s",\n' "$(json_escape "$manifest_path")"
    printf '  "exists": %s,\n' "$exists"
    printf '  "size": %s,\n' "$size"
    printf '  "mtime": %s,\n' "$mtime"
    printf '  "digest": "%s",\n' "$(json_escape "$digest")"
    printf '  "attemptedAt": %s\n' "$attempted_at"
    printf '}\n'
  } >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$fetch_dir/manifest-error.json" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  else
    rm -f "$tmp" 2>/dev/null
  fi
  log_outcome manifest-error \
    "\"manifestPath\":\"$(json_escape "$manifest_path")\",\"reason\":\"$(json_escape "$reason")\","
}

# ---------------------------------------------------------------------------
# Fetch lock: mkdir is the create-exclusive claim (never a directory rename
# onto an existing lock), then the owner record is published atomically inside
# the claimed directory from lock/pid.tmp-<random> to lock/pid.
# ---------------------------------------------------------------------------
ps_start_of() {
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null |
    sed 's/^[[:space:]]*//;s/[[:space:]]*$//;s/[[:space:]][[:space:]]*/ /g'
}

# Whether this host's ps can report a start time at all. An empty ps_start_of means
# a dead pid on a usable ps, but "cannot report" on one without `-o lstart=`; the two
# must not share a decision, or a live owner's lock is reclaimed.
ps_reports_start() {
  [ -n "$(LC_ALL=C ps -o lstart= -p $$ 2>/dev/null | tr -d '[:space:]')" ]
}

write_lock_record() {
  owner_pid=$$
  owner_start=$(ps_start_of "$owner_pid")
  tmp="$fetch_dir/lock/pid.tmp-$(rand_suffix)"
  if printf '{"pid":%s,"startTime":"%s","attempt":%s}\n' \
    "$owner_pid" "$(json_escape "$owner_start")" "$attempt_start" >"$tmp" 2>/dev/null &&
    mv -f "$tmp" "$fetch_dir/lock/pid" 2>/dev/null; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null
  return 1
}

# SIGTERM, bounded wait, SIGKILL, bounded wait. Returns 0 only when the process
# instance with the recorded pid is confirmed gone.
stop_owner() {
  owner=$1
  recorded_start=$2
  current=$(ps_start_of "$owner")
  [ "$current" = "$recorded_start" ] || { [ -z "$current" ] && return 0; return 1; }
  kill -TERM "$owner" 2>/dev/null
  wait_count=0
  while [ "$wait_count" -lt 5 ]; do
    [ -z "$(ps_start_of "$owner")" ] && return 0
    sleep 1
    wait_count=$((wait_count + 1))
  done
  kill -KILL "$owner" 2>/dev/null
  wait_count=0
  while [ "$wait_count" -lt 5 ]; do
    [ -z "$(ps_start_of "$owner")" ] && return 0
    sleep 1
    wait_count=$((wait_count + 1))
  done
  return 1
}

lock_age() {
  v=$(stat -c %Y "$fetch_dir/lock" 2>/dev/null)
  if [ -z "${v:-}" ]; then
    v=$(stat -f %m "$fetch_dir/lock" 2>/dev/null)
  fi
  [ -n "${v:-}" ] || return 0
  now=$(epoch)
  [ -n "$now" ] || return 0
  printf '%s' $((now - v))
}

read_lock_record() {
  rec_pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' \
    "$fetch_dir/lock/pid" 2>/dev/null | sed -n '1p')
  rec_start=$(sed -n 's/.*"startTime"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    "$fetch_dir/lock/pid" 2>/dev/null | sed -n '1p')
  rec_attempt=$(sed -n 's/.*"attempt"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' \
    "$fetch_dir/lock/pid" 2>/dev/null | sed -n '1p')
}

# Prints exactly one decision: RETRY (dead / recycled / wedged-and-stopped),
# WAIT (live or initializing), UNCHECKED_RETRY / UNCHECKED_WAIT.
lock_decision() {
  rec_pid=
  rec_start=
  rec_attempt=
  if [ ! -d "$fetch_dir/lock" ]; then
    printf 'RETRY'
    return
  fi
  if [ -f "$fetch_dir/lock/pid" ]; then
    read_lock_record
  fi
  if [ -z "$rec_pid" ]; then
    age=$(lock_age)
    if [ -n "$age" ] && [ "$age" -ge "$FETCH_LOCK_INIT_S" ]; then
      printf 'RETRY'
    else
      printf 'WAIT'
    fi
    return
  fi
  now=$(epoch)
  [ -n "$now" ] || now=0
  if ! command -v ps >/dev/null 2>&1; then
    if [ -n "$rec_attempt" ] && [ $((now - rec_attempt)) -gt "$FETCH_DEADLINE_S" ]; then
      printf 'UNCHECKED_RETRY'
    else
      printf 'UNCHECKED_WAIT'
    fi
    return
  fi
  live_start=$(ps_start_of "$rec_pid")
  if [ -z "$live_start" ]; then
    if ! ps_reports_start; then
      # The instance cannot be checked; only the attempt age decides.
      if [ -n "$rec_attempt" ] && [ $((now - rec_attempt)) -gt "$FETCH_DEADLINE_S" ]; then
        printf 'UNCHECKED_RETRY'
      else
        printf 'UNCHECKED_WAIT'
      fi
      return
    fi
    printf 'RETRY'
    return
  fi
  if [ "$live_start" != "$rec_start" ]; then
    printf 'RETRY'
    return
  fi
  if [ -z "$rec_attempt" ]; then
    printf 'WAIT'
    return
  fi
  age=$((now - rec_attempt))
  if [ "$age" -gt $((FETCH_DEADLINE_S + FETCH_LOCK_GRACE_S)) ]; then
    if stop_owner "$rec_pid" "$rec_start"; then
      printf 'RETRY'
    else
      printf 'WAIT'
    fi
    return
  fi
  printf 'WAIT'
}

reclaim_lock() {
  stale="$fetch_dir/lock.stale-$(rand_suffix)"
  if mv "$fetch_dir/lock" "$stale" 2>/dev/null; then
    rm -rf "$stale" 2>/dev/null
  fi
}

# 0 = this process owns the lock; 1 = failed; 2 = a live owner holds it.
acquire_lock() {
  tries=0
  while [ "$tries" -lt 5 ]; do
    tries=$((tries + 1))
    if mkdir "$fetch_dir/lock" 2>/dev/null; then
      lock_owned=1
      if write_lock_record; then
        return 0
      fi
      rm -rf "$fetch_dir/lock" 2>/dev/null
      lock_owned=0
      return 1
    fi
    case "$(lock_decision)" in
      RETRY | UNCHECKED_RETRY | WEDGED_RETRY)
        reclaim_lock
        ;;
      *)
        log_outcome lock-busy ""
        return 2
        ;;
    esac
  done
  log_outcome lock-busy ""
  return 2
}
