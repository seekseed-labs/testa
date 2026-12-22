# Standalone Portable Packager (`scripts/package-portable.ps1`) for `my-ego`.
#
# Packages the Chromium release directory, `runtime\` (including `local-paths.mjs`,
# UI view modules, and standalone `uninstall.ps1`), `extensions\chrome-sync-bridge\`,
# `my-ego.exe`, first-party `docs\`, bundled `ego-browser` SDK + MIT license (when
# available), optional bundled `node\node.exe` + Node license, `README.md`,
# `QUICKSTART.txt`, `THIRD_PARTY_NOTICES.txt`, `my-ego.cmd`, `install.cmd`, and
# static `uninstall.cmd` wrapper into a standalone portable ZIP archive.
#
# Guarantees:
# - Zero dependency on local Chromium source checkouts or external workspace paths
# - Zero build clutter (`.pdb`, `.obj`, `.lib`, `.ninja`, build host tools, etc.)
# - Zero runtime test artifacts (`*.test.mjs`, `mock-browser-server.mjs`)
# - Zero local profile / state / secret files (`UserData`, `Cookies`, tokens, etc.)
# - Supports `-Check` / `-DryRun` and `-Json` for automated verification.

param(
  [string]$SourceRoot = "",
  [string]$OutputZip = "",
  [string]$ReleaseDir = "",
  [string]$SdkOutDir = "",
  [string]$SdkLicensePath = "",
  [string]$NodeExe = "",
  [string]$NodeLicensePath = "",
  [switch]$Check,
  [switch]$DryRun,
  [switch]$Json,
  [switch]$SkipSdkBundle
)

$ErrorActionPreference = "Stop"

if (-not $SourceRoot) {
  $SourceRoot = Split-Path -Parent $PSScriptRoot
}
$SourceRoot = [System.IO.Path]::GetFullPath($SourceRoot)

if (-not $OutputZip) {
  $OutputZip = Join-Path $SourceRoot "dist\my-ego-win64-portable.zip"
}
$OutputZip = [System.IO.Path]::GetFullPath($OutputZip)
if ([IO.Path]::GetExtension($OutputZip) -ne ".zip") { throw "OutputZip must name a .zip archive" }

$isDry = [bool]($Check -or $DryRun)

if ($ReleaseDir) {
  $releaseDir = [System.IO.Path]::GetFullPath($ReleaseDir)
} else {
  $releaseDir = Join-Path $SourceRoot "dist\release"
}

$runtimeDir = Join-Path $SourceRoot "runtime"
$extDir = Join-Path $SourceRoot "extensions\chrome-sync-bridge"
$docsDir = Join-Path $SourceRoot "docs"

$cliExeInOut = Join-Path $SourceRoot "out\my-ego.exe"
$cliExeInRoot = Join-Path $SourceRoot "my-ego.exe"
$cliExe = $null
if (Test-Path -LiteralPath $cliExeInOut) {
  $cliExe = $cliExeInOut
} elseif (Test-Path -LiteralPath $cliExeInRoot) {
  $cliExe = $cliExeInRoot
}

$requiredPaths = @(
  (Join-Path $SourceRoot "LICENSE"),
  (Join-Path $releaseDir "chrome.exe"),
  (Join-Path $releaseDir "chrome.dll"),
  (Join-Path $releaseDir "icudtl.dat"),
  (Join-Path $releaseDir "locales"),
  (Join-Path $runtimeDir "onboard.mjs"),
  (Join-Path $runtimeDir "onboard-ui.mjs"),
  (Join-Path $runtimeDir "dashboard-ui.mjs"),
  (Join-Path $runtimeDir "control-view.mjs"),
  (Join-Path $runtimeDir "setup-view.mjs"),
  (Join-Path $runtimeDir "ui-shared.mjs"),
  (Join-Path $runtimeDir "local-paths.mjs"),
  (Join-Path $runtimeDir "tray-host.ps1"),
  (Join-Path $runtimeDir "uninstall.ps1"),
  (Join-Path $runtimeDir "launch-my-ego.mjs"),
  (Join-Path $runtimeDir "daemon.mjs"),
  (Join-Path $runtimeDir "daemon-worker.mjs"),
  (Join-Path $runtimeDir "my-ego-cli.mjs"),
  (Join-Path $runtimeDir "ego-shim.mjs"),
  (Join-Path $runtimeDir "frame-pointer.mjs"),
  (Join-Path $runtimeDir "page-find.mjs"),
  (Join-Path $runtimeDir "protocol.mjs"),
  (Join-Path $runtimeDir "profile-sync.mjs"),
  (Join-Path $extDir "manifest.json"),
  (Join-Path $extDir "popup.html"),
  (Join-Path $extDir "popup.js")
)

$missing = @()
foreach ($req in $requiredPaths) {
  if (-not (Test-Path -LiteralPath $req)) {
    $missing += $req
  }
}
if (-not $cliExe) {
  $missing += $cliExeInOut
}

# Resolve bundled SDK directory and its MIT license file.
if ($SdkOutDir) {
  $resolvedSdkOutDir = [System.IO.Path]::GetFullPath($SdkOutDir)
} else {
  $resolvedSdkOutDir = [System.IO.Path]::GetFullPath((Join-Path $SourceRoot "..\ego-lite\package\ego-browser\dist\out"))
}
$hasSdkBundle = (-not $SkipSdkBundle) -and (Test-Path -LiteralPath (Join-Path $resolvedSdkOutDir "index.js") -PathType Leaf)
if (-not $SkipSdkBundle -and $SdkOutDir -and -not $hasSdkBundle) {
  $missing += Join-Path $resolvedSdkOutDir "index.js"
}

