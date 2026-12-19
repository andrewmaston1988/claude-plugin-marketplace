: << 'CMDBLOCK'
@echo off
setlocal DisableDelayedExpansion
set "SWARM_HOOK_FILE=%~f0"
rem Save the wrapper directory before the tail collector shifts: SHIFT can move
rem %0 too, so %~dp0 must not be read after the loop.
set "WRAPPER_DIR=%~dp0"
for %%I in ("%~dp0..") do set "SWARM_HOOK_PLUGIN_ROOT=%%~fI"
set "EVENT=%~1"
set "POSTURE=%~2"
set "HOST=%~3"
set "TARGET=%~4"
if not defined TARGET exit /b 1

rem SHIFT leaves %* unchanged. Collect the original quoted tail one token at a time.
set "TAIL="
set "TAIL_N=0"
:collect_tail
shift
if "%~4"=="" goto :dispatch
set "TAIL=%TAIL% %4"
set /a TAIL_N+=1
set "SWARM_HOOK_TAIL_%TAIL_N%=%~4"
goto :collect_tail

:dispatch
if not exist "%WRAPPER_DIR%swarm.exe" goto :slow_launcher
"%WRAPPER_DIR%swarm.exe" hook --event "%EVENT%" --host "%HOST%" --on-missing-binary "%POSTURE%" --plugin-root "%WRAPPER_DIR%.." "%TARGET%"%TAIL%
exit /b %ERRORLEVEL%

:slow_launcher
set "PUBLISH_PRIMARY=%SWARM_HOOK_PLUGIN_ROOT%\bin\swarm.exe"
set "MANIFEST=%SWARM_HOOK_PLUGIN_ROOT%\bin\release.json"
rem One PowerShell call resolves paths in UTF-16, runs a found launcher directly,
rem or spawns the fetcher and emits the missing-binary JSON.
set "LOAD_HOOK=$parts = [IO.File]::ReadAllText($env:SWARM_HOOK_FILE) -split '(?m)^:SWARM_POWERSHELL\r?\n|^CMDBLOCK\r?$'; & ([scriptblock]::Create($parts[1]))"
powershell.exe -NoProfile -NonInteractive -Command "%LOAD_HOOK%"
exit /b %ERRORLEVEL%

:SWARM_POWERSHELL
param([string]$Action)

function Quote-WinArg([string]$s) {
  if ($null -eq $s -or $s.Length -eq 0) { return '""' }
  if ($s -notmatch '[\s"]') { return $s }
  return '"' + ([regex]::Replace($s, '(\\*)"', '$1$1\"') -replace '(\\*)$', '$1$1') + '"'
}

