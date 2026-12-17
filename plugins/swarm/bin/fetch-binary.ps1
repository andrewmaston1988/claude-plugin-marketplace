$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'fetch-lib.ps1')

$FetchDir = $env:SWARM_FETCH_DIR
$StateRoot = $env:SWARM_STATE_ROOT
$ManifestPath = $env:SWARM_MANIFEST
$PublishPrimary = $env:SWARM_PUBLISH_PRIMARY
$PublishFallback = $env:SWARM_PUBLISH_FALLBACK

# The timing is shared with the POSIX fetcher and the Node copy code; parsing one
# file keeps a live owner's window and the wedge recovery from disagreeing.
$SharedLimits = @{}
$SharedLimitsError = $null
try {
  foreach ($Line in [IO.File]::ReadAllLines((Join-Path $PSScriptRoot 'fetch-limits.sh'))) {
    if ($Line -match '^\s*(FETCH_[A-Z_]+)\s*=\s*(\d+)\s*$') { $SharedLimits[$Matches[1]] = [int]$Matches[2] }
  }
} catch {
  $SharedLimitsError = $_.Exception.GetBaseException().Message
}
# The checksum asset is spelled once here; fetch-contract.test.mjs pins it to the contract.
$SumsAsset = 'SHA256SUMS'
$ReleasePrefix = if ($env:SWARM_RELEASE_PREFIX) { $env:SWARM_RELEASE_PREFIX } else { 'https://github.com/andrewmaston1988/claude-plugin-marketplace/releases/download' }

$script:LockOwned = $false
$script:Published = $false
$script:StagedFile = $null
$script:SumsFile = $null
$script:PublishTarget = $PublishPrimary
$script:Tag = ''
$script:Asset = $null

# Stale staged files are swept only by the fetcher that owns the lock, before it
# creates its own; a caller that lost the lock never unlinks a live owner's file.
function Remove-StaleStaged([string]$PublishPath) {
  $dir = Split-Path -Parent $PublishPath
  if (-not (Test-Path -LiteralPath $dir)) { return }
  $base = Split-Path -Leaf $PublishPath
  Get-ChildItem -LiteralPath $dir -Filter ($base + '.part-*') -File -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
}