$resolvedSdkLicense = $null
if ($hasSdkBundle) {
  $licenseCandidates = @()
  if ($SdkLicensePath) {
    $licenseCandidates += [System.IO.Path]::GetFullPath($SdkLicensePath)
  } else {
    $licenseCandidates += [System.IO.Path]::GetFullPath((Join-Path $resolvedSdkOutDir "..\..\..\..\LICENSE"))
    $licenseCandidates += [System.IO.Path]::GetFullPath((Join-Path $resolvedSdkOutDir "..\..\LICENSE"))
    $licenseCandidates += [System.IO.Path]::GetFullPath((Join-Path $resolvedSdkOutDir "..\LICENSE"))
    $licenseCandidates += [System.IO.Path]::GetFullPath((Join-Path $resolvedSdkOutDir "LICENSE"))
  }
  foreach ($cand in $licenseCandidates) {
    if (Test-Path -LiteralPath $cand -PathType Leaf) {
      $resolvedSdkLicense = $cand
      break
    }
  }
  if (-not $resolvedSdkLicense) {
    if ($SdkLicensePath) { $missing += [System.IO.Path]::GetFullPath($SdkLicensePath) }
    else { $missing += "SDK LICENSE (use -SdkLicensePath)" }
  }
}

# Resolve optional bundled Node.js executable and its LICENSE file.
$hasBundledNode = $false
$resolvedNodeExe = $null
$resolvedNodeLicense = $null
if ($NodeExe) {
  $resolvedNodeExe = [System.IO.Path]::GetFullPath($NodeExe)
  if (-not (Test-Path -LiteralPath $resolvedNodeExe -PathType Leaf)) {
    $missing += $resolvedNodeExe
  } else {
    $hasBundledNode = $true
    $nodeCandidates = @()
    if ($NodeLicensePath) {
      $nodeCandidates += [System.IO.Path]::GetFullPath($NodeLicensePath)
    } else {
      $nodeDir = Split-Path -Parent $resolvedNodeExe
      $nodeCandidates += (Join-Path $nodeDir "LICENSE")
      $nodeCandidates += (Join-Path $nodeDir "LICENSE.txt")
    }
    foreach ($nc in $nodeCandidates) {
      if (Test-Path -LiteralPath $nc -PathType Leaf) {
        $resolvedNodeLicense = $nc
        break
      }
    }
    if (-not $resolvedNodeLicense) {
      $expectedLic = $(if ($NodeLicensePath) { [System.IO.Path]::GetFullPath($NodeLicensePath) } else { Join-Path (Split-Path -Parent $resolvedNodeExe) "LICENSE" })
      $missing += $expectedLic
    }
  }
}

# Build clutter & dev tool exclusion lists.
$forbiddenExtensions = @(
  ".pdb", ".obj", ".lib", ".ninja", ".exp", ".ilk",
  ".rsp", ".d", ".stamp", ".tlog", ".lastbuildstate", ".pyc"
)
$forbiddenNames = @(".ninja_deps", ".ninja_log")
$forbiddenReleaseNames = @(
  "gn_logs.txt",
  "indexer_ts_files.txt",
  "mobileprovisions.filelist",
  "static-roots.txt",
  "package.json",
  "flatc.exe",
  "gen-regexp-special-case.exe",
  "generate-version-header.exe",
  "generate_colors_info.exe",
  "llvm-tblgen.exe",
  "make_top_domain_list_variables.exe",
  "mksnapshot.exe",
  "nasm.exe",
  "proto_extras_plugin.exe",
  "protoc.exe",
  "protoc-gen-js.exe",
  "protozero_descriptor_diff.exe",
  "protozero_plugin.exe",
  "root_store_tool.exe",
  "signer_set_tool.exe",
  "symsrv.dll",
  "msdia140.dll",
  "vkicd_mock_icd.dll",
  "vklayer_khronos_validation.dll"
)
$forbiddenDirNames = @(
  ".git", "node_modules", "__pycache__", "userdata", "user-data", "tmp", "temp"
)
$forbiddenPrivateFileNames = @(
  "cookies", "cookies-journal", "login data", "login data-journal",
  "web data", "web data-journal", "history", "history-journal",
  "local state", "my-ego-runner.state.json", ".env", "install-manifest.json"
)
$forbiddenRuntimeExactNames = @(
  "mock-browser-server.mjs"
)

function Test-IsForbiddenDir {
  param(
    [string]$DirPath,
    [string]$Category
  )
  $name = [System.IO.Path]::GetFileName($DirPath).ToLowerInvariant()
  # The pinned SDK runtime is a single ESM file. Its upstream installer
  # scripts and separate product skills do not belong in this distribution.
  if ($Category -eq "sdk") { return $true }
  # This Chromium revision populates angledata with validation manifests
  # and may download a spelling dictionary after the first browser launch.
  if ($Category -eq "release" -and $name -in @("angledata","dictionaries")) { return $true }
  if ($forbiddenDirNames -contains $name) {
    return $true
  }
  if ($Category -ne "release" -and ($name -eq "default" -or $name -like "profile *")) {
    return $true
  }
  return $false
}

function Test-IsForbiddenArtifact {
  param(
    [string]$FilePath,
    [string]$Category = "generic"
  )
  $name = [System.IO.Path]::GetFileName($FilePath).ToLowerInvariant()
  if ($Category -eq "sdk" -and $name -ne "index.js") { return $true }
  if ($Category -eq "release" -and $name.EndsWith(".pak.info")) { return $true }
  if ($forbiddenNames -contains $name) {
    return $true
  }
  if ($forbiddenPrivateFileNames -contains $name) {
    return $true
  }
  if ($name -like ".env.*" -or $name -like "daemon-*.json" -or $name -like "daemon-*.lock" -or $name -like "startup-*.lock") {
    return $true
  }
  $ext = [System.IO.Path]::GetExtension($name)
  if ($forbiddenExtensions -contains $ext) {
    return $true
  }
  if ($Category -eq "release" -and ($forbiddenReleaseNames -contains $name)) {
    return $true
  }
  if ($Category -eq "runtime") {
    if ($forbiddenRuntimeExactNames -contains $name) {
      return $true
    }
    if ($name -like "*.test.mjs" -or $name -like "*.spec.mjs" -or $name -like "*.test.js" -or $name -like "*.spec.js") {
      return $true
    }
  }
  return $false
}

