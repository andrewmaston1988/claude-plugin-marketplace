#!/bin/sh
# POSIX fetcher for the swarm native launcher. Every path is explicit (fetch-dir,
# state-root, manifest, publish-primary, publish-fallback, then copy/identity/node-path
# for a WSL copy). The staged .part-* is verified, chmod'd and renamed within its
# directory, so the final path is a valid readiness signal for the wrapper.


set -u

# The release host is fixed in production; SWARM_RELEASE_PREFIX is a test seam so a
# fixture can serve the same URL shape from a local redirecting server.
RELEASE_PREFIX=${SWARM_RELEASE_PREFIX:-"https://github.com/andrewmaston1988/claude-plugin-marketplace/releases/download"}
# The checksum asset is spelled once here; fetch-contract.test.mjs pins it to the contract.
sums_asset=SHA256SUMS

fetch_dir=${1:-}
state_root=${2:-}
manifest_path=${3:-}
publish_primary=${4:-}
publish_fallback=${5:-}
copy_dir=${6:-}
identity=${7:-}
node_path=${8:-}

[ -n "$fetch_dir" ] && [ -n "$state_root" ] && [ -n "$manifest_path" ] &&
  [ -n "$publish_primary" ] && [ -n "$publish_fallback" ] || exit 2

mkdir -p "$fetch_dir" 2>/dev/null || exit 2

# The helper functions live beside this script; resolve them from the script's own
# path so a detached start from any working directory finds them. No fetch path is
# derived here: every destination still comes from the arguments above.
fetch_lib_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P) || exit 2
. "$fetch_lib_dir/fetch-lib.sh"
. "$fetch_lib_dir/fetch-limits.sh"

lock_owned=0
published=0
staged_file=
sums_file=
publish_target=$publish_primary
manifest_tag=
asset=
attempt_start=$(date +%s 2>/dev/null)
[ -n "$attempt_start" ] || attempt_start=0
deadline_end=$((attempt_start + FETCH_DEADLINE_S))

# The owner record still names this process: the lock this attempt claimed is still its own.
lock_record_is_mine() {
  [ -f "$fetch_dir/lock/pid" ] || return 1
  read_lock_record
  [ "$rec_pid" = "$$" ]
}

finalize() {
  exit_status=$?
  # Only the owner removes the lock: a successor may have reclaimed it, and deleting
  # that lock would let a third caller start while the successor still downloads.
  if [ "$lock_owned" = 1 ] && lock_record_is_mine; then
    rm -rf "$fetch_dir/lock" 2>/dev/null
  fi
  if [ "$published" != 1 ] && [ -n "$staged_file" ] && [ -e "$staged_file" ]; then
    rm -f "$staged_file" 2>/dev/null
  fi
  if [ -n "$sums_file" ] && [ -e "$sums_file" ]; then
    rm -f "$sums_file" 2>/dev/null
  fi
  exit "$exit_status"
}
trap finalize EXIT
trap 'exit 143' TERM INT HUP


# Stale staged files are swept only by the fetcher that owns the lock, before it
# creates its own; a caller that lost the lock never unlinks a live owner's file.
sweep_parts_in() {
  sweep_dir=$1
  sweep_base=$2
  [ -d "$sweep_dir" ] || return 0
  for stale in "$sweep_dir/$sweep_base".part-*; do
    [ -e "$stale" ] || continue
    rm -f "$stale" 2>/dev/null
  done
}

