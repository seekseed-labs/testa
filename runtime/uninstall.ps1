# Standalone safe uninstaller for my-ego (PowerShell 5.1+ compatible).
# Usage:
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File runtime\uninstall.ps1 [--dry-run] [--json] [--purge-data] [--help]
#
# Security invariants:
# - Single PowerShell process end-to-end for all filesystem operations.
# - No aliases, no string-built destructive commands, literal paths only.
# - --dry-run never stops processes and never mutates the filesystem.
# - Manifest entries are strictly validated for containment, allowlisted names,
#   reparse-point safety, and proof of ownership before any removal.
# - --purge-data deletes ONLY exact canonical %LOCALAPPDATA%\my-ego\UserData
#   after verifying zero reparse points and confirming browser is stopped / not in use.

$ErrorActionPreference = "Stop"

$dry = $false
$purge = $false
$asJson = $false
$showHelp = $false
$unknownArgs = New-Object System.Collections.Generic.List[string]

foreach ($rawArg in $args) {
  $arg = [string]$rawArg
  switch ($arg.ToLowerInvariant()) {
    "--dry-run"    { $dry = $true }
    "-dryrun"      { $dry = $true }
    "--purge-data" { $purge = $true }
    "-purgedata"   { $purge = $true }
    "--json"       { $asJson = $true }
    "-json"        { $asJson = $true }
    "--help"       { $showHelp = $true }
    "-help"        { $showHelp = $true }
    "-h"           { $showHelp = $true }
    default        { [void]$unknownArgs.Add($arg) }
  }
}

$usageText = "Usage: uninstall.cmd [--dry-run] [--purge-data] [--json] [--help]"

function Write-UninstallResult {
  param(
    [System.Collections.IDictionary]$Payload,
    [int]$ExitCode
  )
  if ($asJson) {
    Write-Output ($Payload | ConvertTo-Json -Depth 6)
  } else {
    if ($Payload.Contains("usage") -and $Payload["usage"]) {
      Write-Output ([string]$Payload["usage"])
    } elseif (-not $Payload["ok"]) {
      if ($Payload.Contains("error") -and $Payload["error"]) {
        [Console]::Error.WriteLine("[my-ego] ERROR: " + [string]$Payload["error"])
      }
      foreach ($errItem in @($Payload["errors"])) {
        if ($errItem) {
          [Console]::Error.WriteLine("[my-ego] ERROR: " + [string]$errItem)
        }
      }
      if ($Payload.Contains("dataPreservedReason") -and $Payload["dataPreservedReason"] -and $Payload["userDataDir"]) {
        Write-Output ("[my-ego] Preserved UserData at: " + [string]$Payload["userDataDir"] + " (" + [string]$Payload["dataPreservedReason"] + ")")
      }
    } else {
      if ($Payload["dryRun"]) {
        Write-Output "[my-ego] Dry run complete. No processes were stopped and no files were modified."
      } else {
        Write-Output "[my-ego] Uninstalled validated my-ego shortcuts, CLI shims, and tray autostart."
      }
      if (-not $Payload["dataRemoved"] -and $Payload["userDataDir"]) {
        $reasonSuffix = if ($Payload["dataPreservedReason"]) { " [" + [string]$Payload["dataPreservedReason"] + "]" } else { "" }
        Write-Output ("[my-ego] Preserved UserData at: " + [string]$Payload["userDataDir"] + $reasonSuffix + " (pass --purge-data to remove canonical UserData)")
      }
      foreach ($warnItem in @($Payload["warnings"])) {
        if ($warnItem) {
          Write-Output ("[my-ego] WARNING: " + [string]$warnItem)
        }
      }
    }
  }
  exit $ExitCode
}

if ($showHelp) {
  $helpObj = [ordered]@{
    ok = $true
    help = $true
    usage = $usageText
    dryRun = $dry
    purgeData = $purge
    errors = @()
  }
  Write-UninstallResult -Payload $helpObj -ExitCode 0
}

if ($unknownArgs.Count -gt 0) {
  $unknownList = $unknownArgs.ToArray()
  $errMsg = "Unknown argument(s): " + ($unknownList -join ", ") + ". " + $usageText
  $errObj = [ordered]@{
    ok = $false
    dryRun = $dry
    purgeData = $purge
    dataRemoved = $false
    dataPreservedReason = "invalid-arguments"
    error = $errMsg
    unknownArgs = $unknownList
    removed = @()
    preserved = @()
    keptNonEmptyDirs = @()
    warnings = @()
    errors = @("unknown-arguments:" + ($unknownList -join ","))
  }
  Write-UninstallResult -Payload $errObj -ExitCode 1
}