function Test-IsRuntimeTestArtifact {
  param([string]$FilePath)
  $name = [System.IO.Path]::GetFileName($FilePath).ToLowerInvariant()
  if ($forbiddenRuntimeExactNames -contains $name) { return $true }
  if ($name -like "*.test.mjs" -or $name -like "*.spec.mjs" -or $name -like "*.test.js" -or $name -like "*.spec.js") {
    return $true
  }
  return $false
}

function Copy-FilteredTree {
  param(
    [string]$SrcDir,
    [string]$DestDir,
    [string]$Category,
    [ref]$ExcludedList,
    [ref]$ExcludedTestList,
    [ref]$CopiedCount,
    [ref]$CopiedBytes
  )
  if (-not (Test-Path -LiteralPath $SrcDir)) {
    throw "Required source directory missing: $SrcDir"
  }
  if ((Get-Item -LiteralPath $SrcDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Unexpected link in package source: $SrcDir"
  }
  if (-not (Test-Path -LiteralPath $DestDir)) {
    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
  }
  $items = Get-ChildItem -LiteralPath $SrcDir -Force
  foreach ($item in $items) {
    $destPath = Join-Path $DestDir $item.Name
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Unexpected link in package source: $($item.FullName)"
    }
    if ($item.PSIsContainer) {
      if (Test-IsForbiddenDir -DirPath $item.FullName -Category $Category) {
        $ExcludedList.Value += $item.FullName
        continue
      }
      Copy-FilteredTree -SrcDir $item.FullName -DestDir $destPath -Category $Category -ExcludedList $ExcludedList -ExcludedTestList $ExcludedTestList -CopiedCount $CopiedCount -CopiedBytes $CopiedBytes
    } else {
      if (Test-IsForbiddenArtifact -FilePath $item.FullName -Category $Category) {
        $ExcludedList.Value += $item.FullName
        if ($Category -eq "runtime" -and (Test-IsRuntimeTestArtifact -FilePath $item.FullName)) {
          $ExcludedTestList.Value += $item.FullName
        }
        continue
      }
      Copy-Item -LiteralPath $item.FullName -Destination $destPath -Force
      $CopiedCount.Value += 1
      $CopiedBytes.Value += $item.Length
    }
  }
}

function Measure-FilteredTree {
  param(
    [string]$SrcDir,
    [string]$Category,
    [ref]$FileCount,
    [ref]$ByteCount,
    [ref]$ForbiddenCount,
    [ref]$TestCount
  )
  if (-not (Test-Path -LiteralPath $SrcDir)) { return }
  if ((Get-Item -LiteralPath $SrcDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Unexpected link in package source: $SrcDir"
  }
  $items = Get-ChildItem -LiteralPath $SrcDir -Force
  foreach ($item in $items) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Unexpected link in package source: $($item.FullName)"
    }
    if ($item.PSIsContainer) {
      if (Test-IsForbiddenDir -DirPath $item.FullName -Category $Category) {
        $ForbiddenCount.Value += 1
        continue
      }
      Measure-FilteredTree -SrcDir $item.FullName -Category $Category -FileCount $FileCount -ByteCount $ByteCount -ForbiddenCount $ForbiddenCount -TestCount $TestCount
    } else {
      if (Test-IsForbiddenArtifact -FilePath $item.FullName -Category $Category) {
        $ForbiddenCount.Value += 1
        if ($Category -eq "runtime" -and (Test-IsRuntimeTestArtifact -FilePath $item.FullName)) {
          $TestCount.Value += 1
        }
        continue
      }
      $FileCount.Value += 1
      $ByteCount.Value += $item.Length
    }
  }
}

$estFiles = 0
$estBytes = [int64]0
$sourceForbiddenCount = 0
$sourceTestCount = 0
$scanSpecs = @(
  @{ Path = $releaseDir; Category = "release" },
  @{ Path = $runtimeDir; Category = "runtime" },
  @{ Path = $extDir; Category = "ext" }
)
if (Test-Path -LiteralPath $docsDir) {
  $scanSpecs += @{ Path = $docsDir; Category = "docs" }
}
if ($hasSdkBundle) {
  $scanSpecs += @{ Path = $resolvedSdkOutDir; Category = "sdk" }
}
foreach ($spec in $scanSpecs) {
  Measure-FilteredTree -SrcDir $spec.Path -Category $spec.Category -FileCount ([ref]$estFiles) -ByteCount ([ref]$estBytes) -ForbiddenCount ([ref]$sourceForbiddenCount) -TestCount ([ref]$sourceTestCount)
}

if ($missing.Count -gt 0) {
  $errObj = [ordered]@{
    ok = $false
    mode = $(if ($isDry) { "check" } else { "package" })
    sourceRoot = $SourceRoot
    releaseDir = $releaseDir
    sdkOutDir = $resolvedSdkOutDir
    outputZip = $OutputZip
    missingRequired = $missing
    sourceForbiddenCount = $sourceForbiddenCount
  }
  if ($Json) {
    Write-Output ($errObj | ConvertTo-Json -Depth 6)
  } else {
    Write-Error ("Portable package check failed. Missing required paths:`n - " + ($missing -join "`n - "))
  }
  exit 1
}

if ($isDry) {
  $checkObj = [ordered]@{
    ok = $true
    mode = "check"
    sourceRoot = $SourceRoot
    releaseDir = $releaseDir
    sdkOutDir = $resolvedSdkOutDir
    outputZip = $OutputZip
    cliExe = $cliExe
    hasSdkBundle = $hasSdkBundle
    hasSdkLicense = [bool]$resolvedSdkLicense
    hasBundledNode = $hasBundledNode
    hasBundledNodeLicense = [bool]$resolvedNodeLicense
    hasFirstPartyDocs = (Test-Path -LiteralPath $docsDir)
    estimatedFiles = $estFiles
    estimatedBytes = $estBytes
    excludedForbiddenCount = $sourceForbiddenCount
    excludedTestCount = $sourceTestCount
  }
  if ($Json) {
    Write-Output ($checkObj | ConvertTo-Json -Depth 6)
  } else {
    Write-Output ("PORTABLE_CHECK_OK files={0} bytes={1} sdkBundle={2} sdkLicense={3} bundledNode={4} excludedForbidden={5} excludedTests={6}" -f $estFiles, $estBytes, $hasSdkBundle, [bool]$resolvedSdkLicense, $hasBundledNode, $sourceForbiddenCount, $sourceTestCount)
  }
  exit 0
}

