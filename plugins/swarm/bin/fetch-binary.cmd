@echo off
rem Windows fetcher: fetch-binary.cmd <fetch-dir> <state-root> <manifest> <publish-primary>
rem <publish-fallback>. Every path is explicit; this script derives none. fetch-dir holds
rem fetch.log, lock\, admission buckets and staging; fetch-binary.ps1 owns the download,
rem deadline, lock recovery and verification from bin\fetch-limits.sh; cmd.exe only starts it.
setlocal EnableExtensions DisableDelayedExpansion

set "SWARM_FETCH_DIR=%~1"
set "SWARM_STATE_ROOT=%~2"
set "SWARM_MANIFEST=%~3"
set "SWARM_PUBLISH_PRIMARY=%~4"
set "SWARM_PUBLISH_FALLBACK=%~5"

if not defined SWARM_FETCH_DIR exit /b 2
if not defined SWARM_STATE_ROOT exit /b 2
if not defined SWARM_MANIFEST exit /b 2
if not defined SWARM_PUBLISH_PRIMARY exit /b 2
if not defined SWARM_PUBLISH_FALLBACK exit /b 2

powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0fetch-binary.ps1"
exit /b %ERRORLEVEL%