function Remove-OldBuckets {
  $now = Get-Epoch
  $spawnCut = [int64][math]::Floor($now / 60) - 2
  $spawnDir = Join-Path $FetchDir 'spawn'
  if (Test-Path -LiteralPath $spawnDir) {
    Get-ChildItem -LiteralPath $spawnDir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $n = [int64]0
      if ([int64]::TryParse($_.Name, [ref]$n) -and $n -lt $spawnCut) {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
  $hourCut = [int64][math]::Floor($now / 3600) - 2
  $manifestDir = Join-Path $FetchDir 'manifest'
  if (Test-Path -LiteralPath $manifestDir) {
    Get-ChildItem -LiteralPath $manifestDir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $n = [int64]0
      if ([int64]::TryParse($_.Name, [ref]$n) -and $n -lt $hourCut) {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
  # This process owns the lock, so a leftover checksum staging file is dead. The
  # same sweep runs on POSIX in cleanup_buckets.
  Get-ChildItem -LiteralPath $FetchDir -Filter ($SumsAsset + '.part-*') -File -ErrorAction SilentlyContinue |
    Remove-Item -Force -ErrorAction SilentlyContinue
  # Keep a bounded tail of an append-only log so the doctor never reads an unbounded file.
  $log = Join-Path $FetchDir 'fetch.log'
  if (Test-Path -LiteralPath $log -PathType Leaf) {
    $tail = Get-Content -LiteralPath $log -Tail 200 -ErrorAction SilentlyContinue
    if ($null -ne $tail) {
      $tmp = $log + '.tmp-' + [guid]::NewGuid().ToString('N')
      Write-Utf8 $tmp (($tail -join "`r`n") + "`r`n")
      Move-Item -LiteralPath $tmp -Destination $log -Force -ErrorAction SilentlyContinue
    }
  }
}

# Choose the staging directory before any bytes move. A permission failure beside
# the primary selects the writable fallback; staging, verification and rename then
# happen entirely inside the fallback directory, and the read-only primary
# directory is never opened for writing.
function Select-Stage {
  $rand = [guid]::NewGuid().ToString('N').Substring(0, 12)
  $stage = $PublishPrimary + '.part-' + $rand
  $permissionFailure = $false
  $created = $false
  $message = ''
  try {
    $stream = [IO.File]::Open($stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $stream.Close()
    $created = $true
  } catch {
    # PowerShell wraps the .NET exception in MethodInvocationException; classify the base.
    $ex = $_.Exception.GetBaseException()
    if ($null -eq $ex) { $ex = $_.Exception }
    $message = $ex.Message
    if ($ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) {
      $permissionFailure = $true
    } elseif ($ex -is [IO.IOException] -and ((($ex.HResult -band 0xFFFF) -eq 5) -or (($ex.HResult -band 0xFFFF) -eq 19))) {
      $permissionFailure = $true
    }
  }
  if (-not $created -and -not $permissionFailure) {
    Write-Log 'failed' ([ordered]@{ error = ('staging-primary: ' + $message) })
    return $null
  }
  if (-not $created) {
    # The permission failure is part of the attempt record: the doctor reports it.
    Write-Log 'staging-fallback' ([ordered]@{ error = ('staging-primary: ' + $message) })
    $fallbackParent = Split-Path -Parent $PublishFallback
    if (-not (Test-Path -LiteralPath $fallbackParent)) {
      New-Item -ItemType Directory -Force -Path $fallbackParent -ErrorAction Stop | Out-Null
    }
    $stage = $PublishFallback + '.part-' + $rand
    try {
      $stream = [IO.File]::Open($stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $stream.Close()
      $created = $true
      $script:PublishTarget = $PublishFallback
    } catch {
      Write-Log 'failed' ([ordered]@{ error = ('staging-fallback: ' + $_.Exception.GetBaseException().Message) })
      return $null
    }
  }
  $script:StagedFile = $stage
  return $stage
}

function Get-Remaining {
  return [int64]($script:DeadlineEnd - (Get-Epoch))
}

# 0 = downloaded; 3 = nonpositive shared budget (no request issued).
function Invoke-Download([string]$Url, [string]$OutFile) {
  $remaining = Get-Remaining
  if ($remaining -le 0) { return 3 }
  & curl.exe --location --fail --silent --show-error --max-time ([string]$remaining) --output $OutFile $Url | Out-Null
  return [int]$LASTEXITCODE
}

# Select the SHA256SUMS line whose asset name equals the release asset, hash the
# staged file with certutil, take the first 64-hex line after removing spaces, and
# lowercase both sides. Never "certutil -hashfile -c" against the manifest's names.
function Test-StagedDigest([string]$SumsPath) {
  $expected = $null
  foreach ($line in @(Get-Content -LiteralPath $SumsPath -ErrorAction Stop)) {
    $parts = @($line -split '\s+')
    if ($parts.Count -ge 2) {
      $name = $parts[1]
      if ($name.StartsWith('*')) { $name = $name.Substring(1) }
      if ($name -eq $script:Asset) {
        $expected = $parts[0].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expected) { return @{ ok = $false; reason = 'checksum-line-missing' } }
  $output = & certutil.exe -hashfile $script:StagedFile SHA256 2>&1
  if ($LASTEXITCODE -ne 0) { return @{ ok = $false; reason = 'checksum-tool-failed' } }
  $actual = $null
  foreach ($line in @($output)) {
    $text = [string]$line
    if ($text -match 'CertUtil: -hashfile.*failed') {
      return @{ ok = $false; reason = 'checksum-tool-failed' }
    }
    $digest = ($text -replace '\s', '')
    if ($digest.Length -eq 64 -and $digest -match '^[0-9A-Fa-f]{64}$') {
      $actual = $digest.ToLowerInvariant()
      break
    }
  }
  if (-not $actual) { return @{ ok = $false; reason = 'checksum-tool-failed' } }
  if ($actual -ne $expected) { return @{ ok = $false; reason = 'checksum-mismatch' } }
  return @{ ok = $true }
}

function Main {
  if (-not (Test-Path -LiteralPath $FetchDir)) {
    New-Item -ItemType Directory -Force -Path $FetchDir -ErrorAction Stop | Out-Null
  }

  # All three shared limits must be present and positive before this attempt uses them:
  # a $null deadline would expire the fetch at once and a $null grace would stop recovery.
  $missing = @()
  foreach ($key in 'FETCH_DEADLINE_S', 'FETCH_LOCK_INIT_S', 'FETCH_LOCK_GRACE_S') {
    if (-not $SharedLimits.ContainsKey($key) -or $SharedLimits[$key] -le 0) { $missing += $key }
  }
  if ($null -ne $SharedLimitsError) { $missing += ('unreadable fetch-limits.sh: ' + $SharedLimitsError) }
  if ($missing.Count -gt 0) {
    Write-Log 'failed' ([ordered]@{ error = ('fetch-config-invalid: ' + ($missing -join '; ')) })
    return 1
  }
  $script:DeadlineSeconds = $SharedLimits['FETCH_DEADLINE_S']
  $script:LockInitSeconds = $SharedLimits['FETCH_LOCK_INIT_S']
  $script:LockGraceSeconds = $SharedLimits['FETCH_LOCK_GRACE_S']
  $script:DeadlineEnd = $script:AttemptStart + $script:DeadlineSeconds
  Write-StateRoot

  # The terminal unsupported record is never rewritten.
  if (Test-Path -LiteralPath (Join-Path $FetchDir 'unsupported.json')) { return 0 }

  $rawArch = $env:PROCESSOR_ARCHITEW6432
  if ([string]::IsNullOrEmpty($rawArch)) { $rawArch = $env:PROCESSOR_ARCHITECTURE }
  if ([string]::IsNullOrEmpty($rawArch)) { $rawArch = 'unknown' }
  $script:Asset = Select-Asset $rawArch
  if ($null -eq $script:Asset) {
    Write-Unsupported $rawArch.ToLowerInvariant()
    Write-Log 'unsupported' ([ordered]@{ platform = 'windows'; arch = $rawArch.ToLowerInvariant() })
    return 0
  }

  $manifest = Read-Manifest
  if (-not $manifest.ok) {
    Write-ManifestError $manifest.reason
    return 1
  }
  $script:Tag = [string]$manifest.tag

  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
    Write-Log 'failed' ([ordered]@{ error = 'curl-missing' })
    return 1
  }

  # Acquire-Lock records its own specific failure; a second generic line would hide it.
  $lockStatus = Acquire-Lock
  if ($lockStatus -eq 2) { return 0 }
  if ($lockStatus -ne 0) { return 1 }

  Remove-OldBuckets
  Remove-StaleStaged $PublishPrimary
  Remove-StaleStaged $PublishFallback

  $stage = Select-Stage
  if ($null -eq $stage) { return 1 }

  $script:SumsFile = Join-Path $FetchDir ($SumsAsset + '.part-' + [guid]::NewGuid().ToString('N'))
  $base = $ReleasePrefix + '/' + $script:Tag

  $rc = Invoke-Download ($base + '/' + $script:Asset) $stage
  if ($rc -eq 3) {
    Write-Log 'failed' ([ordered]@{ error = 'deadline exceeded before the asset request' })
    return 1
  }
  if ($rc -ne 0) {
    Write-Log 'failed' ([ordered]@{ error = ('asset-download-failed: ' + $script:Asset); asset = $script:Asset; tag = $script:Tag })
    return 1
  }

  $rc = Invoke-Download ($base + '/' + $SumsAsset) $script:SumsFile
  if ($rc -eq 3) {
    Write-Log 'failed' ([ordered]@{ error = 'deadline exceeded before the SHA256SUMS request' })
    return 1
  }
  if ($rc -ne 0) {
    Write-Log 'failed' ([ordered]@{ error = 'sha256sums-download-failed'; asset = $script:Asset; tag = $script:Tag })
    return 1
  }

  if ((Get-Remaining) -le 0) {
    Write-Log 'failed' ([ordered]@{ error = 'deadline exceeded before verification' })
    return 1
  }
  $verdict = Test-StagedDigest $script:SumsFile
  if (-not $verdict.ok) {
    Write-Log 'failed' ([ordered]@{ error = $verdict.reason; asset = $script:Asset })
    return 1
  }

  if ((Get-Remaining) -le 0) {
    Write-Log 'failed' ([ordered]@{ error = 'deadline exceeded before publishing' })
    return 1
  }
  Move-Item -LiteralPath $stage -Destination $script:PublishTarget -Force
  $script:Published = $true
  $script:StagedFile = $null

  Write-Log 'published' ([ordered]@{ asset = $script:Asset; tag = $script:Tag; target = $script:PublishTarget })
  return 0
}

$script:AttemptStart = Get-Epoch

$exitCode = 1
try {
  $exitCode = Main
} catch {
  Write-Log 'failed' ([ordered]@{ error = $_.Exception.Message })
  $exitCode = 1
} finally {
  if ($script:LockOwned -and (Test-OwnerRecord)) {
    # Only the owner removes the lock: a successor may have reclaimed it.
    Remove-Item -LiteralPath (Join-Path $FetchDir 'lock') -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (-not $script:Published -and $script:StagedFile -and (Test-Path -LiteralPath $script:StagedFile)) {
    Remove-Item -LiteralPath $script:StagedFile -Force -ErrorAction SilentlyContinue
  }
  if ($script:SumsFile -and (Test-Path -LiteralPath $script:SumsFile)) {
    Remove-Item -LiteralPath $script:SumsFile -Force -ErrorAction SilentlyContinue
  }
}
exit $exitCode