$stagingParent = Join-Path ([System.IO.Path]::GetTempPath()) ("my-ego-portable-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 12))
$stagingRoot = Join-Path $stagingParent "my-ego"
New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null

$excluded = @()
$excludedTests = @()
$copiedCount = 0
$copiedBytes = [int64]0
$hasSdkLicense = $false
$hasBundledNodeLicense = $false
$hasFirstPartyDocs = $false

try {
  Copy-FilteredTree -SrcDir $releaseDir -DestDir (Join-Path $stagingRoot "dist\release") -Category "release" -ExcludedList ([ref]$excluded) -ExcludedTestList ([ref]$excludedTests) -CopiedCount ([ref]$copiedCount) -CopiedBytes ([ref]$copiedBytes)
  Copy-FilteredTree -SrcDir $runtimeDir -DestDir (Join-Path $stagingRoot "runtime") -Category "runtime" -ExcludedList ([ref]$excluded) -ExcludedTestList ([ref]$excludedTests) -CopiedCount ([ref]$copiedCount) -CopiedBytes ([ref]$copiedBytes)
  Copy-FilteredTree -SrcDir $extDir -DestDir (Join-Path $stagingRoot "extensions\chrome-sync-bridge") -Category "ext" -ExcludedList ([ref]$excluded) -ExcludedTestList ([ref]$excludedTests) -CopiedCount ([ref]$copiedCount) -CopiedBytes ([ref]$copiedBytes)

  if (Test-Path -LiteralPath $docsDir) {
    Copy-FilteredTree -SrcDir $docsDir -DestDir (Join-Path $stagingRoot "docs") -Category "docs" -ExcludedList ([ref]$excluded) -ExcludedTestList ([ref]$excludedTests) -CopiedCount ([ref]$copiedCount) -CopiedBytes ([ref]$copiedBytes)
    $hasFirstPartyDocs = $true
  }

  if ($hasSdkBundle) {
    Copy-FilteredTree -SrcDir $resolvedSdkOutDir -DestDir (Join-Path $stagingRoot "vendor\ego-browser\dist\out") -Category "sdk" -ExcludedList ([ref]$excluded) -ExcludedTestList ([ref]$excludedTests) -CopiedCount ([ref]$copiedCount) -CopiedBytes ([ref]$copiedBytes)
    if ($resolvedSdkLicense) {
      $sdkLicDest = Join-Path $stagingRoot "vendor\ego-browser\LICENSE"
      Copy-Item -LiteralPath $resolvedSdkLicense -Destination $sdkLicDest -Force
      $hasSdkLicense = $true
      $copiedCount += 1
    }
  }

  if ($hasBundledNode) {
    $nodeStageDir = Join-Path $stagingRoot "node"
    New-Item -ItemType Directory -Path $nodeStageDir -Force | Out-Null
    Copy-Item -LiteralPath $resolvedNodeExe -Destination (Join-Path $nodeStageDir "node.exe") -Force
    $copiedCount += 1
    if ($resolvedNodeLicense) {
      Copy-Item -LiteralPath $resolvedNodeLicense -Destination (Join-Path $nodeStageDir "LICENSE") -Force
      $hasBundledNodeLicense = $true
      $copiedCount += 1
    }
  }

  # Place my-ego.exe at both root and out\my-ego.exe
  $outDirStage = Join-Path $stagingRoot "out"
  New-Item -ItemType Directory -Path $outDirStage -Force | Out-Null
  Copy-Item -LiteralPath $cliExe -Destination (Join-Path $stagingRoot "my-ego.exe") -Force
  Copy-Item -LiteralPath $cliExe -Destination (Join-Path $outDirStage "my-ego.exe") -Force
  $copiedCount += 2

  Copy-Item -LiteralPath (Join-Path $SourceRoot "LICENSE") -Destination (Join-Path $stagingRoot "LICENSE")
  $copiedCount += 1
  foreach ($relative in @("skills\my-ego\SKILL.md", "skills\my-ego\agents\openai.yaml")) {
    $source = Join-Path $SourceRoot $relative
    if (Test-Path -LiteralPath $source -PathType Leaf) {
      $dest = Join-Path $stagingRoot $relative
      New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
      Copy-Item -LiteralPath $source -Destination $dest
      $copiedCount += 1
    }
  }
  $readmeSrc = Join-Path $SourceRoot "README.md"
  if (Test-Path -LiteralPath $readmeSrc) {
    Copy-Item -LiteralPath $readmeSrc -Destination (Join-Path $stagingRoot "README.md") -Force
    $copiedCount += 1
  }

  # Single-quoted here-string avoids PowerShell backtick escape bugs (`n -> newline).
  $quickstartText = @'
my-ego Portable Win64 Quickstart
==================================

Prerequisites:
  - Windows 10/11 x64
  - Node.js 22+ is the upstream supported minimum (ego-browser SDK declares
    engines.node >=22). Compatibility below Node.js 22 is not guaranteed.
    Hard runtime floor: Node.js 20.11.0+ (Node.js 20+ check rejects <20.11
    because import.meta.dirname was added in 20.11.0; tested on Node.js 24.x).
    Unless a bundled `node\node.exe` is placed alongside `my-ego.cmd`, ensure `node`
    is on PATH (`node --version`). Download from: https://nodejs.org/
  - No Chromium source checkout or external workspace directory required.

Security, Sandbox & Trust Notes:
  - `install.cmd` grants `*S-1-15-2-2:(OI)(CI)(RX)` (ALL RESTRICTED APPLICATION
    PACKAGES / LPAC) on `dist\release` so Chromium NetworkService runs sandboxed.
  - `guarded` mode limits CDP actions inside Chromium; it is NOT an OS-level
    sandbox for untrusted local Node.js scripts.
  - Password migration uses native browser CSV export/import (CSV files are
    plaintext on disk while present; prefer signing in directly or delete the
    CSV immediately after importing).

Quick Start (Offline-First):
  1. Preview with `install.cmd --dry-run` or open `install.cmd --help`.
     Run `install.cmd` to grant LPAC ACLs and create Desktop / Start Menu
     shortcuts and CLI shims (`%LOCALAPPDATA%\my-ego\bin`).
     Tray autostart is OFF by default; opt in with:
       install.cmd --enable-autostart
     Or open the Graphical Onboarding & Sync Wizard:
       install.cmd --ui
  2. Start the persistent browser + warm runner daemon:
       my-ego.cmd start
  3. Check live installation and reported sandbox status:
       my-ego.cmd doctor --json
     (Running `doctor` before `start` performs an offline check and reports
     `OFFLINE` until the browser is started. Add `--strict` to exit non-zero
     when checks fail.)
  4. By default, tasks can share my-ego sign-ins. To require a temporary
     profile for every NEW task, run my-ego.cmd policy isolation ephemeral.
     Check my-ego.cmd policy show. Existing tasks are unchanged.
     Run trusted scripts. Keep the same --agent-id for related rounds.
     With bundled Node.js, use the fast launcher in the portable root:
       my-ego.exe --agent-id researcher nodejs task.mjs
     With system Node.js:
       my-ego.cmd --agent-id researcher task.mjs
     For a short agent guide see skills\my-ego\SKILL.md. The installer does
     not add it to other apps. Use only trusted local scripts.
  5. Open Human-AI Control Panel:
       my-ego.cmd dashboard
  6. Stop the running browser and daemon cleanly:
       my-ego.cmd stop
  7. Uninstall (stops running instance, removes ONLY recorded shortcuts/shims/
     autostart, and PRESERVES your UserData by default):
       uninstall.cmd
     Pass `uninstall.cmd --dry-run` to preview, or `uninstall.cmd --purge-data`
     only if you explicitly want to delete local my-ego UserData.

Licenses & Third-Party Notices:
  - Original my-ego code: MIT License. Copyright (c) 2026 my-ego contributors.
    See LICENSE. Upstream software retains its own licenses.
  - See `THIRD_PARTY_NOTICES.txt` and `vendor\ego-browser\LICENSE` (if SDK is bundled).
  - See `node\LICENSE` (if Node.js is bundled).
  - Chromium credits are built into the browser at `chrome://credits`.
'@
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "QUICKSTART.txt"), ($quickstartText -replace "`r?`n", "`r`n"), $utf8NoBom)

  $noticesLines = @(
    "my-ego Third-Party Notices",
    "==========================",
    "",
    "The root LICENSE covers original my-ego code only.",
    "Third-party components are governed by their respective licenses.",
    "",
    "1. Chromium",
    "   This portable package distributes a Chromium-based browser binary.",
    "   Full open-source credits and license texts are available inside the",
    "   browser at chrome://credits.",
    "   See docs/upstream-notices.md for Chromium and SDK dependencies.",
    "",
    "2. ego-browser SDK (CitroLabs, MIT License)",
    $(if ($hasSdkLicense) { "   Bundled license text: vendor\ego-browser\LICENSE" } else { "   SDK omitted from this archive." }),
    "",
    "3. Node.js (Optional Bundled Runtime)",
    $(if ($hasBundledNode -and $hasBundledNodeLicense) { "   Bundled runtime: node\node.exe`r`n   Bundled license text: node\LICENSE" } else { "   Not bundled in this archive; uses user-installed Node.js." }),
    ""
  )
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "THIRD_PARTY_NOTICES.txt"), (($noticesLines -join "`r`n")), $utf8NoBom)

  # Shared batch snippet for robust CWD-independent, spaces/Unicode-safe Node lookup & version check.
  # Uses `usebackq` with double-wrapped quotes and avoids `%VAR%` inside parenthesized `if (...)` blocks.
  $myEgoCmd = @'