function Get-Physical([string]$path) {
  $full = [IO.Path]::GetFullPath($path)
  $root = [IO.Path]::GetPathRoot($full)
  $rest = $full.Substring($root.Length)
  $parts = $rest.Split([char[]]@('\','/'), [StringSplitOptions]::RemoveEmptyEntries)
  $cur = $root
  for ($i = 0; $i -lt $parts.Length; $i++) {
    $next = [IO.Path]::Combine($cur, $parts[$i])
    $item = $null
    try { $item = Get-Item -LiteralPath $next -Force -ErrorAction Stop } catch {}
    if ($null -ne $item -and (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
      $target = $null
      try { $target = $item.Target } catch {}
      if ($target -is [array]) { $target = $target[0] }
      if (-not [string]::IsNullOrEmpty($target)) {
        if (-not [IO.Path]::IsPathRooted($target)) { $target = [IO.Path]::Combine([IO.Path]::GetDirectoryName($next), $target) }
        for ($j = $i + 1; $j -lt $parts.Length; $j++) { $target = [IO.Path]::Combine($target, $parts[$j]) }
        return (Get-Physical $target)
      }
    }
    $cur = $next
  }
  return $cur
}

# A fingerprint is {exists,size,mtime,digest}: mtime in Unix epoch seconds
# (ToUnixTimeSeconds, not ToFileTimeUtc), digest lowercase SHA-256 hex, and a missing
# manifest the stable {exists:false,size:0,mtime:0,digest:""}. The key hashes the
# `\`->`/` spelling with a leading `//` UNC kept whole, repeats collapsed, a trailing
# separator stripped except on a root, ASCII lowercased, UTF-8 no BOM/newline, hex first 12.
function Get-InstallKey([string]$path) {
  $s = $path.Replace('\','/')
  $unc = ''
  if ($s.StartsWith('//')) { $unc = '//'; $s = $s.Substring(2) }
  $s = $unc + [regex]::Replace($s, '/+', '/')
  if ($s.Length -gt 1 -and $s.EndsWith('/') -and $s -notmatch '^[A-Za-z]:/$') { $s = $s.TrimEnd('/') }
  $s = [regex]::Replace($s, '[A-Z]', { param($m) $m.Value.ToLowerInvariant() })
  $bytes = [Text.Encoding]::UTF8.GetBytes($s)
  $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
  return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant().Substring(0,12)
}

function Get-Fingerprint([string]$path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    return @{ exists = $false; size = [int64]0; mtime = [int64]0; digest = '' }
  }
  $item = Get-Item -LiteralPath $path -Force
  $mtime = [DateTimeOffset]::new($item.LastWriteTimeUtc).ToUnixTimeSeconds()
  $digest = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  return @{ exists = $true; size = [int64]$item.Length; mtime = [int64]$mtime; digest = $digest }
}

# Claims the one-per-invocation fetch slot for this install: true when the caller may spawn a
# fetcher. The unsupported record is terminal and read first, so no later call starts one.
function Submit-Admission([string]$fetchDir, [string]$manifest) {
  if ([string]::IsNullOrEmpty($fetchDir) -or [string]::IsNullOrEmpty($manifest)) { return $false }
  if (Test-Path -LiteralPath (Join-Path $fetchDir 'unsupported.json')) { return $false }
  $recordPath = Join-Path $fetchDir 'manifest-error.json'
  $unchanged = $false
  if (Test-Path -LiteralPath $recordPath -PathType Leaf) {
    try {
      $rec = Get-Content -LiteralPath $recordPath -Raw -ErrorAction Stop | ConvertFrom-Json
      $cur = Get-Fingerprint $manifest
      if ($null -ne $rec -and
          [string]$rec.manifestPath -eq $manifest -and
          [bool]$rec.exists -eq [bool]$cur.exists -and
          [int64]$rec.size -eq [int64]$cur.size -and
          [int64]$rec.mtime -eq [int64]$cur.mtime -and
          [string]$rec.digest -eq [string]$cur.digest) { $unchanged = $true }
    } catch { $unchanged = $false }
  }
  $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  if ($unchanged) {
    $parent = Join-Path $fetchDir 'manifest'
    New-Item -ItemType Directory -Force -Path $parent -ErrorAction SilentlyContinue | Out-Null
    $hour = [math]::Floor($epoch / 3600)
    $bucket = Join-Path $parent ([string]$hour)
    try {
      New-Item -ItemType Directory -Path $bucket -ErrorAction Stop | Out-Null
      # Hourly buckets older than two hours are the winning caller's to remove.
      Get-ChildItem -LiteralPath $parent -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $n = [int64]0
        if ([int64]::TryParse($_.Name, [ref]$n) -and $n -le ($hour - 3)) {
          Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
      return $true
    } catch { return $false }
  }
  # A changed fingerprint (or no record) clears the record and the hourly bucket and resumes
  # the normal one-per-60 s-bucket retry.
  if (Test-Path -LiteralPath $recordPath) { Remove-Item -LiteralPath $recordPath -Force -ErrorAction SilentlyContinue }
  $parent = Join-Path $fetchDir 'manifest'
  if (Test-Path -LiteralPath $parent) { Remove-Item -LiteralPath $parent -Recurse -Force -ErrorAction SilentlyContinue }
  $parent = Join-Path $fetchDir 'spawn'
  New-Item -ItemType Directory -Force -Path $parent -ErrorAction SilentlyContinue | Out-Null
  $bucket = Join-Path $parent ([string][math]::Floor($epoch / 60))
  try { New-Item -ItemType Directory -Path $bucket -ErrorAction Stop | Out-Null; return $true } catch { return $false }
}

$p = $env:SWARM_HOOK_PLUGIN_ROOT
$sw = $env:SWARM_HOME
if ([string]::IsNullOrEmpty($sw)) {
  if (-not [string]::IsNullOrEmpty($env:USERPROFILE)) { $homeDir = $env:USERPROFILE }
  elseif (-not [string]::IsNullOrEmpty($env:HOMEDRIVE) -or -not [string]::IsNullOrEmpty($env:HOMEPATH)) { $homeDir = "$env:HOMEDRIVE$env:HOMEPATH" }
  else { $homeDir = [Environment]::GetFolderPath('UserProfile') }
  $sw = [IO.Path]::Combine($homeDir, '.swarm')
} else {
  # Only a fully qualified value is absolute on Windows: drive-form or UNC. Root-relative
  # (\state, /mnt/c/state) and drive-relative (C:sw) values are anchored beneath the
  # plugin root instead, with the leading separator and non-qualified X: stripped.
  $qualified = $false
  if ($sw -match '^[A-Za-z]:[\\/]') { $qualified = $true }
  elseif ($sw -match '^[\\/]{2}[^\\/]+[\\/][^\\/]+') { $qualified = $true }
  if (-not $qualified) {
    $rel = $sw
    if ($rel -match '^[A-Za-z]:') { $rel = $rel.Substring(2) }
    $rel = $rel.TrimStart([char[]]@('\','/'))
    $sw = [IO.Path]::Combine($p, $rel)
  }
}
$full = [IO.Path]::GetFullPath($sw)
if (-not [string]::IsNullOrEmpty([IO.Path]::GetPathRoot($full))) {
  try { $full = Get-Physical $full } catch {}
}
$stateNative = $full
$stateRoot = $full.Replace('\','/')
$unc = ''
if ($stateRoot.StartsWith('//')) { $unc = '//'; $stateRoot = $stateRoot.Substring(2) }
$stateRoot = $unc + [regex]::Replace($stateRoot, '/+', '/')
# Preserve root separators: X:/ stays X:/ and a bare UNC share keeps its body.
if ($stateRoot.Length -gt 1 -and $stateRoot -ne '//' -and $stateRoot -notmatch '^[A-Za-z]:/$') {
  $stateRoot = $stateRoot.TrimEnd('/')
}
try { $full = Get-Physical $p } catch { $full = [IO.Path]::GetFullPath($p) }
$key = Get-InstallKey $full
$launcher = ''
if (-not [string]::IsNullOrEmpty($env:PUBLISH_PRIMARY) -and (Test-Path -LiteralPath $env:PUBLISH_PRIMARY -PathType Leaf)) {
  $launcher = $env:PUBLISH_PRIMARY
} elseif (-not [string]::IsNullOrEmpty($key)) {
  $candidate = Join-Path (Join-Path (Join-Path $stateNative 'bin') $key) 'swarm.exe'
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { $launcher = $candidate }
}

if ($Action -eq 'resolve') {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $verdict = '-'
  if ([string]::IsNullOrEmpty($launcher) -and -not [string]::IsNullOrEmpty($key)) {
    $fetchDir = Join-Path (Join-Path $stateNative 'fetch') $key
    if (Submit-Admission $fetchDir $env:MANIFEST) { $verdict = 'SPAWN' }
  }
  [Console]::Out.WriteLine("$verdict|$stateRoot|$key|$launcher")
  return
}

if (-not [string]::IsNullOrEmpty($launcher)) {
  $env:SWARM_HOME = $stateRoot
  $argv = @('hook', '--event', $env:EVENT, '--host', $env:HOST, '--on-missing-binary', $env:POSTURE, '--plugin-root', $env:SWARM_HOOK_PLUGIN_ROOT, '--state-dir', $stateRoot, $env:TARGET)
  $tailCount = 0
  [void][int]::TryParse($env:TAIL_N, [ref]$tailCount)
  for ($i = 1; $i -le $tailCount; $i++) {
    $argv += [Environment]::GetEnvironmentVariable("SWARM_HOOK_TAIL_$i")
  }
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $launcher
  $psi.Arguments = (($argv | ForEach-Object { Quote-WinArg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $proc = [Diagnostics.Process]::Start($psi)
  $proc.WaitForExit()
  exit $proc.ExitCode
}

$fetchDir = if (-not [string]::IsNullOrEmpty($key)) { Join-Path (Join-Path $stateNative 'fetch') $key } else { '' }
$fetchLog = if (-not [string]::IsNullOrEmpty($fetchDir)) { "$stateRoot\fetch\$key\fetch.log" } else { '' }
$manifestError = if (-not [string]::IsNullOrEmpty($fetchDir)) { Join-Path $fetchDir 'manifest-error.json' } else { '' }
$publishFallback = if (-not [string]::IsNullOrEmpty($key)) { "$stateRoot\bin\$key\swarm.exe" } else { '' }
$fetcher = Join-Path (Join-Path $p 'bin') 'fetch-binary.cmd'
if (-not [string]::IsNullOrEmpty($key) -and (Test-Path -LiteralPath $fetcher -PathType Leaf) -and (Submit-Admission $fetchDir $env:MANIFEST)) {
  $fPsi = [Diagnostics.ProcessStartInfo]::new()
  $fPsi.FileName = if (-not [string]::IsNullOrEmpty($env:ComSpec)) { $env:ComSpec } else { 'cmd.exe' }
  $fPsi.Arguments = "/d /s /c `"`"$fetcher`" `"$fetchDir`" `"$stateRoot`" `"$($env:MANIFEST)`" `"$($env:PUBLISH_PRIMARY)`" `"$publishFallback`"`""
  $fPsi.UseShellExecute = $true
  $fPsi.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  try { [void][Diagnostics.Process]::Start($fPsi) } catch {}
}

[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$message = 'swarm: native binary missing at {0} {1} reinstall the plugin or rerun its fetch' -f $env:PUBLISH_PRIMARY, [char]0x2014
$recordPresent = (-not [string]::IsNullOrEmpty($manifestError)) -and (Test-Path -LiteralPath $manifestError)
$logPresent = (-not [string]::IsNullOrEmpty($fetchLog)) -and (Test-Path -LiteralPath $fetchLog)
if ($recordPresent -or $logPresent) {
  $message = '{0}; manifest: {1}; log: {2}' -f $message, $env:MANIFEST, $fetchLog
}
$event = $env:EVENT
$antigravity = $env:HOST -eq 'antigravity'
$cursor = $env:HOST -eq 'cursor'
if ($cursor) {
  if ($env:POSTURE -eq 'deny') {
    $response = [ordered]@{ permission = 'deny'; user_message = $message; agent_message = $message }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $response -Compress))
    exit 2
  }
  [Console]::Error.WriteLine($message)
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ permission = 'allow' } -Compress))
  exit 0
}
if (-not $antigravity -and $event -eq 'SessionStart') {
  $response = @{ systemMessage = $message }
} elseif ($env:POSTURE -eq 'deny' -and $env:SWARM_LEAF -eq '1') {
  if ($antigravity) {
    $response = @{ decision = 'deny'; reason = $message }
  } else {
    $response = @{ hookSpecificOutput = @{
      hookEventName = $event
      permissionDecision = 'deny'
      permissionDecisionReason = $message
    } }
  }
} else {
  [Console]::Error.WriteLine($message)
  if (-not $antigravity) { return }
  if ($event -eq 'PreToolUse' -or $event -eq 'Stop') {
    $response = @{ decision = 'allow' }
  } else {
    $response = @{}
  }
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $response -Compress))

CMDBLOCK
d=${0%/*}; [ "$d" = "$0" ] && d=.; if [ -f "$d/swarm" ]; then event=${1:-}; posture=${2:-}; host=${3:-}; target=${4:-}; [ "$#" -ge 4 ] && shift 4; exec "$d/swarm" hook --event "$event" --host "$host" --on-missing-binary "$posture" --plugin-root "$d/.." "$target" "$@"; fi; exec "$d/swarm-hook.sh" "$@" #