cleanup_buckets() {
  now=$(epoch)
  [ -n "$now" ] || return 0
  spawn_cut=$((now / 60 - 2))
  for bucket in "$fetch_dir"/spawn/*; do
    [ -d "$bucket" ] || continue
    name=$(basename "$bucket")
    case "$name" in
      '' | *[!0-9]*) continue ;;
    esac
    [ "$name" -lt "$spawn_cut" ] && rm -rf "$bucket" 2>/dev/null
  done
  hour_cut=$((now / 3600 - 2))
  for bucket in "$fetch_dir"/manifest/*; do
    [ -d "$bucket" ] || continue
    name=$(basename "$bucket")
    case "$name" in
      '' | *[!0-9]*) continue ;;
    esac
    [ "$name" -lt "$hour_cut" ] && rm -rf "$bucket" 2>/dev/null
  done
  # This process owns the lock, so a leftover checksum staging file is dead.
  for stale in "$fetch_dir/$sums_asset".part-*; do
    [ -e "$stale" ] || continue
    rm -f "$stale" 2>/dev/null
  done
  # The log is append-only across attempts; keep a bounded tail so the doctor never
  # reads an unbounded file over wsl.exe during a long outage.
  if [ -f "$fetch_dir/fetch.log" ]; then
    log_tmp="$fetch_dir/fetch.log.tmp-$(rand_suffix)"
    if tail -n 200 "$fetch_dir/fetch.log" >"$log_tmp" 2>/dev/null; then
      mv -f "$log_tmp" "$fetch_dir/fetch.log" 2>/dev/null || rm -f "$log_tmp" 2>/dev/null
    else
      rm -f "$log_tmp" 2>/dev/null
    fi
  fi
}

# Echoes "OK <staged-path>" or "ERR <message>".
try_stage() {
  final_path=$1
  tmp="$final_path.part-$(rand_suffix)"
  err=$( (umask 077; set -C; : >"$tmp") 2>&1)
  if [ $? -eq 0 ]; then
    printf 'OK %s' "$tmp"
  else
    rm -f "$tmp" 2>/dev/null
    printf 'ERR %s' "$err"
  fi
}

# Choose the staging directory before any bytes move. The primary directory is
# never opened for writing on a read-only install: a permission failure there
# selects the writable fallback, and staging, verification, chmod and rename all
# then happen entirely inside the fallback directory.
pick_stage() {
  res=$(try_stage "$publish_primary")
  case "$res" in
    "OK "*)
      staged_file=${res#OK }
      publish_target=$publish_primary
      return 0
      ;;
  esac
  err=${res#ERR }
  # A failed stage beside the primary chooses the fallback by attempting it, never by
  # matching the shell's error text: that message is localized, and a gettext catalogue
  # would send a read-only install down the fatal branch instead of the fallback.
  fallback_parent=$(dirname "$publish_fallback")
  if ! mkdir -p "$fallback_parent" 2>/dev/null; then
    log_outcome failed "\"error\":\"$(json_escape "staging-primary: $err")\","
    return 1
  fi
  res=$(try_stage "$publish_fallback")
  case "$res" in
    "OK "*)
      staged_file=${res#OK }
      publish_target=$publish_fallback
      log_outcome staging-fallback "\"error\":\"$(json_escape "staging-primary: $err")\","
      return 0
      ;;
  esac
  log_outcome failed "\"error\":\"$(json_escape "staging-primary: $err; staging-fallback: ${res#ERR }")\","
  return 1
}

budget_remaining() {
  now=$(epoch)
  [ -n "$now" ] || now=0
  printf '%s' $((deadline_end - now))
}

# 0 = downloaded, 3 = nonpositive shared budget (no request issued).
download_to() {
  url=$1
  out=$2
  rem=$(budget_remaining)
  if [ "$rem" -le 0 ]; then
    return 3
  fi
  curl --location --fail --silent --show-error --max-time "$rem" --output "$out" "$url"
}

deadline_failure() {
  log_outcome failed "\"error\":\"$(json_escape "deadline exceeded before $1")\","
  exit 1
}

expected_digest() {
  awk -v want="$asset" '
    {
      name = $2
      sub(/\r$/, "", name)
      sub(/^\*/, "", name)
      if (name == want) { print tolower($1); exit }
    }
  ' "$1" 2>/dev/null
}

# ---------------------------------------------------------------------------
# Publish, then (for an in-distro copy) mark the copy complete and refresh the
# vendored Antigravity registration through the resolved Node 22 executable.
# ---------------------------------------------------------------------------
finish_distro_copy() {
  [ -n "$copy_dir" ] || return 0
  [ -d "$copy_dir" ] || return 0
  # The copy is complete only when the launcher it will be probed for exists and
  # is executable; a fallback-only publish leaves it pending.
  [ -x "$copy_dir/bin/swarm" ] || return 0
  marker_tmp="$copy_dir/.swarm-copy-complete.tmp-$(rand_suffix)"
  marker_body=$identity
  [ -n "$marker_body" ] || marker_body=complete
  if printf '%s\n' "$marker_body" >"$marker_tmp" 2>/dev/null &&
    mv -f "$marker_tmp" "$copy_dir/.swarm-copy-complete" 2>/dev/null; then
    # Only a durable completion marker lets the pending stamp go: a failed write
    # leaves the copy pending so the next retry finishes it instead of recopying.
    rm -f "$copy_dir/.swarm-copy-pending" 2>/dev/null
  else
    rm -f "$marker_tmp" 2>/dev/null
    log_outcome failed '"error":"completion-marker-write-failed",'
    return 0
  fi

  [ -f "$copy_dir/.swarm-agy-pending" ] || return 0
  [ -n "$node_path" ] && [ -x "$node_path" ] || return 0
  SWARM_COPY="$copy_dir" SWARM_IDENTITY="$identity" "$node_path" --input-type=module -e '
    const { pathToFileURL } = await import("node:url");
    const mod = await import(pathToFileURL(process.env.SWARM_COPY + "/src/wsl/lifecycle.mjs").href);
    if (typeof mod.completeAgyRegistration === "function") {
      await mod.completeAgyRegistration(process.env.SWARM_COPY, process.env.SWARM_IDENTITY);
    }
  ' >/dev/null 2>&1 || log_outcome failed "\"error\":\"agy-completion-failed\","
}

