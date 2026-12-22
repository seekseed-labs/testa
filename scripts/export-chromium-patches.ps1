<#
.SYNOPSIS
  Exports modified and newly added Chromium integration files into reproducible,
  numbered UTF-8 .patch files in the repository's `patches/` directory.

.DESCRIPTION
  Groups Chromium changes into the 4 recognized numbered patches while excluding
  the symlinked/junctioned `ego_native/` directory (already tracked in `my-ego`).
  Untracked files inside the Chromium checkout (such as
  `ego_chrome_extra_parts.{h,cc}`) are included via a temporary GIT_INDEX_FILE
  copy (`git add -N`) without touching the checkout's real git index.

  Chromium source resolution order:
    1. `-ChromiumSrc` parameter
    2. `MY_EGO_CHROMIUM_SRC` environment variable
    3. Sibling fallback: `<repo-grandparent>/chromium/src`

  All patches are exported into a temporary staging directory and verified with
  `git apply --reverse --check` before any existing patch file in `-PatchesDir`
  is replaced or removed. Unrecognized modified paths are refused with an error.
#>

[CmdletBinding()]
param(
  [string]$ChromiumSrc = "",
  [string]$PatchesDir = "",
  [switch]$VerifyReverseCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-FullNormalizedPath {
  param(
    [Parameter(Mandatory = $true)][string]$Value,
    [Parameter(Mandatory = $true)][string]$Label
  )
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "Invalid $Label path: value is empty or whitespace."
  }
  foreach ($ch in [System.IO.Path]::GetInvalidPathChars()) {
    if ($Value.IndexOf($ch) -ge 0) {
      throw "Invalid $Label path '$Value': contains illegal path character."
    }
  }
  return [System.IO.Path]::GetFullPath($Value)
}