function Get-NormalizedPath {
  param([string]$InputPath)
  if ([string]::IsNullOrWhiteSpace($InputPath)) { return $null }
  if ($InputPath.IndexOf([char]0) -ge 0) { return $null }
  if ($InputPath -match '[\*\?]') { return $null }
  if ($InputPath -match '^\\\\[\.\?]\\') { return $null }
  try {
    if (-not [System.IO.Path]::IsPathRooted($InputPath)) { return $null }
    $full = [System.IO.Path]::GetFullPath($InputPath)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Equals($root, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $root
    }
    return $full.TrimEnd('\', '/')
  } catch {
    return $null
  }
}

function Test-HasDotDotSegment {
  param([string]$InputPath)
  if ([string]::IsNullOrWhiteSpace($InputPath)) { return $false }
  $segments = $InputPath -split '[\\/]+'
  foreach ($seg in $segments) {
    if ($seg -eq "..") { return $true }
  }
  return $false
}

function Test-IsVolumeRoot {
  param([string]$InputPath)
  $norm = Get-NormalizedPath -InputPath $InputPath
  if (-not $norm) { return $true }
  $root = [System.IO.Path]::GetPathRoot($norm)
  if ($norm.Equals($root, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  return ($norm -match '^[A-Za-z]:\\?$')
}

function Test-PathsEqual {
  param(
    [string]$PathA,
    [string]$PathB
  )
  if (-not $PathA -or -not $PathB) { return $false }
  $a = Get-NormalizedPath -InputPath $PathA
  $b = Get-NormalizedPath -InputPath $PathB
  if (-not $a -or -not $b) { return $false }
  return $a.Equals($b, [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-IsDirectChild {
  param(
    [string]$CandidatePath,
    [string]$ParentDir
  )
  $cand = Get-NormalizedPath -InputPath $CandidatePath
  $parent = Get-NormalizedPath -InputPath $ParentDir
  if (-not $cand -or -not $parent) { return $false }
  if ($cand.Equals($parent, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  $candParent = Get-NormalizedPath -InputPath (Split-Path -Parent $cand)
  return (Test-PathsEqual -PathA $candParent -PathB $parent)
}

function Test-IsSameOrDescendant {
  param(
    [string]$CandidatePath,
    [string]$AncestorDir
  )
  $cand = Get-NormalizedPath -InputPath $CandidatePath
  $anc = Get-NormalizedPath -InputPath $AncestorDir
  if (-not $cand -or -not $anc) { return $false }
  if ($cand.Equals($anc, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  $prefix = $anc.TrimEnd('\', '/') + '\'
  return $cand.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-EntryIsReparsePoint {
  param([string]$EntryPath)
  try {
    $attrs = [System.IO.File]::GetAttributes($EntryPath)
    return (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
  } catch {
    return $false
  }
}

function Test-HasReparsePointInChain {
  param(
    [string]$TargetPath,
    [string]$StopAtAncestor = ""
  )
  $cur = Get-NormalizedPath -InputPath $TargetPath
  if (-not $cur) { return $true }
  $stop = if ($StopAtAncestor) { Get-NormalizedPath -InputPath $StopAtAncestor } else { $null }
  $visited = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

  while ($cur -and $visited.Add($cur)) {
    try {
      $attrs = [System.IO.File]::GetAttributes($cur)
      if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $true
      }
    } catch [System.IO.FileNotFoundException] {
    } catch [System.IO.DirectoryNotFoundException] {
    } catch {
      return $true
    }
    if ($stop -and $cur.Equals($stop, [System.StringComparison]::OrdinalIgnoreCase)) {
      break
    }
    if (Test-IsVolumeRoot -InputPath $cur) {
      break
    }
    $next = Split-Path -Parent $cur
    if (-not $next) { break }
    $cur = Get-NormalizedPath -InputPath $next
  }
  return $false
}

function Find-ReparsePointInsideDir {
  param([string]$RootDir)
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($RootDir)
  while ($stack.Count -gt 0) {
    $current = $stack.Pop()
    $entries = $null
    try {
      $entries = [System.IO.Directory]::EnumerateFileSystemEntries($current)
    } catch {
      return $current
    }
    foreach ($entry in $entries) {
      try {
        $attrs = [System.IO.File]::GetAttributes($entry)
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
          return $entry
        }
        if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
          $stack.Push($entry)
        }
      } catch {
        return $entry
      }
    }
  }
  return $null
}

function Test-IsSystemDirectory {
  param([string]$DirPath)
  $norm = Get-NormalizedPath -InputPath $DirPath
  if (-not $norm) { return $true }
  if (Test-IsVolumeRoot -InputPath $norm) { return $true }
  $systemRoots = @(
    $env:SystemRoot,
    $env:WINDIR,
    $env:ProgramFiles,
    ${env:ProgramFiles(x86)},
    $env:ProgramW6432,
    $env:ProgramData,
    $env:PUBLIC
  )
  foreach ($sysRoot in $systemRoots) {
    if ($sysRoot -and (Test-IsSameOrDescendant -CandidatePath $norm -AncestorDir $sysRoot)) {
      return $true
    }
  }
  return $false
}

function Test-IsOwnedShimFile {
  param([string]$FilePath)
  try {
    $item = Get-Item -LiteralPath $FilePath -Force -ErrorAction Stop
    if ($item.PSIsContainer) { return $false }
    if ($item.Length -gt 65536) { return $false }
    $content = [System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)
    if ($content -match '(?i)(MY_EGO_BROWSER_EXE|MY_EGO_SDK_PATH|MY_EGO_HOME|my-ego-cli\.mjs|launch-my-ego\.mjs|onboard\.mjs|my-ego\.exe)') {
      return $true
    }
    return $false
  } catch {
    return $false
  }
}

function Get-ShortcutInfo {
  param([string]$LnkPath)
  try {
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($LnkPath)
    return [ordered]@{
      targetPath = [string]$sc.TargetPath
      arguments = [string]$sc.Arguments
      workingDirectory = [string]$sc.WorkingDirectory
      description = [string]$sc.Description
    }
  } catch {
    return $null
  }
}

function Test-IsOwnedBrowserShortcut {
  param(
    [string]$LnkPath,
    [string]$CanonicalBinDir,
    [string]$InstallHome
  )
  $info = Get-ShortcutInfo -LnkPath $LnkPath
  if (-not $info) { return $false }
  $targetNorm = Get-NormalizedPath -InputPath $info.targetPath
  $argsText = $info.arguments
  if ($targetNorm) {
    $targetLeaf = [System.IO.Path]::GetFileName($targetNorm).ToLowerInvariant()
    $expectedLaunchCmd = Join-Path $CanonicalBinDir "my-ego-launch.cmd"
    $expectedLaunchSh = Join-Path $CanonicalBinDir "my-ego-launch"
    if (Test-PathsEqual -PathA $targetNorm -PathB $expectedLaunchCmd) { return $true }
    if (Test-PathsEqual -PathA $targetNorm -PathB $expectedLaunchSh) { return $true }
    if ($InstallHome -and (Test-IsSameOrDescendant -CandidatePath $targetNorm -AncestorDir $InstallHome)) {
      if ($targetLeaf -eq "my-ego.exe" -or $targetLeaf -eq "my-ego.cmd" -or $targetLeaf -eq "my-ego-launch.cmd") {
        return $true
      }
    }
    if ($targetLeaf -in @("my-ego-launch.cmd", "my-ego-launch", "my-ego.cmd", "my-ego.exe")) {
      if ($targetNorm -match '(?i)\\my-ego\\') {
        return $true
      }
    }
    if ($targetLeaf -in @("node.exe", "node", "cmd.exe", "wscript.exe")) {
      if ($argsText -match '(?i)(launch-my-ego\.mjs|my-ego-launch\.cmd|my-ego-cli\.mjs)') {
        return $true
      }
    }
  }
  return $false
}

function Test-IsOwnedTrayShortcut {
  param([string]$LnkPath)
  $info = Get-ShortcutInfo -LnkPath $LnkPath
  if (-not $info) { return $false }
  $targetNorm = Get-NormalizedPath -InputPath $info.targetPath
  if (-not $targetNorm) { return $false }
  $targetLeaf = [System.IO.Path]::GetFileName($targetNorm).ToLowerInvariant()
  if ($targetLeaf -in @("powershell.exe", "pwsh.exe")) {
    if ($info.arguments -match '(?i)runtime[\\/]tray-host\.ps1') {
      return $true
    }
  }
  return $false
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$installHome = Get-NormalizedPath -InputPath (Split-Path -Parent $scriptDir)

$localApp = if ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim()) {
  Get-NormalizedPath -InputPath $env:LOCALAPPDATA.Trim()
} elseif ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
  Get-NormalizedPath -InputPath (Join-Path $env:USERPROFILE.Trim() "AppData\Local")
} else {
  $null
}

$userProfileNorm = if ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
  Get-NormalizedPath -InputPath $env:USERPROFILE.Trim()
} else {
  $null
}

$osUserProfile = $null
try {
  $osUpRaw = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile, [Environment+SpecialFolderOption]::DoNotVerify)
  if ($osUpRaw) { $osUserProfile = Get-NormalizedPath -InputPath $osUpRaw }
} catch {}

$profileIsRedirectedForEnv = ($userProfileNorm -and $osUserProfile -and -not (Test-PathsEqual -PathA $userProfileNorm -PathB $osUserProfile))

$appDataNorm = if ($env:APPDATA -and $env:APPDATA.Trim()) {
  Get-NormalizedPath -InputPath $env:APPDATA.Trim()
} else {
  $null
}

$osPrograms = $null
$osDesktop = $null
$osStartup = $null
try {
  $pRaw = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs, [Environment+SpecialFolderOption]::DoNotVerify)
  if ($pRaw) { $osPrograms = Get-NormalizedPath -InputPath $pRaw }
} catch {}
try {
  $dRaw = [Environment]::GetFolderPath([Environment+SpecialFolder]::Desktop, [Environment+SpecialFolderOption]::DoNotVerify)
  if ($dRaw) { $osDesktop = Get-NormalizedPath -InputPath $dRaw }
} catch {}
try {
  $sRaw = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup, [Environment+SpecialFolderOption]::DoNotVerify)
  if ($sRaw) { $osStartup = Get-NormalizedPath -InputPath $sRaw }
} catch {}

# Prefer env-derived Programs/Startup/Desktop when APPDATA/USERPROFILE are redirected
# (keeps isolated tests off real OS folders while preserving redirected OneDrive Desktop on real installs).
$programsDir = if ($appDataNorm) {
  Get-NormalizedPath -InputPath (Join-Path $appDataNorm "Microsoft\Windows\Start Menu\Programs")
} else {
  $osPrograms
}
$startupDir = if ($appDataNorm) {
  Get-NormalizedPath -InputPath (Join-Path $appDataNorm "Microsoft\Windows\Start Menu\Programs\Startup")
} else {
  $osStartup
}
$desktopDir = if ($profileIsRedirectedForEnv) {
  Get-NormalizedPath -InputPath (Join-Path $userProfileNorm "Desktop")
} else {
  if ($osDesktop) { $osDesktop } elseif ($userProfileNorm) { Get-NormalizedPath -InputPath (Join-Path $userProfileNorm "Desktop") } else { $null }
}

$canonicalMyEgoLocalDir = if ($localApp) { Get-NormalizedPath -InputPath (Join-Path $localApp "my-ego") } else { $null }
$canonicalBinDir = if ($canonicalMyEgoLocalDir) { Get-NormalizedPath -InputPath (Join-Path $canonicalMyEgoLocalDir "bin") } else { $null }
$canonicalStartMenuDir = if ($programsDir) { Get-NormalizedPath -InputPath (Join-Path $programsDir "my-ego") } else { $null }
$canonicalUserDataDir = if ($canonicalMyEgoLocalDir) { Get-NormalizedPath -InputPath (Join-Path $canonicalMyEgoLocalDir "UserData") } else { $null }

$hasExternalUserDataOverride = $false
$effectiveUserDataDir = $canonicalUserDataDir
$userDataOverrideInvalid = $false
if ($env:MY_EGO_USER_DATA_DIR -and $env:MY_EGO_USER_DATA_DIR.Trim()) {
  $overrideRaw = $env:MY_EGO_USER_DATA_DIR.Trim()
  $overrideNorm = Get-NormalizedPath -InputPath $overrideRaw
  if (-not $overrideNorm -or (Test-HasDotDotSegment -InputPath $overrideRaw)) {
    $userDataOverrideInvalid = $true
    $effectiveUserDataDir = $overrideRaw
    $hasExternalUserDataOverride = $true
  } else {
    $effectiveUserDataDir = $overrideNorm
    if (-not $canonicalUserDataDir -or -not (Test-PathsEqual -PathA $overrideNorm -PathB $canonicalUserDataDir)) {
      $hasExternalUserDataOverride = $true
    }
  }
}

$removed = New-Object System.Collections.Generic.List[string]
$preserved = New-Object System.Collections.Generic.List[string]
$kept = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]
$errors = New-Object System.Collections.Generic.List[string]

$allowedShimNames = @("my-ego.cmd", "my-ego-launch.cmd", "my-ego-onboard.cmd", "my-ego", "my-ego-launch")
$allowedShortcutNames = @("my-ego Browser.lnk", "my-ego.lnk")
$trayShortcutName = "my-ego Tray.lnk"

# Step 1: Stop running instance (NEVER in --dry-run).
$stopStatus = "skipped-dry-run"
$stopFailed = $false
if (-not $dry) {
  $stopStatus = "not-running"
  if ($installHome) {
    $myEgoCmd = Join-Path $installHome "my-ego.cmd"
    if ((Test-Path -LiteralPath $myEgoCmd -PathType Leaf) -and -not (Test-HasReparsePointInChain -TargetPath $myEgoCmd -StopAtAncestor $installHome)) {
      try {
        $global:LASTEXITCODE = 0
        & $myEgoCmd "stop" *> $null
        if ($LASTEXITCODE -ne 0) {
          $stopFailed = $true
          $stopStatus = "failed"
          [void]$warnings.Add("my-ego.cmd stop returned exit code $LASTEXITCODE")
        } else {
          $stopStatus = "stopped"
        }
      } catch {
        $stopFailed = $true
        $stopStatus = "failed"
        [void]$warnings.Add("Failed to run my-ego.cmd stop: " + $_.Exception.Message)
      }
    }
  }
}

# Step 2: Inspect manifests strictly from canonical locations.
$manifestCandidates = @()
if ($canonicalBinDir) {
  $manifestCandidates += (Join-Path $canonicalBinDir "install-manifest.json")
}
if ($canonicalMyEgoLocalDir) {
  $manifestCandidates += (Join-Path $canonicalMyEgoLocalDir "install-manifest.json")
}

$manifestShimTargets = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
$manifestShortcutTargets = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
$manifestsToRemove = New-Object System.Collections.Generic.List[string]
$validDesktopDirs = New-Object System.Collections.Generic.List[string]
if ($desktopDir -and -not (Test-IsSystemDirectory -DirPath $desktopDir)) {
  [void]$validDesktopDirs.Add($desktopDir)
}

foreach ($mp in $manifestCandidates) {
  if (-not (Test-Path -LiteralPath $mp -PathType Leaf)) { continue }
  if (Test-HasReparsePointInChain -TargetPath $mp -StopAtAncestor $localApp) {
    [void]$errors.Add("refuse-manifest-reparse-point:" + $mp)
    [void]$preserved.Add($mp)
    continue
  }
  $manifestInvalid = $false
  $manifestObj = $null
  try {
    $mpItem = Get-Item -LiteralPath $mp -Force -ErrorAction Stop
    if ($mpItem.Length -gt 262144) {
      throw "Manifest exceeds 256 KiB limit"
    }
    $rawManifest = [System.IO.File]::ReadAllText($mp, [System.Text.Encoding]::UTF8)
    $manifestObj = $rawManifest | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $manifestObj -or $manifestObj -isnot [System.Management.Automation.PSCustomObject]) {
      throw "Manifest must be a JSON object"
    }
  } catch {
    [void]$errors.Add("invalid-manifest:" + $mp + ":" + $_.Exception.Message)
    [void]$preserved.Add($mp)
    continue
  }

  # Validate optional binDir strictly against canonical binDir.
  if ($null -ne $manifestObj.PSObject.Properties["binDir"] -and $null -ne $manifestObj.binDir) {
    if ($manifestObj.binDir -isnot [string]) {
      [void]$errors.Add("invalid-manifest-bindir-type:" + $mp)
      $manifestInvalid = $true
    } else {
      $mb = Get-NormalizedPath -InputPath $manifestObj.binDir
      if (-not $mb -or (Test-HasDotDotSegment -InputPath $manifestObj.binDir) -or -not (Test-PathsEqual -PathA $mb -PathB $canonicalBinDir)) {
        [void]$errors.Add("refuse-manifest-bindir:" + $manifestObj.binDir)
        $manifestInvalid = $true
      }
    }
  }

  # Validate optional startMenuDir strictly against canonical <Programs>\my-ego.
  if ($null -ne $manifestObj.PSObject.Properties["startMenuDir"] -and $null -ne $manifestObj.startMenuDir) {
    if ($manifestObj.startMenuDir -isnot [string]) {
      [void]$errors.Add("invalid-manifest-startmenudir-type:" + $mp)
      $manifestInvalid = $true
    } else {
      $ms = Get-NormalizedPath -InputPath $manifestObj.startMenuDir
      if (-not $ms -or (Test-HasDotDotSegment -InputPath $manifestObj.startMenuDir) -or -not $canonicalStartMenuDir -or -not (Test-PathsEqual -PathA $ms -PathB $canonicalStartMenuDir)) {
        [void]$errors.Add("refuse-manifest-startmenudir:" + $manifestObj.startMenuDir)
        $manifestInvalid = $true
      }
    }
  }

  # Validate optional desktopDir strictly (non-system, non-root, non-profile-root, non-AppData).
  $manifestAllowedDesktops = New-Object System.Collections.Generic.List[string]
  foreach ($vd in $validDesktopDirs) { [void]$manifestAllowedDesktops.Add($vd) }
  if ($null -ne $manifestObj.PSObject.Properties["desktopDir"] -and $null -ne $manifestObj.desktopDir) {
    if ($manifestObj.desktopDir -isnot [string]) {
      [void]$errors.Add("invalid-manifest-desktopdir-type:" + $mp)
      $manifestInvalid = $true
    } else {
      $md = Get-NormalizedPath -InputPath $manifestObj.desktopDir
      $isBadDesktop = (
        (-not $md) -or
        (Test-HasDotDotSegment -InputPath $manifestObj.desktopDir) -or
        (Test-IsVolumeRoot -InputPath $md) -or
        (Test-IsSystemDirectory -DirPath $md) -or
        ($userProfileNorm -and (Test-PathsEqual -PathA $md -PathB $userProfileNorm)) -or
        ($localApp -and (Test-PathsEqual -PathA $md -PathB $localApp)) -or
        ($appDataNorm -and (Test-PathsEqual -PathA $md -PathB $appDataNorm))
      )
      if ($isBadDesktop) {
        [void]$errors.Add("refuse-manifest-desktopdir:" + $manifestObj.desktopDir)
        $manifestInvalid = $true
      } else {
        [void]$manifestAllowedDesktops.Add($md)
      }
    }
  }

  # Validate shims strictly: direct child of canonical binDir + allowlisted literal name.
  if ($null -ne $manifestObj.PSObject.Properties["shims"] -and $null -ne $manifestObj.shims) {
    $shimEntries = @($manifestObj.shims)
    foreach ($se in $shimEntries) {
      if ($se -isnot [string]) {
        [void]$errors.Add("invalid-manifest-shim-entry:" + $mp)
        $manifestInvalid = $true
        continue
      }
      $seNorm = Get-NormalizedPath -InputPath $se
      if (-not $seNorm -or (Test-HasDotDotSegment -InputPath $se)) {
        [void]$errors.Add("refuse-manifest-shim:" + $se)
        $manifestInvalid = $true
        continue
      }
      if (-not $canonicalBinDir -or -not (Test-IsDirectChild -CandidatePath $seNorm -ParentDir $canonicalBinDir)) {
        [void]$errors.Add("refuse-manifest-shim-outside-bin:" + $seNorm)
        $manifestInvalid = $true
        continue
      }
      $leaf = [System.IO.Path]::GetFileName($seNorm).ToLowerInvariant()
      if ($allowedShimNames -notcontains $leaf) {
        [void]$errors.Add("refuse-manifest-shim-name:" + $seNorm)
        $manifestInvalid = $true
        continue
      }
      [void]$manifestShimTargets.Add($seNorm)
    }
  }

  # Validate shortcuts strictly: direct child of allowed Desktop / Start Menu my-ego dir + allowlisted name.
  if ($null -ne $manifestObj.PSObject.Properties["shortcuts"] -and $null -ne $manifestObj.shortcuts) {
    $scEntries = @($manifestObj.shortcuts)
    foreach ($sce in $scEntries) {
      if ($sce -isnot [string]) {
        [void]$errors.Add("invalid-manifest-shortcut-entry:" + $mp)
        $manifestInvalid = $true
        continue
      }
      $sceNorm = Get-NormalizedPath -InputPath $sce
      if (-not $sceNorm -or (Test-HasDotDotSegment -InputPath $sce)) {
        [void]$errors.Add("refuse-manifest-shortcut:" + $sce)
        $manifestInvalid = $true
        continue
      }
      $leaf = [System.IO.Path]::GetFileName($sceNorm)
      $leafMatch = $false
      foreach ($allowedSc in $allowedShortcutNames) {
        if ($leaf.Equals($allowedSc, [System.StringComparison]::OrdinalIgnoreCase)) {
          $leafMatch = $true
          break
        }
      }
      if (-not $leafMatch) {
        [void]$errors.Add("refuse-manifest-shortcut-name:" + $sceNorm)
        $manifestInvalid = $true
        continue
      }
      $inLegitDir = $false
      if ($canonicalStartMenuDir -and (Test-IsDirectChild -CandidatePath $sceNorm -ParentDir $canonicalStartMenuDir)) {
        $inLegitDir = $true
      }
      if (-not $inLegitDir) {
        foreach ($allowedDesk in $manifestAllowedDesktops) {
          if (Test-IsDirectChild -CandidatePath $sceNorm -ParentDir $allowedDesk) {
            $inLegitDir = $true
            break
          }
        }
      }
      if (-not $inLegitDir) {
        [void]$errors.Add("refuse-manifest-shortcut-outside-dir:" + $sceNorm)
        $manifestInvalid = $true
        continue
      }
      [void]$manifestShortcutTargets.Add($sceNorm)
    }
  }

  if (-not $manifestInvalid) {
    [void]$manifestsToRemove.Add($mp)
  } else {
    [void]$preserved.Add($mp)
  }
}

# Step 3: Add standard canonical candidate paths (still verified for ownership & reparse safety).
$candidateShims = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
foreach ($s in $manifestShimTargets) { [void]$candidateShims.Add($s) }
if ($canonicalBinDir) {
  foreach ($sn in $allowedShimNames) {
    $p = Get-NormalizedPath -InputPath (Join-Path $canonicalBinDir $sn)
    if ($p) { [void]$candidateShims.Add($p) }
  }
}

$candidateShortcuts = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
foreach ($sc in $manifestShortcutTargets) { [void]$candidateShortcuts.Add($sc) }
foreach ($vd in $validDesktopDirs) {
  foreach ($scName in $allowedShortcutNames) {
    $p = Get-NormalizedPath -InputPath (Join-Path $vd $scName)
    if ($p) { [void]$candidateShortcuts.Add($p) }
  }
}
if ($canonicalStartMenuDir -and -not (Test-IsSystemDirectory -DirPath $canonicalStartMenuDir)) {
  foreach ($scName in $allowedShortcutNames) {
    $p = Get-NormalizedPath -InputPath (Join-Path $canonicalStartMenuDir $scName)
    if ($p) { [void]$candidateShortcuts.Add($p) }
  }
}

# Remove validated my-ego shims.
foreach ($shimPath in $candidateShims) {
  if (-not (Test-Path -LiteralPath $shimPath -PathType Leaf)) { continue }
  $fromManifest = $manifestShimTargets.Contains($shimPath)
  if (Test-HasReparsePointInChain -TargetPath $shimPath -StopAtAncestor $localApp) {
    if ($fromManifest) {
      [void]$errors.Add("refuse-shim-reparse-point:" + $shimPath)
    } else {
      [void]$warnings.Add("Preserved reparse-point shim: " + $shimPath)
    }
    [void]$preserved.Add($shimPath)
    continue
  }
  if (-not (Test-IsOwnedShimFile -FilePath $shimPath)) {
    [void]$preserved.Add($shimPath)
    if ($fromManifest) {
      [void]$errors.Add("refuse-unowned-shim:" + $shimPath)
    } else {
      [void]$warnings.Add("Preserved unowned file matching shim name: " + $shimPath)
    }
    continue
  }
  if (-not $dry) {
    try {
      Remove-Item -LiteralPath $shimPath -Force -ErrorAction Stop
    } catch {
      [void]$errors.Add("remove-failed:" + $shimPath + ":" + $_.Exception.Message)
      continue
    }
  }
  [void]$removed.Add($shimPath)
}

# Remove validated my-ego browser shortcuts.
foreach ($scPath in $candidateShortcuts) {
  if (-not (Test-Path -LiteralPath $scPath -PathType Leaf)) { continue }
  $fromManifest = $manifestShortcutTargets.Contains($scPath)
  $stopAnc = if ($canonicalStartMenuDir -and (Test-IsDirectChild -CandidatePath $scPath -ParentDir $canonicalStartMenuDir)) { $programsDir } else { "" }
  if (Test-HasReparsePointInChain -TargetPath $scPath -StopAtAncestor $stopAnc) {
    if ($fromManifest) {
      [void]$errors.Add("refuse-shortcut-reparse-point:" + $scPath)
    } else {
      [void]$warnings.Add("Preserved reparse-point shortcut: " + $scPath)
    }
    [void]$preserved.Add($scPath)
    continue
  }
  if (-not (Test-IsOwnedBrowserShortcut -LnkPath $scPath -CanonicalBinDir $canonicalBinDir -InstallHome $installHome)) {
    [void]$preserved.Add($scPath)
    if ($fromManifest) {
      [void]$errors.Add("refuse-unowned-shortcut:" + $scPath)
    } else {
      [void]$warnings.Add("Preserved unowned shortcut matching my-ego name: " + $scPath)
    }
    continue
  }
  if (-not $dry) {
    try {
      Remove-Item -LiteralPath $scPath -Force -ErrorAction Stop
    } catch {
      [void]$errors.Add("remove-failed:" + $scPath + ":" + $_.Exception.Message)
      continue
    }
  }
  [void]$removed.Add($scPath)
}

# Remove validated tray autostart shortcut (in the same single PS shell).
if ($startupDir -and -not (Test-IsSystemDirectory -DirPath $startupDir)) {
  $trayShortcutPath = Get-NormalizedPath -InputPath (Join-Path $startupDir $trayShortcutName)
  if ($trayShortcutPath -and (Test-Path -LiteralPath $trayShortcutPath -PathType Leaf)) {
    if (Test-HasReparsePointInChain -TargetPath $trayShortcutPath -StopAtAncestor $appDataNorm) {
      [void]$warnings.Add("Preserved reparse-point tray autostart shortcut: " + $trayShortcutPath)
      [void]$preserved.Add($trayShortcutPath)
    } elseif (-not (Test-IsOwnedTrayShortcut -LnkPath $trayShortcutPath)) {
      [void]$warnings.Add("Preserved unowned tray shortcut: " + $trayShortcutPath)
      [void]$preserved.Add($trayShortcutPath)
    } else {
      if (-not $dry) {
        try {
          Remove-Item -LiteralPath $trayShortcutPath -Force -ErrorAction Stop
          [void]$removed.Add($trayShortcutPath)
        } catch {
          [void]$errors.Add("remove-failed:" + $trayShortcutPath + ":" + $_.Exception.Message)
        }
      } else {
        [void]$removed.Add($trayShortcutPath)
      }
    }
  }
}

# Remove valid manifests after processing their entries.
foreach ($mp in $manifestsToRemove) {
  if (-not (Test-Path -LiteralPath $mp -PathType Leaf)) { continue }
  if (-not $dry) {
    try {
      Remove-Item -LiteralPath $mp -Force -ErrorAction Stop
    } catch {
      [void]$errors.Add("remove-failed:" + $mp + ":" + $_.Exception.Message)
      continue
    }
  }
  [void]$removed.Add($mp)
}

# Step 4: Handle --purge-data strictly for exact canonical %LOCALAPPDATA%\my-ego\UserData.
$dataRemoved = $false
$dataPreservedReason = "preserved-default"

function Test-BrowserOrProfileInUse {
  param(
    [string]$ProfileDir,
    [string]$InstallRoot
  )
  $reasons = New-Object System.Collections.Generic.List[string]
  # Check running processes via CIM (fail safe if unavailable).
  try {
    $procs = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop
    foreach ($proc in $procs) {
      $exePath = [string]$proc.ExecutablePath
      $cmdLine = [string]$proc.CommandLine
      $name = [string]$proc.Name
      if ($InstallRoot -and $exePath) {
        $exeNorm = Get-NormalizedPath -InputPath $exePath
        if ($exeNorm -and (Test-IsSameOrDescendant -CandidatePath $exeNorm -AncestorDir $InstallRoot)) {
          if ($name -notmatch '^(?i)(powershell|pwsh|cmd)\.exe$') {
            [void]$reasons.Add("running-process:" + $proc.ProcessId + ":" + $name)
          }
        }
      }
      if ($ProfileDir -and $cmdLine -and $cmdLine.IndexOf($ProfileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        if ($name -match '(?i)(chrome|content_shell|my-ego|node)') {
          [void]$reasons.Add("process-using-userdata:" + $proc.ProcessId + ":" + $name)
        }
      }
    }
  } catch {
    [void]$reasons.Add("process-check-failed:" + $_.Exception.Message)
  }

  # Check Chromium lockfile exclusively (fail safe if held open).
  if ($ProfileDir -and (Test-Path -LiteralPath $ProfileDir -PathType Container)) {
    $lockCandidates = @(
      (Join-Path $ProfileDir "lockfile"),
      (Join-Path $ProfileDir "Default\lockfile")
    )
    foreach ($lf in $lockCandidates) {
      if (Test-Path -LiteralPath $lf -PathType Leaf) {
        $stream = $null
        try {
          $stream = [System.IO.File]::Open($lf, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        } catch [System.IO.IOException] {
          [void]$reasons.Add("lockfile-in-use:" + $lf)
        } catch {
          [void]$reasons.Add("lockfile-check-failed:" + $lf)
        } finally {
          if ($stream) { $stream.Dispose() }
        }
      }
    }
  }
  return $reasons.ToArray()
}

if ($purge) {
  if ($userDataOverrideInvalid) {
    $dataPreservedReason = "invalid-external-user-data-dir"
    [void]$errors.Add("refuse-purge-external:invalid MY_EGO_USER_DATA_DIR '$effectiveUserDataDir'; only canonical '$canonicalUserDataDir' can be purged")
    if ($effectiveUserDataDir) { [void]$preserved.Add($effectiveUserDataDir) }
  } elseif ($hasExternalUserDataOverride) {
    $dataPreservedReason = "external-user-data-dir"
    [void]$errors.Add("refuse-purge-external:External MY_EGO_USER_DATA_DIR '$effectiveUserDataDir' is outside canonical '%LOCALAPPDATA%\my-ego\UserData' ('$canonicalUserDataDir') and was preserved for safety")
    [void]$preserved.Add($effectiveUserDataDir)
  } elseif (-not $canonicalUserDataDir -or -not $localApp) {
    $dataPreservedReason = "cannot-resolve-canonical-userdata"
    [void]$errors.Add("refuse-purge:Unable to resolve canonical %LOCALAPPDATA%\my-ego\UserData")
  } elseif (
    (Test-IsVolumeRoot -InputPath $canonicalUserDataDir) -or
    (Test-IsSystemDirectory -DirPath $canonicalUserDataDir) -or
    ($userProfileNorm -and (Test-PathsEqual -PathA $canonicalUserDataDir -PathB $userProfileNorm)) -or
    (Test-PathsEqual -PathA $canonicalUserDataDir -PathB $localApp)
  ) {
    $dataPreservedReason = "unsafe-canonical-target"
    [void]$errors.Add("refuse-purge:" + $canonicalUserDataDir)
    [void]$preserved.Add($canonicalUserDataDir)
  } elseif (-not (Test-Path -LiteralPath $canonicalUserDataDir)) {
    $dataPreservedReason = "not-present"
  } elseif (-not (Test-Path -LiteralPath $canonicalUserDataDir -PathType Container)) {
    $dataPreservedReason = "not-a-directory"
    [void]$errors.Add("refuse-purge-not-directory:" + $canonicalUserDataDir)
    [void]$preserved.Add($canonicalUserDataDir)
  } elseif (Test-HasReparsePointInChain -TargetPath $canonicalUserDataDir) {
    $dataPreservedReason = "reparse-point-refused"
    [void]$errors.Add("refuse-purge-reparse-point:" + $canonicalUserDataDir)
    [void]$preserved.Add($canonicalUserDataDir)
  } else {
    $innerReparse = Find-ReparsePointInsideDir -RootDir $canonicalUserDataDir
    if ($innerReparse) {
      $dataPreservedReason = "reparse-point-refused"
      [void]$errors.Add("refuse-purge-reparse-point-child:" + $innerReparse)
      [void]$preserved.Add($canonicalUserDataDir)
    } else {
      $inUseReasons = @(Test-BrowserOrProfileInUse -ProfileDir $canonicalUserDataDir -InstallRoot $installHome)
      if ($stopFailed) {
        $dataPreservedReason = "browser-stop-failed"
        [void]$errors.Add("refuse-purge-stop-failed:" + $canonicalUserDataDir)
        [void]$preserved.Add($canonicalUserDataDir)
      } elseif ($inUseReasons.Count -gt 0) {
        $dataPreservedReason = "browser-running-or-in-use"
        [void]$errors.Add("refuse-purge-in-use:" + ($inUseReasons -join ";"))
        [void]$preserved.Add($canonicalUserDataDir)
      } else {
        if ($dry) {
          $dataPreservedReason = "would-purge"
          [void]$removed.Add($canonicalUserDataDir)
        } else {
          try {
            Remove-Item -LiteralPath $canonicalUserDataDir -Recurse -Force -ErrorAction Stop
            if (Test-Path -LiteralPath $canonicalUserDataDir) {
              throw "Directory still exists after removal"
            }
            $dataRemoved = $true
            $dataPreservedReason = $null
            [void]$removed.Add($canonicalUserDataDir)
          } catch {
            $dataPreservedReason = "remove-failed"
            [void]$errors.Add("purge-failed:" + $canonicalUserDataDir + ":" + $_.Exception.Message)
            [void]$preserved.Add($canonicalUserDataDir)
          }
        }
      }
    }
  }
}

# Step 5: Prune strictly canonical empty directories (never arbitrary dirs or system dirs).
$pruneDirs = @()
if ($canonicalStartMenuDir -and -not (Test-IsSystemDirectory -DirPath $canonicalStartMenuDir)) {
  $pruneDirs += $canonicalStartMenuDir
}
if ($canonicalBinDir -and -not (Test-IsSystemDirectory -DirPath $canonicalBinDir)) {
  $pruneDirs += $canonicalBinDir
}
if ($canonicalMyEgoLocalDir -and -not (Test-IsSystemDirectory -DirPath $canonicalMyEgoLocalDir)) {
  $pruneDirs += $canonicalMyEgoLocalDir
}

foreach ($d in $pruneDirs) {
  if (-not (Test-Path -LiteralPath $d -PathType Container)) { continue }
  if (Test-HasReparsePointInChain -TargetPath $d) {
    [void]$kept.Add($d)
    [void]$warnings.Add("Kept reparse-point directory: " + $d)
    continue
  }
  $remaining = @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)
  if ($remaining.Count -eq 0) {
    if (-not $dry) {
      try {
        Remove-Item -LiteralPath $d -Force -ErrorAction Stop
        [void]$removed.Add($d)
      } catch {
        [void]$errors.Add("prune-failed:" + $d + ":" + $_.Exception.Message)
      }
    } else {
      [void]$removed.Add($d)
    }
  } else {
    [void]$kept.Add($d)
  }
}

$resultObj = [ordered]@{
  ok = ($errors.Count -eq 0)
  dryRun = $dry
  purgeData = $purge
  dataRemoved = $dataRemoved
  dataPreservedReason = $dataPreservedReason
  userDataDir = $effectiveUserDataDir
  canonicalUserDataDir = $canonicalUserDataDir
  stopStatus = $stopStatus
  removed = $removed.ToArray()
  preserved = $preserved.ToArray()
  keptNonEmptyDirs = $kept.ToArray()
  warnings = $warnings.ToArray()
  errors = $errors.ToArray()
}

$exitCode = if ($errors.Count -gt 0) { 1 } else { 0 }
Write-UninstallResult -Payload $resultObj -ExitCode $exitCode