main() {
  write_state_root

  if [ -f "$fetch_dir/unsupported.json" ]; then
    exit 0
  fi

  if ! select_asset; then
    log_outcome failed '"error":"platform-probe-failed",'
    exit 1
  fi
  if [ -z "$asset" ]; then
    write_unsupported
    log_outcome unsupported \
      "\"platform\":\"$(json_escape "$platform_name")\",\"arch\":\"$(json_escape "$machine_name")\","
    exit 0
  fi

  if ! validate_manifest; then
    write_manifest_error "$manifest_reason"
    exit 1
  fi

  if ! command -v curl >/dev/null 2>&1; then
    log_outcome failed "\"error\":\"curl-missing\","
    exit 1
  fi

  acquire_lock
  lock_status=$?
  if [ "$lock_status" -eq 2 ]; then
    exit 0
  fi
  if [ "$lock_status" -ne 0 ]; then
    log_outcome failed "\"error\":\"lock-claim-failed\","
    exit 1
  fi

  cleanup_buckets
  sweep_parts_in "$(dirname "$publish_primary")" "$(basename "$publish_primary")"
  sweep_parts_in "$(dirname "$publish_fallback")" "$(basename "$publish_fallback")"

  if ! pick_stage; then
    exit 1
  fi

  sums_file="$fetch_dir/$sums_asset.part-$(rand_suffix)"

  release_base="$RELEASE_PREFIX/$manifest_tag"
  asset_url="$release_base/$asset"
  sums_url="$release_base/$sums_asset"

  download_to "$asset_url" "$staged_file"
  rc=$?
  if [ "$rc" -eq 3 ]; then
    deadline_failure "the asset request"
  elif [ "$rc" -ne 0 ]; then
    log_outcome failed "\"error\":\"$(json_escape "asset-download-failed: $asset")\",\"asset\":\"$(json_escape "$asset")\",\"tag\":\"$(json_escape "$manifest_tag")\","
    exit 1
  fi

  download_to "$sums_url" "$sums_file"
  rc=$?
  if [ "$rc" -eq 3 ]; then
    deadline_failure "the $sums_asset request"
  elif [ "$rc" -ne 0 ]; then
    log_outcome failed "\"error\":\"sha256sums-download-failed\",\"asset\":\"$(json_escape "$asset")\",\"tag\":\"$(json_escape "$manifest_tag")\","
    exit 1
  fi

  rem=$(budget_remaining)
  [ "$rem" -gt 0 ] || deadline_failure "verification"

  expected=$(expected_digest "$sums_file" | tr 'A-F' 'a-f')
  if [ -z "$expected" ]; then
    log_outcome failed "\"error\":\"checksum-line-missing\",\"asset\":\"$(json_escape "$asset")\","
    exit 1
  fi
  actual=$(hash_file "$staged_file" | tr 'A-F' 'a-f')
  if [ -z "$actual" ]; then
    log_outcome failed "\"error\":\"checksum-tool-missing\","
    exit 1
  fi
  if [ "$actual" != "$expected" ]; then
    log_outcome failed "\"error\":\"checksum-mismatch\",\"asset\":\"$(json_escape "$asset")\","
    exit 1
  fi

  chmod 0755 "$staged_file" 2>/dev/null || {
    log_outcome failed "\"error\":\"chmod-failed\","
    exit 1
  }
  rem=$(budget_remaining)
  [ "$rem" -gt 0 ] || deadline_failure "publishing"

  if ! mv -f "$staged_file" "$publish_target" 2>/dev/null; then
    log_outcome failed "\"error\":\"$(json_escape "rename-failed: $publish_target")\","
    exit 1
  fi
  published=1
  staged_file=

  log_outcome published "\"asset\":\"$(json_escape "$asset")\",\"tag\":\"$(json_escape "$manifest_tag")\",\"target\":\"$(json_escape "$publish_target")\","

  finish_distro_copy
  exit 0
}

main