function Normalize-ComparePath {
  param([Parameter(Mandatory = $true)][string]$PathValue)
  if ($PathValue.StartsWith("\\?\")) {
    $PathValue = $PathValue.Substring(4)
  }
  return ([System.IO.Path]::GetFullPath($PathValue)).TrimEnd('\', '/').ToLowerInvariant()
}

function Test-IsStrictlyInsideDir {
  param(
    [Parameter(Mandatory = $true)][string]$CandidatePath,
    [Parameter(Mandatory = $true)][string]$BaseDir
  )
  $cand = Normalize-ComparePath -PathValue $CandidatePath
  $base = Normalize-ComparePath -PathValue $BaseDir
  $sep = [System.IO.Path]::DirectorySeparatorChar
  return $cand.StartsWith($base + $sep)
}

function Test-IsEgoNativePath {
  param([Parameter(Mandatory = $true)][string]$NormalizedRelPath)
  return (
    $NormalizedRelPath.Equals("ego_native", [System.StringComparison]::OrdinalIgnoreCase) -or
    $NormalizedRelPath.Equals("ego_native/", [System.StringComparison]::OrdinalIgnoreCase) -or
    $NormalizedRelPath.StartsWith("ego_native/", [System.StringComparison]::OrdinalIgnoreCase)
  )
}

function Assert-ContainedRelPath {
  param(
    [Parameter(Mandatory = $true)][string]$RelPath,
    [Parameter(Mandatory = $true)][string]$RootDir
  )
  if ([string]::IsNullOrWhiteSpace($RelPath)) {
    throw "Refusing empty path reported by git status."
  }
  if ([System.IO.Path]::IsPathRooted($RelPath) -or $RelPath -match '^[A-Za-z]:') {
    throw "Refusing absolute/rooted path outside Chromium checkout: '$RelPath'"
  }
  $segments = $RelPath -split '/'
  foreach ($seg in $segments) {
    if ($seg -eq "..") {
      throw "Refusing path containing parent traversal ('..'): '$RelPath'"
    }
  }
  $candidate = Join-Path $RootDir ($RelPath.Replace('/', [System.IO.Path]::DirectorySeparatorChar))
  $fullCandidate = [System.IO.Path]::GetFullPath($candidate)
  if (-not (Test-IsStrictlyInsideDir -CandidatePath $fullCandidate -BaseDir $RootDir)) {
    throw "Refusing path escaping Chromium checkout '$RootDir': '$RelPath'"
  }
}

$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$repoRoot = Split-Path -Parent $scriptDir

if ([string]::IsNullOrWhiteSpace($ChromiumSrc)) {
  if (-not [string]::IsNullOrWhiteSpace($env:MY_EGO_CHROMIUM_SRC)) {
    $ChromiumSrc = $env:MY_EGO_CHROMIUM_SRC
  } else {
    $repoParent = Split-Path -Parent $repoRoot
    $repoGrandParent = if ($repoParent) { Split-Path -Parent $repoParent } else { "" }
    if ($repoGrandParent) {
      $ChromiumSrc = Join-Path $repoGrandParent "chromium\src"
    }
  }
}

if ([string]::IsNullOrWhiteSpace($ChromiumSrc)) {
  throw "Chromium source path is not specified. Pass -ChromiumSrc <path> or set MY_EGO_CHROMIUM_SRC."
}
$ChromiumSrc = Resolve-FullNormalizedPath -Value $ChromiumSrc -Label "ChromiumSrc"

if ([string]::IsNullOrWhiteSpace($PatchesDir)) {
  $PatchesDir = Join-Path $repoRoot "patches"
}
$PatchesDir = Resolve-FullNormalizedPath -Value $PatchesDir -Label "PatchesDir"

if (-not (Test-Path -LiteralPath (Join-Path $ChromiumSrc ".git"))) {
  throw "Chromium git repository not found at '$ChromiumSrc'. Pass -ChromiumSrc <path> or set MY_EGO_CHROMIUM_SRC."
}

# Collect modified and untracked files in ChromiumSrc, excluding junctioned ego_native/.
$statusLines = @(& git -c core.quotepath=false -C $ChromiumSrc status --porcelain --untracked-files=all)
if ($LASTEXITCODE -ne 0) {
  throw "git status failed in '$ChromiumSrc' (exit $LASTEXITCODE)"
}

$changedPathSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
$untrackedPaths = New-Object System.Collections.Generic.List[string]

# A public Chromium checkout can omit optional DEPS gitlinks. Git sometimes
# reports these absent submodule directories as unstaged deletions after an
# index refresh. Ignore only those entries, never deleted source files or
# staged submodule revisions.
$absentLinks = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
if ($statusLines -cmatch '^ D ') {
  $removed = @(& git -c core.quotepath=false -C $ChromiumSrc diff --raw --diff-filter=D)
  if ($LASTEXITCODE -ne 0) { throw "Failed to inspect omitted Chromium dependencies" }
  foreach ($item in $removed) {
    if ($item -cmatch '^:160000 000000 [0-9a-f]+ 0+ D\t(.+)$') {
      [void]$absentLinks.Add($matches[1])
    }
  }
}

foreach ($rawLine in $statusLines) {
  $line = [string]$rawLine
  if ([string]::IsNullOrWhiteSpace($line) -or $line.Length -lt 4) { continue }
  $xy = $line.Substring(0, 2)
  $relRaw = $line.Substring(3).Trim()
  if ($xy -ceq " D" -and $absentLinks.Contains($relRaw)) { continue }

  $parts = if ($relRaw -match ' -> ') { @($relRaw -split ' -> ', 2) } else { @($relRaw) }
  foreach ($part in $parts) {
    $normPath = $part.Trim().Trim('"').Replace('\', '/')
    if (Test-IsEgoNativePath -NormalizedRelPath $normPath) {
      continue
    }
    Assert-ContainedRelPath -RelPath $normPath -RootDir $ChromiumSrc
    [void]$changedPathSet.Add($normPath)
    if ($xy -eq "??") {
      $untrackedPaths.Add($normPath)
    }
  }
}

$changedPaths = @($changedPathSet | Sort-Object)
if ($changedPaths.Count -eq 0) {
  Write-Host "[export-chromium-patches] No Chromium changes outside ego_native/."
  exit 0
}

$groups = @(
  [ordered]@{
    File = "0001-chrome-browser-ego-host.patch"
    Scope = "chrome/browser/{BUILD.gn, chrome_browser_main.cc, ego_chrome_extra_parts.{h,cc}, infobars/confirm_infobar_creation_allowlist.h, ui/profiles/profile_error_dialog.cc}"
    Predicate = {
      param($p)
      $p -in @(
        "chrome/browser/BUILD.gn",
        "chrome/browser/chrome_browser_main.cc",
        "chrome/browser/ego_chrome_extra_parts.h",
        "chrome/browser/ego_chrome_extra_parts.cc",
        "chrome/browser/infobars/confirm_infobar_creation_allowlist.h",
        "chrome/browser/ui/profiles/profile_error_dialog.cc"
      )
    }
  },
  [ordered]@{
    File = "0002-chrome-permission-choosers.patch"
    Scope = "chrome/browser/{bluetooth,hid,serial,usb,media/webrtc}/**"
    Predicate = {
      param($p)
      $p.StartsWith("chrome/browser/bluetooth/") -or
      $p.StartsWith("chrome/browser/hid/") -or
      $p.StartsWith("chrome/browser/serial/") -or
      $p.StartsWith("chrome/browser/usb/") -or
      $p.StartsWith("chrome/browser/media/webrtc/")
    }
  },
  [ordered]@{
    File = "0003-content-shell-and-ax-combiner.patch"
    Scope = "content/shell/**, third_party/blink/renderer/modules/accessibility/ax_object.cc, ui/accessibility/**"
    Predicate = {
      param($p)
      $p.StartsWith("content/shell/") -or
      $p -eq "third_party/blink/renderer/modules/accessibility/ax_object.cc" -or
      $p.StartsWith("ui/accessibility/")
    }
  },
  [ordered]@{
    File = "0004-sandbox-and-branding.patch"
    Scope = "net/base/network_change_notifier_win.cc, sandbox/**, components/embedder_support/**"
    Predicate = {
      param($p)
      $p -eq "net/base/network_change_notifier_win.cc" -or
      $p.StartsWith("sandbox/") -or
      $p.StartsWith("components/embedder_support/")
    }
  }
)

# Classify all changed paths before touching any patch files or staging dirs.
$assigned = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
$groupPlans = New-Object System.Collections.Generic.List[object]

foreach ($group in $groups) {
  $matched = @($changedPaths | Where-Object {
    (-not $assigned.Contains($_)) -and (& $group.Predicate $_)
  } | Sort-Object -Unique)

  if ($matched.Count -eq 0) { continue }
  foreach ($m in $matched) { [void]$assigned.Add($m) }
  $groupPlans.Add([pscustomobject]@{
    File    = $group.File
    Matched = $matched
  })
}

$unrecognized = @($changedPaths | Where-Object { -not $assigned.Contains($_) } | Sort-Object -Unique)
if ($unrecognized.Count -gt 0) {
  $unrecognizedList = ($unrecognized | ForEach-Object { "  - $_" }) -join [Environment]::NewLine
  $scopeList = ($groups | ForEach-Object { "  - $($_.File): $($_.Scope)" }) -join [Environment]::NewLine
  throw (
    "Refusing to export: unrecognized modified/untracked path(s) in '$ChromiumSrc' do not belong to any of the 4 recognized patch groups." +
    [Environment]::NewLine + "Unrecognized paths:" + [Environment]::NewLine + $unrecognizedList +
    [Environment]::NewLine + "Recognized patch groups:" + [Environment]::NewLine + $scopeList +
    [Environment]::NewLine + "Existing patches in '$PatchesDir' were left untouched."
  )
}

# Locate real git index (supports standard repos and worktrees).
$rawIndexPath = (& git -C $ChromiumSrc rev-parse --git-path index)
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace([string]$rawIndexPath)) {
  throw "Failed to resolve git index path in '$ChromiumSrc' (exit $LASTEXITCODE)."
}
$realIndex = ([string]$rawIndexPath).Trim()
if (-not [System.IO.Path]::IsPathRooted($realIndex)) {
  $realIndex = Join-Path $ChromiumSrc $realIndex
}
$realIndex = [System.IO.Path]::GetFullPath($realIndex)
if (-not (Test-Path -LiteralPath $realIndex -PathType Leaf)) {
  throw "Git index file not found at '$realIndex'."
}

$tempRoot = [System.IO.Path]::GetTempPath()
$runId = [System.Guid]::NewGuid().ToString("N")
$tempIndex = Join-Path $tempRoot ("my-ego-git-index-" + $runId)
$stageDir = Join-Path $tempRoot ("my-ego-patches-stage-" + $runId)

Copy-Item -LiteralPath $realIndex -Destination $tempIndex -Force
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
$prevGitIndex = $env:GIT_INDEX_FILE

# Always run reverse check before replacing previous patches; -VerifyReverseCheck is retained for compatibility.
$runReverseCheck = $true
$null = $VerifyReverseCheck

try {
  $env:GIT_INDEX_FILE = $tempIndex

  if ($untrackedPaths.Count -gt 0) {
    $addArgs = @("-C", $ChromiumSrc, "add", "-N", "--") + $untrackedPaths.ToArray()
    & git @addArgs
    if ($LASTEXITCODE -ne 0) {
      throw "git add -N failed on untracked Chromium files (exit $LASTEXITCODE)"
    }
  }

  $staged = New-Object System.Collections.Generic.List[object]

  foreach ($plan in $groupPlans) {
    $stagePath = Join-Path $stageDir $plan.File
    $diffArgs = @("-C", $ChromiumSrc, "diff", "--binary", "--full-index", "--output=$stagePath", "HEAD", "--") + $plan.Matched
    & git @diffArgs
    if ($LASTEXITCODE -ne 0) {
      throw "git diff failed for $($plan.File) (exit $LASTEXITCODE). Existing patches in '$PatchesDir' were left untouched."
    }

    if ($runReverseCheck) {
      & git -C $ChromiumSrc apply --reverse --check -- $stagePath
      if ($LASTEXITCODE -ne 0) {
        throw "git apply --reverse --check failed for $($plan.File) (exit $LASTEXITCODE). Existing patches in '$PatchesDir' were left untouched."
      }
    }

    $item = Get-Item -LiteralPath $stagePath
    $staged.Add([pscustomobject]@{
      Patch     = $plan.File
      StagePath = $stagePath
      Files     = $plan.Matched.Count
      Bytes     = $item.Length
    })
  }

  # All exports and reverse checks succeeded; now commit staged patches into PatchesDir.
  New-Item -ItemType Directory -Force -Path $PatchesDir | Out-Null
  $newNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

  foreach ($entry in $staged) {
    $destPath = Join-Path $PatchesDir $entry.Patch
    if (-not (Test-IsStrictlyInsideDir -CandidatePath $destPath -BaseDir $PatchesDir)) {
      throw "Refusing to write patch outside PatchesDir '$PatchesDir': '$destPath'"
    }
    Copy-Item -LiteralPath $entry.StagePath -Destination $destPath -Force
    [void]$newNames.Add($entry.Patch)
  }

  # Remove obsolete numbered root *.patch files not present in this export (preserve patches/chromium/*.md etc.).
  $existingPatches = @(Get-ChildItem -LiteralPath $PatchesDir -Filter "*.patch" -File)
  foreach ($oldFile in $existingPatches) {
    if ($oldFile.Name -notmatch '^\d{4}-.+\.patch$') { continue }
    if ($newNames.Contains($oldFile.Name)) { continue }
    if ($oldFile.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
    if ((Normalize-ComparePath -PathValue $oldFile.DirectoryName) -ne (Normalize-ComparePath -PathValue $PatchesDir)) { continue }
    Remove-Item -LiteralPath $oldFile.FullName -Force
  }

  foreach ($entry in $staged) {
    Write-Host ("[export-chromium-patches] OK: {0} ({1} files, {2:N0} bytes)" -f $entry.Patch, $entry.Files, $entry.Bytes)
  }
} finally {
  if ($null -eq $prevGitIndex) {
    Remove-Item -LiteralPath "Env:GIT_INDEX_FILE" -ErrorAction SilentlyContinue
  } else {
    $env:GIT_INDEX_FILE = $prevGitIndex
  }
  if (Test-Path -LiteralPath $tempIndex -PathType Leaf) {
    Remove-Item -LiteralPath $tempIndex -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $stageDir -PathType Container) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
