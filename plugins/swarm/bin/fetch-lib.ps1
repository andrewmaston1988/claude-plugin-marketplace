# PowerShell helpers, dot-sourced by fetch-binary.ps1.
#   These functions run in the caller's scope and use its variables ($FetchDir,
#   $StateRoot, $ManifestPath, $PublishPrimary/$PublishFallback, $script:Tag,
#   $script:Asset, $script:AttemptStart, $script:LockOwned, $script:StagedFile
#   and the deadline constants); they are not a standalone script.

function Get-Epoch {
  return [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
}

function Write-Utf8([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

function Write-JsonAtomic([string]$Path, $Object) {
  $tmp = $Path + '.tmp-' + [guid]::NewGuid().ToString('N')
  $json = $Object | ConvertTo-Json -Depth 5
  Write-Utf8 $tmp ($json + "`r`n")
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Write-Log([string]$Outcome, $Extra) {
  try {
    $o = [ordered]@{
      attemptedAt = Get-Epoch
      stateRoot = $StateRoot
      fetchDir = $FetchDir
    }
    if ($null -ne $Extra) {
      foreach ($key in $Extra.Keys) { $o[$key] = $Extra[$key] }
    }
    $o['outcome'] = $Outcome
    $line = $o | ConvertTo-Json -Compress -Depth 5
    $log = Join-Path $FetchDir 'fetch.log'
    [IO.File]::AppendAllText($log, $line + "`r`n", [Text.UTF8Encoding]::new($false))
  } catch {
    # The detached fetcher's streams are discarded; a missing log must not mask the outcome.
  }
}

function Write-StateRoot {
  if (-not (Test-Path -LiteralPath $StateRoot)) {
    New-Item -ItemType Directory -Force -Path $StateRoot -ErrorAction Stop | Out-Null
  }
  $tmp = Join-Path $StateRoot ('state-root.tmp-' + [guid]::NewGuid().ToString('N'))
  Write-Utf8 $tmp ($StateRoot + "`r`n")
  Move-Item -LiteralPath $tmp -Destination (Join-Path $StateRoot 'state-root') -Force
}

# One explicit, total asset mapping shared with the release job and the POSIX
# fetcher: Windows ARM64 selects the x64 asset (emulation); anything else is a
# terminal, install-scoped unsupported-platform result.
function Select-Asset([string]$RawArch) {
  switch ($RawArch.ToUpperInvariant()) {
    'AMD64' { return 'swarm-windows-x64.exe' }
    'ARM64' { return 'swarm-windows-x64.exe' }
    default { return $null }
  }
}

function Write-Unsupported([string]$Arch) {
  $o = [ordered]@{
    platform = 'windows'
    arch = $Arch
    attemptedAt = Get-Epoch
  }
  Write-JsonAtomic (Join-Path $FetchDir 'unsupported.json') $o
}

# Strict grammar: ASCII whitespace only between tokens, one literal "tag" key,
# one string value matching ^[A-Za-z0-9][A-Za-z0-9._+-]*$, nothing before or after
# the object. The regex rejects duplicate keys, escapes, trailing content and
# whitespace inside a token before ConvertFrom-Json sees them.
function Read-Manifest {
  if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    return @{ ok = $false; reason = 'missing' }
  }
  try {
    $text = Get-Content -LiteralPath $ManifestPath -Raw -ErrorAction Stop
  } catch {
    return @{ ok = $false; reason = 'unreadable' }
  }
  if ($null -eq $text) { $text = '' }
  $ws = '[ \t\r\n\f\v]'
  $strict = '^' + $ws + '*\{' + $ws + '*"tag"' + $ws + '*:' + $ws + '*"([A-Za-z0-9][A-Za-z0-9._+-]*)"' + $ws + '*\}' + $ws + '*$'
  if (-not ($text -match $strict)) {
    $shape = '^' + $ws + '*\{' + $ws + '*"tag"' + $ws + '*:' + $ws + '*"[^"]*"' + $ws + '*\}' + $ws + '*$'
    if ($text -match $shape) { return @{ ok = $false; reason = 'invalid-tag' } }
    return @{ ok = $false; reason = 'malformed' }
  }
  $regexTag = $Matches[1]
  try {
    $object = $text | ConvertFrom-Json -ErrorAction Stop
  } catch {
    return @{ ok = $false; reason = 'malformed' }
  }
  if ($null -eq $object) { return @{ ok = $false; reason = 'malformed' } }
  $props = @($object.PSObject.Properties)
  if ($props.Count -ne 1 -or $props[0].Name -ne 'tag') {
    return @{ ok = $false; reason = 'malformed' }
  }
  if (-not ($object.tag -is [string])) { return @{ ok = $false; reason = 'malformed' } }
  if ($object.tag -ne $regexTag) { return @{ ok = $false; reason = 'malformed' } }
  return @{ ok = $true; tag = $regexTag }
}

function Get-ManifestFingerprint {
  if (Test-Path -LiteralPath $ManifestPath -PathType Leaf) {
    $item = Get-Item -LiteralPath $ManifestPath
    return [ordered]@{
      exists = $true
      size = [int64]$item.Length
      mtime = [DateTimeOffset]::new($item.LastWriteTimeUtc).ToUnixTimeSeconds()
      digest = (Get-FileHash -LiteralPath $ManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  }
  return [ordered]@{
    exists = $false
    size = [int64]0
    mtime = [int64]0
    digest = ''
  }
}

# The hour bucket is claimed before the record becomes visible, so a wrapper that
# can read manifest-error.json already finds this hour taken and cannot win a
# second admission in the same minute.
function Write-ManifestError([string]$Reason) {
  $hour = [int64][math]::Floor((Get-Epoch) / 3600)
  $manifestDir = Join-Path $FetchDir 'manifest'
  New-Item -ItemType Directory -Force -Path $manifestDir -ErrorAction SilentlyContinue | Out-Null
  $bucket = Join-Path $manifestDir ([string]$hour)
  if (-not (Test-Path -LiteralPath $bucket)) {
    New-Item -ItemType Directory -Path $bucket -ErrorAction SilentlyContinue | Out-Null
  }
  $fingerprint = Get-ManifestFingerprint
  $o = [ordered]@{
    reason = $Reason
    manifestPath = $ManifestPath
    exists = $fingerprint.exists
    size = $fingerprint.size
    mtime = $fingerprint.mtime
    digest = $fingerprint.digest
    attemptedAt = Get-Epoch
  }
  Write-JsonAtomic (Join-Path $FetchDir 'manifest-error.json') $o
  Write-Log 'manifest-error' ([ordered]@{ manifestPath = $ManifestPath; reason = $Reason })
}

# The create-exclusive claim is New-Item -ItemType Directory (mkdir), never a
# directory rename onto an existing lock. The owner record is published inside
# the claimed directory from lock\pid.tmp-<random> to lock\pid.
function Write-OwnerRecord {
  # The owner is this PowerShell process: it holds the lock and performs the download.
  # `$me.ParentProcessId` named the cmd.exe launcher instead, so wedge recovery stopped
  # the launcher while the wedged download survived and could still publish.
  $owner = $PID
  $startTime = ''
  try {
    $startTime = (Get-Process -Id $owner -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')
  } catch {
    # Unreadable start time: the record still carries the pid, and a successor
    # falls back to the attempt age only when it cannot check the instance either.
    $startTime = ''
  }
  $lock = Join-Path $FetchDir 'lock'
  $tmp = Join-Path $lock ('pid.tmp-' + [guid]::NewGuid().ToString('N'))
  $o = [ordered]@{ pid = $owner; startTime = $startTime; attempt = [int64]$script:AttemptStart }
  Write-Utf8 $tmp (($o | ConvertTo-Json -Compress) + "`r`n")
  Move-Item -LiteralPath $tmp -Destination (Join-Path $lock 'pid') -Force
  return $true
}

# The lock record still names this process: the lock this attempt claimed is still its own.
function Test-OwnerRecord {
  $recordPath = Join-Path $FetchDir 'lock\pid'
  if (-not (Test-Path -LiteralPath $recordPath)) { return $false }
  try {
    $record = Get-Content -LiteralPath $recordPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    return ($null -ne $record -and [int]$record.pid -eq $PID)
  } catch {
    return $false
  }
}

function Get-LockDecision {
  $lock = Join-Path $FetchDir 'lock'
  if (-not (Test-Path -LiteralPath $lock)) { return 'RETRY' }
  $recordPath = Join-Path $lock 'pid'
  $now = Get-Epoch
  $owner = 0
  $recordedStart = ''
  $attempt = [int64]0
  if (Test-Path -LiteralPath $recordPath) {
    try {
      $record = Get-Content -LiteralPath $recordPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
      if ($null -ne $record) {
        $owner = [int]($record.pid)
        $recordedStart = [string]$record.startTime
        $attempt = [int64]($record.attempt)
      }
    } catch {
      $owner = 0
    }
  }
  if ($owner -le 0) {
    $age = $now - [DateTimeOffset]::new((Get-Item -LiteralPath $lock).LastWriteTimeUtc).ToUnixTimeSeconds()
    if ($age -ge $LockInitSeconds) { return 'RETRY' }
    return 'WAIT'
  }
  $process = $null
  $checked = $true
  try {
    $process = Get-Process -Id $owner -ErrorAction Stop
  } catch {
    $process = $null
    if ($_.FullyQualifiedErrorId -notmatch 'NoProcessFound') { $checked = $false }
  }
  if ($checked -and $null -eq $process) { return 'RETRY' }
  $actualStart = $null
  if ($checked) {
    try {
      $actualStart = $process.StartTime.ToUniversalTime().ToString('o')
    } catch {
      $checked = $false
    }
  }
  if (-not $checked) {
    if ($attempt -gt 0 -and ($now - $attempt) -gt $DeadlineSeconds) { return 'RETRY' }
    return 'WAIT'
  }
  if ($actualStart -ne $recordedStart) { return 'RETRY' }
  if ($attempt -le 0) { return 'WAIT' }
  $age = $now - $attempt
  if ($age -gt ($DeadlineSeconds + $LockGraceSeconds)) {
    try { Stop-Process -Id $owner -Force -ErrorAction Stop } catch {}
    for ($i = 0; $i -lt 10; $i++) {
      Start-Sleep -Milliseconds 500
      $still = $null
      try { $still = Get-Process -Id $owner -ErrorAction Stop } catch { $still = $null }
      if ($null -eq $still) { return 'RETRY' }
    }
    return 'WAIT'
  }
  return 'WAIT'
}

# 0 = this process owns the lock; 1 = failed; 2 = a live owner holds it.
function Acquire-Lock {
  for ($i = 0; $i -lt 5; $i++) {
    $lock = Join-Path $FetchDir 'lock'
    $claimed = $false
    try {
      New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null
      $claimed = $true
      $script:LockOwned = $true
      if (Write-OwnerRecord) { return 0 }
      Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
      $script:LockOwned = $false
      Write-Log 'failed' ([ordered]@{ error = 'owner-record-failed' })
      return 1
    } catch {
      if ($claimed) {
        # We won the mkdir, so a record failure is ours, not contention: release the
        # claim and report the original error instead of waiting out the init window.
        $script:LockOwned = $false
        Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
        Write-Log 'failed' ([ordered]@{ error = ('owner-record-failed: ' + $_.Exception.GetBaseException().Message) })
        return 1
      }
      # mkdir failed. If no lock exists afterwards this is a claim failure, not
      # contention: the fetch directory itself is not writable.
      if (-not (Test-Path -LiteralPath $lock)) {
        Write-Log 'failed' ([ordered]@{ error = ('lock-claim-failed: ' + $_.Exception.GetBaseException().Message) })
        return 1
      }
    }
    $decision = Get-LockDecision
    if ($decision -eq 'RETRY') {
      $stale = $lock + '.stale-' + [guid]::NewGuid().ToString('N')
      try {
        Move-Item -LiteralPath $lock -Destination $stale -ErrorAction Stop
        Remove-Item -LiteralPath $stale -Recurse -Force -ErrorAction SilentlyContinue
      } catch {}
    } else {
      Write-Log 'lock-busy' $null
      return 2
    }
  }
  Write-Log 'lock-busy' $null
  return 2
}