@echo off
setlocal EnableExtensions
chcp 65001 >nul
set "MY_EGO_HOME=%~dp0"
set "MY_EGO_NODE=node"
if exist "%MY_EGO_HOME%node\node.exe" set "MY_EGO_NODE=%MY_EGO_HOME%node\node.exe"
if exist "%MY_EGO_HOME%node\node.exe" goto :check_node_version
where node >nul 2>&1
if errorlevel 1 goto :node_missing

:check_node_version
set "MY_EGO_NODE_VERSION="
for /f "usebackq delims=" %%V in (`""%MY_EGO_NODE%" -v" 2^>nul`) do if not defined MY_EGO_NODE_VERSION set "MY_EGO_NODE_VERSION=%%V"
if not defined MY_EGO_NODE_VERSION goto :node_query_failed
set "MY_EGO_NODE_MAJOR="
set "MY_EGO_NODE_MINOR="
for /f "tokens=1,2 delims=v.-" %%A in ("%MY_EGO_NODE_VERSION%") do (
  set "MY_EGO_NODE_MAJOR=%%A"
  set "MY_EGO_NODE_MINOR=%%B"
)
echo(%MY_EGO_NODE_MAJOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 goto :node_bad_version
if not defined MY_EGO_NODE_MINOR set "MY_EGO_NODE_MINOR=0"
echo(%MY_EGO_NODE_MINOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 set "MY_EGO_NODE_MINOR=0"
set "MY_EGO_VER_OK="
set /a "MY_EGO_MAJOR_NUM=%MY_EGO_NODE_MAJOR%" >nul 2>&1
set /a "MY_EGO_MINOR_NUM=%MY_EGO_NODE_MINOR%" >nul 2>&1
if %MY_EGO_MAJOR_NUM% GTR 20 set "MY_EGO_VER_OK=1"
if %MY_EGO_MAJOR_NUM% EQU 20 if %MY_EGO_MINOR_NUM% GEQ 11 set "MY_EGO_VER_OK=1"
if not defined MY_EGO_VER_OK goto :node_too_old
if %MY_EGO_MAJOR_NUM% LSS 22 echo [my-ego] WARNING: Node.js %MY_EGO_NODE_VERSION% is below the upstream supported minimum (Node.js 22+; ego-browser SDK declares ^>=22). Compatibility is not guaranteed; upgrade to Node.js 22+. 1>&2

if not defined MY_EGO_BROWSER_EXE if exist "%MY_EGO_HOME%dist\release\chrome.exe" set "MY_EGO_BROWSER_EXE=%MY_EGO_HOME%dist\release\chrome.exe"
if not defined MY_EGO_SDK_PATH if exist "%MY_EGO_HOME%vendor\ego-browser\dist\out\index.js" set "MY_EGO_SDK_PATH=%MY_EGO_HOME%vendor\ego-browser\dist\out\index.js"
if exist "%MY_EGO_HOME%runtime\my-ego-cli.mjs" goto :run_node_cli
if exist "%MY_EGO_HOME%my-ego.exe" goto :run_native_cli
echo [my-ego] ERROR: Neither runtime\my-ego-cli.mjs nor my-ego.exe found next to "%~f0". 1>&2
exit /b 1

:run_node_cli
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\my-ego-cli.mjs" %*
exit /b %ERRORLEVEL%

:run_native_cli
"%MY_EGO_HOME%my-ego.exe" %*
exit /b %ERRORLEVEL%

:node_missing
echo [my-ego] ERROR: Node.js 22+ is required for upstream SDK support ^(hard floor Node.js 20.11+; Node.js 20+ check failed^) on PATH or at "%MY_EGO_HOME%node\node.exe". Download from https://nodejs.org/ 1>&2
exit /b 1

:node_query_failed
echo [my-ego] ERROR: Failed to query Node.js version via "%MY_EGO_NODE%". 1>&2
exit /b 1

:node_bad_version
echo [my-ego] ERROR: Unexpected Node.js version string "%MY_EGO_NODE_VERSION%". 1>&2
exit /b 1

:node_too_old
echo [my-ego] ERROR: Node.js 22+ is required for upstream SDK support ^(hard floor Node.js 20.11+ required for import.meta.dirname; Node.js 20+ check found %MY_EGO_NODE_VERSION%^). Download from https://nodejs.org/ 1>&2
exit /b 1
'@
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "my-ego.cmd"), ($myEgoCmd -replace "`r?`n", "`r`n"), $utf8NoBom)

  $installCmd = @'
