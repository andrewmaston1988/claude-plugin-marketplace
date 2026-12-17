: << 'CMDBLOCK'
@echo off
setlocal DisableDelayedExpansion
set "SWARM_HOOK_FILE=%~f0"
for %%I in ("%~dp0..") do set "SWARM_HOOK_PLUGIN_ROOT=%%~fI"
set "EVENT=%~1"
set "POSTURE=%~2"
set "HOST=%~3"
set "TARGET=%~4"
if not defined TARGET exit /b 1

rem SHIFT leaves %* unchanged. Collect the original quoted tail one token at a time.
set "TAIL="
:collect_tail
shift /4
if [%4]==[] goto :dispatch
set TAIL=%TAIL% %4
goto :collect_tail

:dispatch
if not exist "%~dp0swarm.exe" goto :slow_launcher
"%~dp0swarm.exe" hook --event "%EVENT%" --host "%HOST%" --on-missing-node "%POSTURE%" --plugin-root "%~dp0.." "%TARGET%"%TAIL%
exit /b %ERRORLEVEL%

:slow_launcher
set "PUBLISH_PRIMARY=%SWARM_HOOK_PLUGIN_ROOT%\bin\swarm.exe"
set "LAUNCHER="
if exist "%PUBLISH_PRIMARY%" set "LAUNCHER=%PUBLISH_PRIMARY%"

rem Load the readable PowerShell section below for Windows path resolution and JSON.
set "LOAD_HOOK=$parts = [IO.File]::ReadAllText($env:SWARM_HOOK_FILE) -split '(?m)^:SWARM_POWERSHELL\r?\n|^CMDBLOCK\r?$'; & ([scriptblock]::Create($parts[1]))"
set "STATE_ROOT="
set "KEY="
for /f "tokens=1,2 delims=|" %%S in ('powershell.exe -NoProfile -NonInteractive -Command "%LOAD_HOOK% resolve"') do (
  set "STATE_ROOT=%%S"
  set "KEY=%%T"
)
set "SWARM_HOME=%STATE_ROOT%"
if not defined LAUNCHER if defined KEY if exist "%STATE_ROOT%\bin\%KEY%\swarm.exe" set "LAUNCHER=%STATE_ROOT%\bin\%KEY%\swarm.exe"
if not defined LAUNCHER (
  powershell.exe -NoProfile -NonInteractive -Command "%LOAD_HOOK% missing"
  exit /b 0
)

"%LAUNCHER%" hook --event "%EVENT%" --host "%HOST%" --on-missing-node "%POSTURE%" --plugin-root "%SWARM_HOOK_PLUGIN_ROOT%" --state-dir "%STATE_ROOT%" "%TARGET%"%TAIL%
exit /b %ERRORLEVEL%

:SWARM_POWERSHELL
param([string]$Action)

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
if ($Action -eq 'resolve') {
  $p = $env:SWARM_HOOK_PLUGIN_ROOT
  $sw = $env:SWARM_HOME
  if ([string]::IsNullOrEmpty($sw)) {
    if (-not [string]::IsNullOrEmpty($env:USERPROFILE)) { $homeDir = $env:USERPROFILE }
    elseif (-not [string]::IsNullOrEmpty($env:HOMEDRIVE) -or -not [string]::IsNullOrEmpty($env:HOMEPATH)) { $homeDir = "$env:HOMEDRIVE$env:HOMEPATH" }
    else { $homeDir = [Environment]::GetFolderPath('UserProfile') }
    $sw = [IO.Path]::Combine($homeDir, '.swarm')
  } elseif (-not [IO.Path]::IsPathRooted($sw) -and $sw -notmatch '^[A-Za-z]:[\\/]') {
    $sw = [IO.Path]::Combine($p, $sw)
  }
  $full = [IO.Path]::GetFullPath($sw)
  if (Test-Path -LiteralPath $full -PathType Container) {
    try { $full = (Get-Item -LiteralPath $full -Force).FullName } catch {}
  }
  $stateRoot = $full -replace '\\','/'
  $stateRoot = [regex]::Replace($stateRoot, '/+', '/')
  if ($stateRoot.Length -gt 1 -and $stateRoot.EndsWith('/') -and $stateRoot -notmatch '^[A-Za-z]:/$') { $stateRoot = $stateRoot.TrimEnd('/') }
  $key = ''
  if (-not $env:LAUNCHER) {
    $full = Get-Physical $env:SWARM_HOOK_PLUGIN_ROOT
    $s = $full -replace '\\','/'
    $s = [regex]::Replace($s, '/+', '/')
    if ($s.Length -gt 1 -and $s.EndsWith('/') -and $s -notmatch '^[A-Za-z]:/$') { $s = $s.TrimEnd('/') }
    $s = [regex]::Replace($s, '[A-Z]', { param($m) $m.Value.ToLowerInvariant() })
    $bytes = [Text.Encoding]::UTF8.GetBytes($s)
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
    $key = ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant().Substring(0,12)
  }
  [Console]::Out.WriteLine("$stateRoot|$key")
  return
}

[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$message = 'swarm: native binary missing at {0} {1} reinstall the plugin or rerun its fetch' -f $env:PUBLISH_PRIMARY, [char]0x2014
$event = $env:EVENT
$antigravity = $env:HOST -eq 'antigravity'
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
d=${0%/*}; [ "$d" = "$0" ] && d=.; if [ -f "$d/swarm" ]; then event=${1:-}; posture=${2:-}; host=${3:-}; target=${4:-}; [ "$#" -ge 4 ] && shift 4; exec "$d/swarm" hook --event "$event" --host "$host" --on-missing-node "$posture" --plugin-root "$d/.." "$target" "$@"; fi; exec "$d/swarm-hook.sh" "$@" #