@echo off
setlocal EnableExtensions
chcp 65001 >nul
set "MY_EGO_HOME=%~dp0"
set "MY_EGO_NODE=node"
if exist "%MY_EGO_HOME%node\node.exe" set "MY_EGO_NODE=%MY_EGO_HOME%node\node.exe"
if exist "%MY_EGO_HOME%node\node.exe" goto :check_node_version
where node >nul 2>&1
if errorlevel 1 goto :node_missing

:check_node_version
set "MY_EGO_NODE_VERSION="
for /f "usebackq delims=" %%V in (`""%MY_EGO_NODE%" -v" 2^>nul`) do if not defined MY_EGO_NODE_VERSION set "MY_EGO_NODE_VERSION=%%V"
if not defined MY_EGO_NODE_VERSION goto :node_query_failed
set "MY_EGO_NODE_MAJOR="
set "MY_EGO_NODE_MINOR="
for /f "tokens=1,2 delims=v.-" %%A in ("%MY_EGO_NODE_VERSION%") do (
  set "MY_EGO_NODE_MAJOR=%%A"
  set "MY_EGO_NODE_MINOR=%%B"
)
echo(%MY_EGO_NODE_MAJOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 goto :node_bad_version
if not defined MY_EGO_NODE_MINOR set "MY_EGO_NODE_MINOR=0"
echo(%MY_EGO_NODE_MINOR%| findstr /r "^[0-9][0-9]*$" >nul
if errorlevel 1 set "MY_EGO_NODE_MINOR=0"
set "MY_EGO_VER_OK="
set /a "MY_EGO_MAJOR_NUM=%MY_EGO_NODE_MAJOR%" >nul 2>&1
set /a "MY_EGO_MINOR_NUM=%MY_EGO_NODE_MINOR%" >nul 2>&1
if %MY_EGO_MAJOR_NUM% GTR 20 set "MY_EGO_VER_OK=1"
if %MY_EGO_MAJOR_NUM% EQU 20 if %MY_EGO_MINOR_NUM% GEQ 11 set "MY_EGO_VER_OK=1"
if not defined MY_EGO_VER_OK goto :node_too_old
if %MY_EGO_MAJOR_NUM% LSS 22 echo [my-ego] WARNING: Node.js %MY_EGO_NODE_VERSION% is below the upstream supported minimum (Node.js 22+; ego-browser SDK declares ^>=22). Compatibility is not guaranteed; upgrade to Node.js 22+. 1>&2

if not defined MY_EGO_BROWSER_EXE if exist "%MY_EGO_HOME%dist\release\chrome.exe" set "MY_EGO_BROWSER_EXE=%MY_EGO_HOME%dist\release\chrome.exe"
if not defined MY_EGO_SDK_PATH if exist "%MY_EGO_HOME%vendor\ego-browser\dist\out\index.js" set "MY_EGO_SDK_PATH=%MY_EGO_HOME%vendor\ego-browser\dist\out\index.js"

set "MY_EGO_ENABLE_AUTOSTART="
set "MY_EGO_UI_MODE="
set "MY_EGO_DRY_RUN="
set "MY_EGO_INSTALL_JSON="
set "MY_EGO_ONBOARD_ARGS="
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--help" goto :install_help
if /i "%~1"=="-h" goto :install_help
if /i "%~1"=="/?" goto :install_help
if /i "%~1"=="--dry-run" (
  set "MY_EGO_DRY_RUN=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--json" set "MY_EGO_INSTALL_JSON=1"
if /i "%~1"=="--ui" (
  set "MY_EGO_UI_MODE=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--enable-autostart" (
  set "MY_EGO_ENABLE_AUTOSTART=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--autostart" (
  set "MY_EGO_ENABLE_AUTOSTART=1"
  shift
  goto :parse_args
)
if /i "%~1"=="--install-autostart" (
  set "MY_EGO_ENABLE_AUTOSTART=1"
  shift
  goto :parse_args
)
set "MY_EGO_ONBOARD_ARGS=%MY_EGO_ONBOARD_ARGS% "%~1""
shift
goto :parse_args

:args_done
if defined MY_EGO_DRY_RUN goto :preview_install
if exist "%MY_EGO_HOME%dist\release" icacls "%MY_EGO_HOME%dist\release" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /grant "*S-1-15-2-1:(OI)(CI)(RX)" /T /Q >nul 2>&1
if errorlevel 1 echo [my-ego] WARNING: Failed to grant *S-1-15-2-2 LPAC RX ACL on dist\release. NetworkService sandbox may fail to launch. 1>&2
if defined MY_EGO_UI_MODE goto :run_ui_mode
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\onboard.mjs" --non-interactive --install-shortcut %MY_EGO_ONBOARD_ARGS%
if errorlevel 1 exit /b %ERRORLEVEL%
if not defined MY_EGO_ENABLE_AUTOSTART goto :install_done
powershell -NoProfile -ExecutionPolicy Bypass -File "%MY_EGO_HOME%runtime\tray-host.ps1" --install-autostart 1>&2
if errorlevel 1 exit /b %ERRORLEVEL%
goto :install_done

:install_help
echo Usage: install.cmd [--dry-run] [--json] [--ui] [--enable-autostart]
echo Default installation grants browser read and execute access and creates shortcuts and command shims.
echo --dry-run previews setup without changing permissions, shortcuts, profiles or autostart.
echo --ui opens the setup wizard. Select autostart in the wizard if desired.
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\onboard.mjs" --help
exit /b %ERRORLEVEL%

:preview_install
if not defined MY_EGO_INSTALL_JSON echo [my-ego] Preview only. Permissions, shortcuts, profiles and autostart will stay unchanged.
if defined MY_EGO_UI_MODE goto :preview_ui
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\onboard.mjs" --non-interactive --dry-run %MY_EGO_ONBOARD_ARGS%
exit /b %ERRORLEVEL%

:preview_ui
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\onboard-ui.mjs" --dry-run %MY_EGO_ONBOARD_ARGS%
exit /b %ERRORLEVEL%

:run_ui_mode
"%MY_EGO_NODE%" "%MY_EGO_HOME%runtime\onboard-ui.mjs" --open %MY_EGO_ONBOARD_ARGS%
exit /b %ERRORLEVEL%

:install_done
if defined MY_EGO_INSTALL_JSON exit /b 0
if defined MY_EGO_ENABLE_AUTOSTART echo [my-ego] Installed successfully. Tray autostart enabled.
if not defined MY_EGO_ENABLE_AUTOSTART echo [my-ego] Installed successfully. Tray autostart is OFF by default ^(opt in via: install.cmd --enable-autostart^).
echo [my-ego] Next steps:
echo [my-ego]   1. my-ego.cmd start
echo [my-ego]   2. my-ego.cmd doctor --json
echo [my-ego]   3. my-ego.cmd dashboard
exit /b 0

:node_missing
echo [my-ego] ERROR: Node.js 22+ is required for upstream SDK support ^(hard floor Node.js 20.11+; Node.js 20+ check failed^) on PATH or at "%MY_EGO_HOME%node\node.exe". Download from https://nodejs.org/ 1>&2
exit /b 1

:node_query_failed
echo [my-ego] ERROR: Failed to query Node.js version via "%MY_EGO_NODE%". 1>&2
exit /b 1

:node_bad_version
echo [my-ego] ERROR: Unexpected Node.js version string "%MY_EGO_NODE_VERSION%". 1>&2
exit /b 1

:node_too_old
echo [my-ego] ERROR: Node.js 22+ is required for upstream SDK support ^(hard floor Node.js 20.11+ required for import.meta.dirname; Node.js 20+ check found %MY_EGO_NODE_VERSION%^). Download from https://nodejs.org/ 1>&2
exit /b 1
'@
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "install.cmd"), ($installCmd -replace "`r?`n", "`r`n"), $utf8NoBom)

  $uninstallCmd = @'
@echo off
setlocal EnableExtensions
chcp 65001 >nul
if not exist "%~dp0runtime\uninstall.ps1" goto :missing_uninstall_script
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0runtime\uninstall.ps1" %*
exit /b %ERRORLEVEL%

:missing_uninstall_script
echo [my-ego] ERROR: Missing runtime\uninstall.ps1 next to "%~f0". 1>&2
exit /b 1
'@
  [System.IO.File]::WriteAllText((Join-Path $stagingRoot "uninstall.cmd"), ($uninstallCmd -replace "`r?`n", "`r`n"), $utf8NoBom)

  # Verify zero forbidden artifacts and required staging guarantees.
  $stagedForbidden = @()
  $stagedTests = @()
  foreach ($sf in (Get-ChildItem -LiteralPath $stagingRoot -Recurse -File -Force)) {
    $relFromStage = $sf.FullName.Substring($stagingRoot.Length).TrimStart('\', '/')
    $cat = "generic"
    if ($relFromStage -like "dist\release\*") { $cat = "release" }
    elseif ($relFromStage -like "runtime\*") { $cat = "runtime" }
    if (Test-IsForbiddenArtifact -FilePath $sf.FullName -Category $cat) {
      $stagedForbidden += $sf.FullName
      if ($cat -eq "runtime" -and (Test-IsRuntimeTestArtifact -FilePath $sf.FullName)) {
        $stagedTests += $sf.FullName
      }
    }
  }
  if ($stagedForbidden.Count -gt 0) {
    throw ("Staging integrity check failed; forbidden files found: " + ($stagedForbidden -join ", "))
  }
  $stagedInstallText = [System.IO.File]::ReadAllText((Join-Path $stagingRoot "install.cmd"))
  $hasLpacAclInstallCmd = $stagedInstallText.Contains("*S-1-15-2-2:(OI)(CI)(RX)")
  if (-not $hasLpacAclInstallCmd) {
    throw "Staging integrity check failed: install.cmd missing *S-1-15-2-2:(OI)(CI)(RX) LPAC ACL grant"
  }
  $stagedUninstallText = [System.IO.File]::ReadAllText((Join-Path $stagingRoot "uninstall.cmd"))
  if (-not $stagedUninstallText.Contains("runtime\uninstall.ps1") -or $stagedUninstallText -match '(?i)-Command\b') {
    throw "Staging integrity check failed: uninstall.cmd must be a static wrapper calling runtime\uninstall.ps1"
  }
  $hasUninstallPs1 = Test-Path -LiteralPath (Join-Path $stagingRoot "runtime\uninstall.ps1") -PathType Leaf
  $hasLocalPaths = Test-Path -LiteralPath (Join-Path $stagingRoot "runtime\local-paths.mjs") -PathType Leaf
  $hasUiViewModules = (
    (Test-Path -LiteralPath (Join-Path $stagingRoot "runtime\control-view.mjs") -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $stagingRoot "runtime\setup-view.mjs") -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $stagingRoot "runtime\ui-shared.mjs") -PathType Leaf)
  )
  if (-not $hasUninstallPs1) {
    throw "Staging integrity check failed: missing runtime\uninstall.ps1"
  }
  if (-not $hasLocalPaths) {
    throw "Staging integrity check failed: missing runtime\local-paths.mjs"
  }
  if (-not $hasUiViewModules) {
    throw "Staging integrity check failed: missing UI view module(s) in runtime\"
  }
  $stagedQuickstartText = [System.IO.File]::ReadAllText((Join-Path $stagingRoot "QUICKSTART.txt"))
  $hasNodePrereqDoc = $stagedQuickstartText.Contains("Node.js 20+") -and $stagedQuickstartText.Contains("Node.js 22+")
  if (-not $hasNodePrereqDoc) {
    throw "Staging integrity check failed: QUICKSTART.txt missing Node.js prerequisite documentation"
  }
  if ($stagedQuickstartText -match "(?m)^ode\\node\.exe") {
    throw "Staging integrity check failed: QUICKSTART.txt contains corrupted backtick-n escape"
  }
  $hasThirdPartyNotices = Test-Path -LiteralPath (Join-Path $stagingRoot "THIRD_PARTY_NOTICES.txt")

  $outParent = Split-Path -Parent $OutputZip
  if ($outParent -and (-not (Test-Path -LiteralPath $outParent))) {
    New-Item -ItemType Directory -Path $outParent -Force | Out-Null
  }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  # Build next to the destination so a failed compression or full disk leaves
  # the existing archive intact. Replace only after closing the whole zip.
  $partialZip = Join-Path $outParent ([IO.Path]::GetRandomFileName())
  try {
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
      $stagingRoot, $partialZip, [System.IO.Compression.CompressionLevel]::Optimal, $false
    )
    if (Test-Path -LiteralPath $OutputZip) {
      if ((Get-Item -LiteralPath $OutputZip -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "OutputZip must be a regular file"
      }
      $previous = Join-Path $outParent ([IO.Path]::GetRandomFileName())
      [IO.File]::Replace($partialZip, $OutputZip, $previous)
      Remove-Item -LiteralPath $previous -Force
    } else {
      [IO.File]::Move($partialZip, $OutputZip)
    }
  } finally {
    if (Test-Path -LiteralPath $partialZip -PathType Leaf) { Remove-Item -LiteralPath $partialZip -Force }
  }

  $totalStagedFiles = (Get-ChildItem -LiteralPath $stagingRoot -Recurse -File -Force).Count
  $zipInfo = Get-Item -LiteralPath $OutputZip
  $resultObj = [ordered]@{
    ok = $true
    mode = "package"
    sourceRoot = $SourceRoot
    releaseDir = $releaseDir
    sdkOutDir = $resolvedSdkOutDir
    outputZip = $OutputZip
    zipBytes = $zipInfo.Length
    stagedFiles = $totalStagedFiles
    stagedForbiddenCount = $stagedForbidden.Count
    stagedTestCount = $stagedTests.Count
    excludedForbiddenCount = $excluded.Count
    excludedTestCount = $excludedTests.Count
    hasSdkBundle = $hasSdkBundle
    hasSdkLicense = $hasSdkLicense
    hasBundledNode = $hasBundledNode
    hasBundledNodeLicense = $hasBundledNodeLicense
    hasFirstPartyDocs = $hasFirstPartyDocs
    hasThirdPartyNotices = $hasThirdPartyNotices
    hasLpacAclInstallCmd = $hasLpacAclInstallCmd
    hasNodePrereqDoc = $hasNodePrereqDoc
    hasUninstallPs1 = $hasUninstallPs1
    hasLocalPaths = $hasLocalPaths
    hasUiViewModules = $hasUiViewModules
  }
  if ($Json) {
    Write-Output ($resultObj | ConvertTo-Json -Depth 6)
  } else {
    Write-Output ("PORTABLE_ZIP_CREATED path={0} bytes={1} files={2} excludedForbidden={3} excludedTests={4} sdkLicense={5} bundledNode={6}" -f $OutputZip, $zipInfo.Length, $totalStagedFiles, $excluded.Count, $excludedTests.Count, $hasSdkLicense, $hasBundledNode)
  }
} finally {
  if (Test-Path -LiteralPath $stagingParent -PathType Container) {
    $cleanupPath = (Resolve-Path -LiteralPath $stagingParent).Path
    $tempPath = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if ([IO.Path]::GetDirectoryName($cleanupPath).TrimEnd('\') -ne $tempPath -or
        [IO.Path]::GetFileName($cleanupPath) -notmatch '^my-ego-portable-[0-9a-f]{12}$' -or
        ((Get-Item -LiteralPath $cleanupPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Refusing to clean unexpected staging path"
    }
    Remove-Item -LiteralPath $cleanupPath -Recurse -Force
  }
}
