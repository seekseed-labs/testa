<#
.SYNOPSIS
  Safe, repeatable Windows native build & staging entry point for my-ego.

.DESCRIPTION
  Verifies a pre-fetched Chromium checkout against the pinned compatible revision,
  validates or (with explicit -Apply / -MutateCheckout) sets up `ego_native` and
  applies numbered patches, plans or (with -Build) runs GN/Ninja + MSVC C++ CLI
  builds, and plans or (with -Stage) stages clean Chromium runtime artifacts
  matching `package-portable.ps1 -ReleaseDir`.

  Default mode is read-only check/dry-run. Never runs git reset/clean and never
  deletes pre-existing files in external checkouts. Contains zero hardcoded local
  drive paths.
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ChromiumSrc,

  [string]$RepoRoot = "",
  [string]$PatchesDir = "",
  [string]$EgoNativeSrc = "",
  [string]$ExpectedRevision = "a259e88d3501a6d234a6757f4940f66f07d52db2",

  [ValidateSet("perf", "release")]
  [string]$Config = "perf",

  [string]$BuildDir = "",
  [string]$StagingDir = "",
  [string]$CliOutDir = "",

  [string]$DepotToolsDir = "",
  [string]$GnExe = "",
  [string]$NinjaExe = "",
  [int]$Jobs = 8,

  [string]$VsInstallDir = "",
  [string]$VsWhereExe = "",
  [string]$VcvarsPath = "",

  [ValidateSet("auto", "junction", "copy")]
  [string]$EgoNativeMode = "auto",

  [switch]$Check,
  [switch]$DryRun,
  [switch]$Apply,
  [switch]$MutateCheckout,
  [switch]$Build,
  [switch]$BuildSmokeServer,
  [switch]$Stage,
  [switch]$SkipRevisionCheck,
  [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# --- Path & validation helpers ---

function Resolve-ValidatedPath {
  param(
    [Parameter(Mandatory = $true)][string]$Value,
    [Parameter(Mandatory = $true)][string]$Label,
    [switch]$MustExist,
    [switch]$MustBeDirectory,
    [switch]$MustBeFile
  )
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "Invalid $Label path: value is empty or whitespace."
  }
  $invalidChars = [System.IO.Path]::GetInvalidPathChars()
  foreach ($ch in $invalidChars) {
    if ($Value.IndexOf($ch) -ge 0) {
      throw "Invalid $Label path '$Value': contains illegal path character."
    }
  }
  try {
    $full = [System.IO.Path]::GetFullPath($Value)
  } catch {
    throw "Invalid $Label path '$Value': $($_.Exception.Message)"
  }
  if ($MustExist -or $MustBeDirectory -or $MustBeFile) {
    if (-not (Test-Path -LiteralPath $full)) {
      throw "$Label path not found: '$full'"
    }
    $item = Get-Item -LiteralPath $full -Force
    if ($MustBeDirectory -and (-not $item.PSIsContainer)) {
      throw "$Label path is not a directory: '$full'"
    }
    if ($MustBeFile -and $item.PSIsContainer) {
      throw "$Label path is not a file: '$full'"
    }
  }
  return $full
}

function Normalize-ComparePath {
  param([string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return "" }
  if ($PathValue.StartsWith("\\?\")) {
    $PathValue = $PathValue.Substring(4)
  }
  $full = [System.IO.Path]::GetFullPath($PathValue)
  return $full.TrimEnd('\', '/').ToLowerInvariant()
}

function Test-IsSubPathOrEqual {
  param(
    [string]$CandidatePath,
    [string]$BasePath
  )
  $cand = Normalize-ComparePath $CandidatePath
  $base = Normalize-ComparePath $BasePath
  if ($cand -eq $base) { return $true }
  $sep = [System.IO.Path]::DirectorySeparatorChar
  return $cand.StartsWith($base + $sep)
}

function Invoke-NativeGit {
  param([string[]]$GitArgs)
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = @(& git @GitArgs 2>&1)
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  $text = ($output | ForEach-Object { "$_" }) -join "`n"
  return [pscustomobject]@{
    ExitCode = $code
    Output   = $text.Trim()
  }
}

function Get-RelativeFileHashes {
  param([Parameter(Mandatory = $true)][string]$RootDir)
  $normRoot = [System.IO.Path]::GetFullPath($RootDir).TrimEnd('\', '/')
  $map = @{}
  $files = @(Get-ChildItem -LiteralPath $normRoot -Recurse -File -Force | Sort-Object FullName)
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($normRoot.Length).TrimStart('\', '/').Replace('\', '/')
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash.ToLowerInvariant()
    $map[$rel] = $hash
  }
  return $map
}

function Inspect-EgoNativeState {
  param(
    [string]$SrcDir,
    [string]$DstPath,
    [string]$Mode
  )
  $result = [ordered]@{
    mode           = $Mode
    sourceDir      = $SrcDir
    destinationDir = $DstPath
    status         = "unknown"
    linkType       = $null
    target         = $null
    ok             = $false
    missingFiles   = @()
    mismatchedFiles = @()
    extraFiles     = @()
    detail         = ""
  }

  if (-not (Test-Path -LiteralPath $DstPath)) {
    $result.status = "missing"
    $result.ok = $false
    $result.detail = "ego_native is not present in Chromium checkout."
    return $result
  }

  $item = Get-Item -LiteralPath $DstPath -Force
  $isLink = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
  $linkType = $null
  $rawTarget = $null
  if ($isLink) {
    $linkTypeProp = $item.PSObject.Properties["LinkType"]
    if ($linkTypeProp) { $linkType = $linkTypeProp.Value }
    $targetProp = $item.PSObject.Properties["Target"]
    if ($targetProp -and $targetProp.Value) {
      if ($targetProp.Value -is [array]) {
        $rawTarget = [string]$targetProp.Value[0]
      } else {
        $rawTarget = [string]$targetProp.Value
      }
    }
  }

  if ($isLink -and ($linkType -in @("Junction", "SymbolicLink"))) {
    $result.linkType = $linkType
    $resolvedTarget = $rawTarget
    if ($rawTarget -and (-not [System.IO.Path]::IsPathRooted($rawTarget))) {
      $resolvedTarget = Join-Path (Split-Path -Parent $DstPath) $rawTarget
    }
    if ($resolvedTarget) {
      $resolvedTarget = [System.IO.Path]::GetFullPath($resolvedTarget)
    }
    $result.target = $resolvedTarget
    $matchesTarget = ($resolvedTarget -and ((Normalize-ComparePath $resolvedTarget) -eq (Normalize-ComparePath $SrcDir)))
    if (-not $matchesTarget) {
      $result.status = "junction_mismatch"
      $result.detail = "Link target '$resolvedTarget' does not match expected '$SrcDir'."
      return $result
    }
    if ($Mode -eq "copy") {
      $result.status = "junction_unexpected"
      $result.detail = "Found $linkType matching source, but -EgoNativeMode copy requires a verified directory copy."
      return $result
    }
    $result.status = "junction_ok"
    $result.ok = $true
    $result.detail = "$linkType points to expected ego_native source."
    return $result
  }

  if (-not $item.PSIsContainer) {
    $result.status = "not_directory"
    $result.detail = "Existing ego_native path is a file, not a directory or junction."
    return $result
  }

  # Regular directory: compare SHA-256 hashes against source.
  if ($Mode -eq "junction") {
    $result.status = "copy_unexpected"
    $result.detail = "Found regular directory, but -EgoNativeMode junction requires a junction."
    return $result
  }

  $srcHashes = Get-RelativeFileHashes -RootDir $SrcDir
  $dstHashes = Get-RelativeFileHashes -RootDir $DstPath

  $missing = New-Object System.Collections.Generic.List[string]
  $mismatched = New-Object System.Collections.Generic.List[string]
  $extra = New-Object System.Collections.Generic.List[string]

  foreach ($rel in ($srcHashes.Keys | Sort-Object)) {
    if (-not $dstHashes.ContainsKey($rel)) {
      $missing.Add($rel)
    } elseif ($dstHashes[$rel] -ne $srcHashes[$rel]) {
      $mismatched.Add($rel)
    }
  }
  foreach ($rel in ($dstHashes.Keys | Sort-Object)) {
    if (-not $srcHashes.ContainsKey($rel)) {
      $extra.Add($rel)
    }
  }

  $result.missingFiles = $missing.ToArray()
  $result.mismatchedFiles = $mismatched.ToArray()
  $result.extraFiles = $extra.ToArray()

  if ($missing.Count -eq 0 -and $mismatched.Count -eq 0 -and $extra.Count -eq 0) {
    $result.status = "copy_ok"
    $result.ok = $true
    $result.detail = "Directory copy matches ego_native source ($($srcHashes.Count) files verified by SHA-256)."
  } elseif ($missing.Count -eq 0 -and $mismatched.Count -eq 0) {
    $result.status = "copy_extra_files"
    $result.ok = $false
    $result.detail = "All source files match, but destination contains $($extra.Count) extra file(s)."
  } else {
    $result.status = "copy_mismatch"
    $result.ok = $false
    $result.detail = "Directory copy differs from source (missing=$($missing.Count), mismatched=$($mismatched.Count), extra=$($extra.Count))."
  }
  return $result
}

function Copy-DirectoryClean {
  param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$DestinationDir
  )
  $normSrc = [System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')
  if (-not (Test-Path -LiteralPath $DestinationDir)) {
    New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
  }
  $items = Get-ChildItem -LiteralPath $normSrc -Recurse -Force
  foreach ($it in $items) {
    $rel = $it.FullName.Substring($normSrc.Length).TrimStart('\', '/')
    $dest = Join-Path $DestinationDir $rel
    if ($it.PSIsContainer) {
      if (-not (Test-Path -LiteralPath $dest)) {
        New-Item -ItemType Directory -Path $dest -Force | Out-Null
      }
    } else {
      $parent = Split-Path -Parent $dest
      if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      Copy-Item -LiteralPath $it.FullName -Destination $dest -Force
    }
  }
}

function Resolve-VsToolchain {
  param(
    [string]$ExplicitInstallDir,
    [string]$ExplicitVsWhereExe,
    [string]$ExplicitVcvarsPath
  )
  $info = [ordered]@{
    status        = "missing"
    source        = $null
    installDir    = $null
    vcvarsPath    = $null
    vcvarsArgs    = ""
    vsWhereUsed   = $null
    vsMajor       = $null
    detail        = ""
  }

  if ($ExplicitVcvarsPath) {
    $vcvars = Resolve-ValidatedPath -Value $ExplicitVcvarsPath -Label "VcvarsPath" -MustBeFile
    $leaf = [System.IO.Path]::GetFileName($vcvars).ToLowerInvariant()
    $args = if ($leaf -eq "vcvarsall.bat") { "x64" } else { "" }
    $inferredRoot = $null
    $norm = $vcvars.Replace('/', '\')
    $suffix = "\VC\Auxiliary\Build\" + [System.IO.Path]::GetFileName($vcvars)
    if ($norm.Length -gt $suffix.Length -and $norm.EndsWith($suffix, [System.StringComparison]::OrdinalIgnoreCase)) {
      $inferredRoot = $norm.Substring(0, $norm.Length - $suffix.Length)
    }
    $info.status = "ready"
    $info.source = "explicit-vcvars"
    $info.vcvarsPath = $vcvars
    $info.vcvarsArgs = $args
    $info.installDir = if ($ExplicitInstallDir) {
      Resolve-ValidatedPath -Value $ExplicitInstallDir -Label "VsInstallDir" -MustBeDirectory
    } else {
      $inferredRoot
    }
    $info.detail = "Using user-specified vcvars script."
    return $info
  }

  if ($ExplicitInstallDir) {
    $vsRoot = Resolve-ValidatedPath -Value $ExplicitInstallDir -Label "VsInstallDir" -MustBeDirectory
    $vc64 = Join-Path $vsRoot "VC\Auxiliary\Build\vcvars64.bat"
    $vcall = Join-Path $vsRoot "VC\Auxiliary\Build\vcvarsall.bat"
    $info.installDir = $vsRoot
    $info.source = "explicit-install-dir"
    if (Test-Path -LiteralPath $vc64 -PathType Leaf) {
      $info.status = "ready"
      $info.vcvarsPath = $vc64
      $info.vcvarsArgs = ""
      $info.detail = "Resolved vcvars64.bat from VsInstallDir."
    } elseif (Test-Path -LiteralPath $vcall -PathType Leaf) {
      $info.status = "ready"
      $info.vcvarsPath = $vcall
      $info.vcvarsArgs = "x64"
      $info.detail = "Resolved vcvarsall.bat from VsInstallDir."
    } else {
      $info.status = "invalid"
      $info.detail = "Neither vcvars64.bat nor vcvarsall.bat found under '$vsRoot\VC\Auxiliary\Build'."
    }
    return $info
  }

  $vsWhereCandidate = $null
  if ($ExplicitVsWhereExe) {
    $vsWhereCandidate = Resolve-ValidatedPath -Value $ExplicitVsWhereExe -Label "VsWhereExe" -MustBeFile
  } elseif (${env:ProgramFiles(x86)}) {
    $std = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path -LiteralPath $std -PathType Leaf) {
      $vsWhereCandidate = $std
    }
  }

  if (-not $vsWhereCandidate) {
    $info.status = "missing"
    $info.detail = "No VS toolchain specified and vswhere.exe was not found."
    return $info
  }

  $info.vsWhereUsed = $vsWhereCandidate
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $foundInstall = (@(& $vsWhereCandidate -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null) | Where-Object { $_ -and $_.Trim() } | Select-Object -First 1)
    $foundVer = (@(& $vsWhereCandidate -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationVersion 2>$null) | Where-Object { $_ -and $_.Trim() } | Select-Object -First 1)
  } finally {
    $ErrorActionPreference = $prevPref
  }

  if (-not $foundInstall) {
    $info.status = "missing"
    $info.detail = "vswhere.exe did not find a Visual Studio installation with VC.Tools.x86.x64."
    return $info
  }

  $foundInstall = [string]$foundInstall
  $foundInstall = $foundInstall.Trim()
  if ($foundVer -and ([string]$foundVer -match '^(\d+)')) {
    $info.vsMajor = $Matches[1]
  }
  $info.source = "vswhere"
  $info.installDir = $foundInstall
  $vc64 = Join-Path $foundInstall "VC\Auxiliary\Build\vcvars64.bat"
  $vcall = Join-Path $foundInstall "VC\Auxiliary\Build\vcvarsall.bat"
  if (Test-Path -LiteralPath $vc64 -PathType Leaf) {
    $info.status = "ready"
    $info.vcvarsPath = $vc64
    $info.vcvarsArgs = ""
    $info.detail = "Resolved vcvars64.bat via vswhere.exe."
  } elseif (Test-Path -LiteralPath $vcall -PathType Leaf) {
    $info.status = "ready"
    $info.vcvarsPath = $vcall
    $info.vcvarsArgs = "x64"
    $info.detail = "Resolved vcvarsall.bat via vswhere.exe."
  } else {
    $info.status = "invalid"
    $info.detail = "vswhere returned '$foundInstall', but vcvars64.bat/vcvarsall.bat is missing."
  }
  return $info
}

function Resolve-BuildTool {
  param(
    [string]$ExplicitPath,
    [string]$Label,
    [string]$DepotDir,
    [string[]]$CandidateNames
  )
  if ($ExplicitPath) {
    return (Resolve-ValidatedPath -Value $ExplicitPath -Label $Label -MustBeFile)
  }
  if ($DepotDir) {
    foreach ($name in $CandidateNames) {
      $cand = Join-Path $DepotDir $name
      if (Test-Path -LiteralPath $cand -PathType Leaf) {
        return ([System.IO.Path]::GetFullPath($cand))
      }
    }
  }
  foreach ($name in $CandidateNames) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) {
      return $cmd.Source
    }
  }
  return $null
}

# --- Staging filter rules (aligned with scripts/package-portable.ps1 -ReleaseDir) ---

$requiredReleaseItems = @(
  @{ Name = "chrome.exe"; Type = "file" },
  @{ Name = "chrome.dll"; Type = "file" },
  @{ Name = "icudtl.dat"; Type = "file" },
  @{ Name = "locales";    Type = "dir"  }
)

$allowedRuntimeDirs = @(
  "hyphen-data",
  "IwaKeyDistribution",
  "locales",
  "MEIPreload",
  "resources"
)

$allowedRuntimeExes = @(
  "chrome.exe",
  "chrome_proxy.exe",
  "chrome_pwa_launcher.exe",
  "crashpad_handler.exe",
  "elevated_tracing_service.exe",
  "elevation_service.exe",
  "notification_helper.exe"
)

$allowedRuntimeExactFiles = @(
  "icudtl.dat",
  "vk_swiftshader_icd.json",
  "chrome.visualelementsmanifest.xml",
  "first run",
  "logo.png",
  "smalllogo.png"
)

$allowedRuntimeExtensions = @(
  ".dll",
  ".pak",
  ".bin",
  ".manifest"
)

$forbiddenExtensions = @(
  ".pdb", ".obj", ".lib", ".ninja", ".exp", ".ilk",
  ".rsp", ".d", ".stamp", ".tlog", ".lastbuildstate", ".pyc"
)

$forbiddenExactNames = @(
  ".ninja_deps", ".ninja_log",
  "cookies", "cookies-journal", "login data", "login data-journal",
  "web data", "web data-journal", "history", "history-journal",
  "local state", "my-ego-runner.state.json", ".env", "install-manifest.json",
  "gn_logs.txt", "indexer_ts_files.txt", "mobileprovisions.filelist",
  "static-roots.txt", "package.json",
  "flatc.exe", "gen-regexp-special-case.exe", "generate-version-header.exe",
  "generate_colors_info.exe", "llvm-tblgen.exe", "make_top_domain_list_variables.exe",
  "mksnapshot.exe", "nasm.exe", "proto_extras_plugin.exe", "protoc.exe",
  "protoc-gen-js.exe", "protozero_descriptor_diff.exe", "protozero_plugin.exe",
  "root_store_tool.exe", "signer_set_tool.exe", "symsrv.dll", "msdia140.dll",
  "vkicd_mock_icd.dll", "vklayer_khronos_validation.dll"
)

$forbiddenDirNames = @(
  ".git", "node_modules", "__pycache__", "userdata", "user-data", "tmp", "temp"
)

function Test-IsForbiddenStageDir {
  param([string]$DirName)
  return ($forbiddenDirNames -contains $DirName.ToLowerInvariant())
}

function Test-IsForbiddenStageFile {
  param([string]$FileName)
  $lower = $FileName.ToLowerInvariant()
  if ($forbiddenExactNames -contains $lower) { return $true }
  if ($lower.EndsWith(".pak.info")) { return $true }
  if ($lower -like ".env.*" -or $lower -like "daemon-*.json" -or $lower -like "daemon-*.lock" -or $lower -like "startup-*.lock") {
    return $true
  }
  $ext = [System.IO.Path]::GetExtension($lower)
  if ($forbiddenExtensions -contains $ext) { return $true }
  return $false
}

function Test-IsAllowedTopLevelRuntimeFile {
  param([string]$FileName)
  if (Test-IsForbiddenStageFile -FileName $FileName) { return $false }
  $lower = $FileName.ToLowerInvariant()
  if ($allowedRuntimeExactFiles -contains $lower) { return $true }
  if ($allowedRuntimeExes -contains $lower) { return $true }
  $ext = [System.IO.Path]::GetExtension($lower)
  if ($allowedRuntimeExtensions -contains $ext) { return $true }
  return $false
}

function Collect-StagePlan {
  param([Parameter(Mandatory = $true)][string]$SourceBuildDir)
  $filesToCopy = New-Object System.Collections.Generic.List[object]
  $excludedCount = 0
  $missingReq = New-Object System.Collections.Generic.List[string]

  if (-not (Test-Path -LiteralPath $SourceBuildDir -PathType Container)) {
    foreach ($req in $requiredReleaseItems) { $missingReq.Add($req.Name) }
    return [pscustomobject]@{
      sourceExists  = $false
      files         = @()
      fileCount     = 0
      totalBytes    = [int64]0
      excludedCount = 0
      missingItems  = $missingReq.ToArray()
    }
  }

  $normBuild = [System.IO.Path]::GetFullPath($SourceBuildDir).TrimEnd('\', '/')
  foreach ($req in $requiredReleaseItems) {
    $reqPath = Join-Path $normBuild $req.Name
    if ($req.Type -eq "dir") {
      if (-not (Test-Path -LiteralPath $reqPath -PathType Container)) { $missingReq.Add($req.Name) }
    } else {
      if (-not (Test-Path -LiteralPath $reqPath -PathType Leaf)) { $missingReq.Add($req.Name) }
    }
  }

  $topItems = Get-ChildItem -LiteralPath $normBuild -Force
  foreach ($item in $topItems) {
    if ($item.PSIsContainer) {
      if (($allowedRuntimeDirs -contains $item.Name) -and (-not (Test-IsForbiddenStageDir -DirName $item.Name))) {
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Unexpected link in runtime tree: $($item.FullName)" }
        $stack = New-Object System.Collections.Generic.Stack[string]
        $stack.Push($item.FullName)
        while ($stack.Count -gt 0) {
          $cur = $stack.Pop()
          foreach ($child in (Get-ChildItem -LiteralPath $cur -Force)) {
            if ($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Unexpected link in runtime tree: $($child.FullName)" }
            if ($child.PSIsContainer) {
              if (Test-IsForbiddenStageDir -DirName $child.Name) {
                $excludedCount += 1
              } else {
                $stack.Push($child.FullName)
              }
            } else {
              if (Test-IsForbiddenStageFile -FileName $child.Name) {
                $excludedCount += 1
              } else {
                $rel = $child.FullName.Substring($normBuild.Length).TrimStart('\', '/')
                $filesToCopy.Add([pscustomobject]@{
                  Source = $child.FullName
                  Relative = $rel
                  Length = [int64]$child.Length
                })
              }
            }
          }
        }
      } else {
        $excludedCount += 1
      }
    } else {
      if (Test-IsAllowedTopLevelRuntimeFile -FileName $item.Name) {
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Unexpected link in runtime tree: $($item.FullName)" }
        $filesToCopy.Add([pscustomobject]@{
          Source = $item.FullName
          Relative = $item.Name
          Length = [int64]$item.Length
        })
      } else {
        $excludedCount += 1
      }
    }
  }

  $totalBytes = [int64]0
  foreach ($entry in $filesToCopy) { $totalBytes += $entry.Length }

  return [pscustomobject]@{
    sourceExists  = $true
    files         = $filesToCopy.ToArray()
    fileCount     = $filesToCopy.Count
    totalBytes    = $totalBytes
    excludedCount = $excludedCount
    missingItems  = $missingReq.ToArray()
  }
}

# --- Main flow ---

$errors = New-Object System.Collections.Generic.List[string]

# Determine mode (dry-run/check always wins for safety).
$wantsApply = [bool]($Apply -or $MutateCheckout)
$wantsBuild = [bool]$Build
$wantsStage = [bool]$Stage
$isDryRun = [bool]($Check -or $DryRun -or (-not ($wantsApply -or $wantsBuild -or $wantsStage)))

$activeActions = New-Object System.Collections.Generic.List[string]
if ($isDryRun) {
  $activeActions.Add("check")
} else {
  if ($wantsApply) { $activeActions.Add("apply") }
  if ($wantsBuild) { $activeActions.Add("build") }
  if ($wantsStage) { $activeActions.Add("stage") }
}
$modeName = ($activeActions -join "+")

# Resolve & strictly validate inputs.
$resolvedChromiumSrc = Resolve-ValidatedPath -Value $ChromiumSrc -Label "ChromiumSrc" -MustBeDirectory
if (-not (Test-Path -LiteralPath (Join-Path $resolvedChromiumSrc ".git"))) {
  throw "Chromium git repository marker '.git' not found at '$resolvedChromiumSrc'."
}

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
  $resolvedRepoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $scriptDir))
} else {
  $resolvedRepoRoot = Resolve-ValidatedPath -Value $RepoRoot -Label "RepoRoot" -MustBeDirectory
}

$resolvedPatchesDir = if ($PatchesDir) {
  Resolve-ValidatedPath -Value $PatchesDir -Label "PatchesDir" -MustBeDirectory
} else {
  Resolve-ValidatedPath -Value (Join-Path $resolvedRepoRoot "patches") -Label "PatchesDir" -MustBeDirectory
}

$resolvedEgoNativeSrc = if ($EgoNativeSrc) {
  Resolve-ValidatedPath -Value $EgoNativeSrc -Label "EgoNativeSrc" -MustBeDirectory
} else {
  Resolve-ValidatedPath -Value (Join-Path $resolvedRepoRoot "src\ego_native") -Label "EgoNativeSrc" -MustBeDirectory
}

if ($Jobs -lt 1) {
  throw "Invalid -Jobs value '$Jobs': must be >= 1."
}

$configMap = @{
  perf = @{
    argsTemplate = Join-Path $resolvedRepoRoot "configs\args.perf-win32gb.gn"
    defaultOut   = "out\perf"
  }
  release = @{
    argsTemplate = Join-Path $resolvedRepoRoot "configs\args.release-win64gb.gn"
    defaultOut   = "out\ego-release"
  }
}
$cfgInfo = $configMap[$Config]
$resolvedArgsTemplate = [System.IO.Path]::GetFullPath($cfgInfo.argsTemplate)
$argsTemplateExists = Test-Path -LiteralPath $resolvedArgsTemplate -PathType Leaf

if ([string]::IsNullOrWhiteSpace($BuildDir)) {
  $resolvedBuildDir = [System.IO.Path]::GetFullPath((Join-Path $resolvedChromiumSrc $cfgInfo.defaultOut))
} elseif ([System.IO.Path]::IsPathRooted($BuildDir)) {
  $resolvedBuildDir = Resolve-ValidatedPath -Value $BuildDir -Label "BuildDir"
} else {
  $resolvedBuildDir = Resolve-ValidatedPath -Value (Join-Path $resolvedChromiumSrc $BuildDir) -Label "BuildDir"
}

$resolvedCliOutDir = if ($CliOutDir) {
  Resolve-ValidatedPath -Value $CliOutDir -Label "CliOutDir"
} else {
  [System.IO.Path]::GetFullPath((Join-Path $resolvedRepoRoot "out"))
}

$resolvedStagingDir = $null
if ($StagingDir) {
  $resolvedStagingDir = Resolve-ValidatedPath -Value $StagingDir -Label "StagingDir"
  if (Test-IsSubPathOrEqual -CandidatePath $resolvedStagingDir -BasePath $resolvedBuildDir) {
    throw "Invalid StagingDir '$resolvedStagingDir': must not be equal to or inside BuildDir '$resolvedBuildDir'."
  }
  if ((Normalize-ComparePath $resolvedStagingDir) -eq (Normalize-ComparePath $resolvedChromiumSrc)) {
    throw "Invalid StagingDir '$resolvedStagingDir': must not equal ChromiumSrc '$resolvedChromiumSrc'."
  }
} elseif ($wantsStage -and (-not $isDryRun)) {
  throw "-Stage requires -StagingDir."
}

$resolvedDepotTools = if ($DepotToolsDir) {
  Resolve-ValidatedPath -Value $DepotToolsDir -Label "DepotToolsDir" -MustBeDirectory
} else {
  $null
}

$resolvedGnExe = Resolve-BuildTool -ExplicitPath $GnExe -Label "GnExe" -DepotDir $resolvedDepotTools -CandidateNames @("gn.bat", "gn.exe", "gn")
$resolvedNinjaExe = Resolve-BuildTool -ExplicitPath $NinjaExe -Label "NinjaExe" -DepotDir $resolvedDepotTools -CandidateNames @("autoninja.bat", "autoninja.exe", "ninja.exe", "ninja")
$toolchain = Resolve-VsToolchain -ExplicitInstallDir $VsInstallDir -ExplicitVsWhereExe $VsWhereExe -ExplicitVcvarsPath $VcvarsPath

if ($toolchain.status -eq "invalid") {
  $errors.Add($toolchain.detail)
}

# Validate patch directory contains numbered patches.
$patchFiles = @(Get-ChildItem -LiteralPath $resolvedPatchesDir -Filter "*.patch" -File | Where-Object {
  $_.Name -match '^\d{4}-.+\.patch$'
} | Sort-Object Name)
if ($patchFiles.Count -eq 0) {
  throw "No numbered patch files (NNNN-*.patch) found in '$resolvedPatchesDir'."
}

# 1. Revision pin check (read-only).
$headRes = Invoke-NativeGit -GitArgs @("-C", $resolvedChromiumSrc, "rev-parse", "HEAD")
if ($headRes.ExitCode -ne 0) {
  throw "git rev-parse HEAD failed in '$resolvedChromiumSrc': $($headRes.Output)"
}
$actualHead = $headRes.Output.ToLowerInvariant()
$expectedNorm = $ExpectedRevision.Trim().ToLowerInvariant()
$revisionMatch = $false
if ($expectedNorm -match '^[0-9a-f]{7,40}$') {
  if ($expectedNorm.Length -eq 40) {
    $revisionMatch = ($actualHead -eq $expectedNorm)
  } else {
    $revisionMatch = $actualHead.StartsWith($expectedNorm)
  }
}

$chromeVersion = $null
$versionFile = Join-Path $resolvedChromiumSrc "chrome\VERSION"
if (Test-Path -LiteralPath $versionFile -PathType Leaf) {
  $vParts = @{}
  foreach ($line in (Get-Content -LiteralPath $versionFile)) {
    if ($line -match '^(MAJOR|MINOR|BUILD|PATCH)=(\d+)$') {
      $vParts[$Matches[1]] = $Matches[2]
    }
  }
  if ($vParts.ContainsKey("MAJOR") -and $vParts.ContainsKey("MINOR") -and $vParts.ContainsKey("BUILD") -and $vParts.ContainsKey("PATCH")) {
    $chromeVersion = "$($vParts.MAJOR).$($vParts.MINOR).$($vParts.BUILD).$($vParts.PATCH)"
  }
}

$revisionInfo = [ordered]@{
  expected     = $ExpectedRevision
  actual       = $actualHead
  chromeVersion = $chromeVersion
  match        = $revisionMatch
  skipped      = [bool]$SkipRevisionCheck
  ok           = ($revisionMatch -or [bool]$SkipRevisionCheck)
}
if (-not $revisionInfo.ok) {
  $errors.Add("Chromium revision mismatch: expected '$ExpectedRevision', got '$actualHead'.")
}

# 2. ego_native check (read-only).
$egoNativeDst = Join-Path $resolvedChromiumSrc "ego_native"
$egoNativeInfo = Inspect-EgoNativeState -SrcDir $resolvedEgoNativeSrc -DstPath $egoNativeDst -Mode $EgoNativeMode
$egoNativeNeedsCreate = ($egoNativeInfo.status -eq "missing")
if ((-not $egoNativeInfo.ok) -and (-not $egoNativeNeedsCreate)) {
  $errors.Add("ego_native check failed ($($egoNativeInfo.status)): $($egoNativeInfo.detail)")
}

# 3. Patch checks (read-only).
$patchResults = New-Object System.Collections.Generic.List[object]
$applicableCount = 0
$alreadyAppliedCount = 0
$conflictCount = 0
foreach ($pf in $patchFiles) {
  $fwd = Invoke-NativeGit -GitArgs @("-C", $resolvedChromiumSrc, "apply", "--check", "--", $pf.FullName)
  $rev = Invoke-NativeGit -GitArgs @("-C", $resolvedChromiumSrc, "apply", "--reverse", "--check", "--", $pf.FullName)
  $status = "conflict"
  $detail = ""
  if ($rev.ExitCode -eq 0 -and $fwd.ExitCode -ne 0) {
    $status = "already_applied"
    $alreadyAppliedCount += 1
    $detail = "Reverse-check passed; patch is already applied."
  } elseif ($fwd.ExitCode -eq 0 -and $rev.ExitCode -ne 0) {
    $status = "applicable"
    $applicableCount += 1
    $detail = "Forward-check passed; patch applies cleanly."
  } elseif ($fwd.ExitCode -eq 0 -and $rev.ExitCode -eq 0) {
    $status = "no_op"
    $detail = "Both forward and reverse checks passed (empty or no-op patch)."
  } else {
    $status = "conflict"
    $conflictCount += 1
    $detail = "forward='$($fwd.Output)' reverse='$($rev.Output)'"
    $errors.Add("Patch conflict: $($pf.Name) ($detail)")
  }
  $patchResults.Add([ordered]@{
    name        = $pf.Name
    path        = $pf.FullName
    status      = $status
    forwardOk   = ($fwd.ExitCode -eq 0)
    reverseOk   = ($rev.ExitCode -eq 0)
    appliedNow  = $false
    detail      = $detail
  })
}

# 4. Build plan (C++ CLI + Chromium GN/Ninja).
$cliSources = @(
  (Join-Path $resolvedEgoNativeSrc "my_ego_cli_win.cc"),
  (Join-Path $resolvedEgoNativeSrc "ipc_protocol.cc")
)
$smokeSources = @(
  (Join-Path $resolvedEgoNativeSrc "standalone_m1_server.cc"),
  (Join-Path $resolvedEgoNativeSrc "ipc_protocol.cc"),
  (Join-Path $resolvedEgoNativeSrc "ego_ipc_server_win.cc")
)
$requiredCliSources = @($cliSources)
if ($BuildSmokeServer) { $requiredCliSources += $smokeSources }
$missingCliSources = @($requiredCliSources | Select-Object -Unique | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) })

$cliObjDir = Join-Path $resolvedCliOutDir "obj"
$cliExePath = Join-Path $resolvedCliOutDir "my-ego.exe"
$smokeExePath = Join-Path $resolvedCliOutDir "m1_pipe_server.exe"

$vcvarsCall = if ($toolchain.vcvarsPath) {
  if ($toolchain.vcvarsArgs) {
    "call `"$($toolchain.vcvarsPath)`" $($toolchain.vcvarsArgs) >nul"
  } else {
    "call `"$($toolchain.vcvarsPath)`" >nul"
  }
} else {
  "call `"<vcvars64.bat>`" >nul"
}
$quotedCliSrc = ($cliSources | ForEach-Object { "`"$_`"" }) -join " "
$cliCompileCmd = "cl.exe /nologo /std:c++20 /EHsc /W4 /WX /O2 /utf-8 /DEGO_NATIVE_STANDALONE /I`"$resolvedEgoNativeSrc`" /Fo`"$cliObjDir\\`" /Fe:`"$cliExePath`" $quotedCliSrc"
$cliFullCmd = "$vcvarsCall && $cliCompileCmd"
if ($BuildSmokeServer) {
  $quotedSmokeSrc = ($smokeSources | ForEach-Object { "`"$_`"" }) -join " "
  $smokeCompileCmd = "cl.exe /nologo /std:c++20 /EHsc /W4 /WX /O2 /utf-8 /DEGO_NATIVE_STANDALONE /I`"$resolvedEgoNativeSrc`" /Fo`"$cliObjDir\\`" /Fe:`"$smokeExePath`" $quotedSmokeSrc"
  $cliFullCmd = "$cliFullCmd && $smokeCompileCmd"
}

$gnDisplay = if ($resolvedGnExe) { $resolvedGnExe } else { "gn" }
$ninjaDisplay = if ($resolvedNinjaExe) { $resolvedNinjaExe } else { "autoninja" }
$gnGenCmd = "`"$gnDisplay`" gen `"$resolvedBuildDir`""
$ninjaBuildCmd = "`"$ninjaDisplay`" -C `"$resolvedBuildDir`" -j $Jobs chrome"

$envPlan = [ordered]@{
  DEPOT_TOOLS_WIN_TOOLCHAIN = "0"
  GYP_MSVS_OVERRIDE_PATH    = $toolchain.installDir
  vs2022_install            = $toolchain.installDir
  clearVars                 = @("INCLUDE", "LIB", "LIBPATH")
  prependPath               = $resolvedDepotTools
}

$planInfo = [ordered]@{
  config             = $Config
  argsTemplate       = $resolvedArgsTemplate
  argsTemplateExists = $argsTemplateExists
  buildDir           = $resolvedBuildDir
  jobs               = $Jobs
  env                = $envPlan
  gnGenCommand       = $gnGenCmd
  ninjaBuildCommand  = $ninjaBuildCmd
  cliOutputDir       = $resolvedCliOutDir
  cliExe             = $cliExePath
  smokeExe           = if ($BuildSmokeServer) { $smokeExePath } else { $null }
  missingCliSources  = $missingCliSources
  cliBuildCommand    = $cliFullCmd
  wouldCreateEgoNative = $egoNativeNeedsCreate
  wouldApplyPatches    = @($patchResults | Where-Object { $_.status -eq "applicable" } | ForEach-Object { $_.name })
}

# 5. Staging inspection (read-only).
$stagingInfo = $null
if ($resolvedStagingDir -or $wantsStage) {
  $stagePlan = Collect-StagePlan -SourceBuildDir $resolvedBuildDir
  $stagingInfo = [ordered]@{
    enabled       = $wantsStage
    executed      = $false
    sourceDir     = $resolvedBuildDir
    stagingDir    = $resolvedStagingDir
    sourceExists  = $stagePlan.sourceExists
    plannedFiles  = $stagePlan.fileCount
    plannedBytes  = $stagePlan.totalBytes
    excludedCount = $stagePlan.excludedCount
    missingItems  = $stagePlan.missingItems
    ok            = ($stagePlan.missingItems.Count -eq 0)
  }
}

# --- Mutating phases (strictly opt-in) ---

if (-not $isDryRun) {
  # Guard: refuse Build/Stage if checkout mutation is needed without explicit -Apply/-MutateCheckout.
  $checkoutNeedsMutation = ($egoNativeNeedsCreate -or ($applicableCount -gt 0))
  if ($checkoutNeedsMutation -and (-not $wantsApply)) {
    $errors.Add("Chromium checkout requires setup (ego_native missing=$egoNativeNeedsCreate, applicable patches=$applicableCount); pass -Apply or -MutateCheckout explicitly.")
  }

  # Execute -Apply / -MutateCheckout only if no errors so far.
  if ($wantsApply -and $errors.Count -eq 0) {
    if ($egoNativeNeedsCreate) {
      if ($EgoNativeMode -eq "copy") {
        Copy-DirectoryClean -SourceDir $resolvedEgoNativeSrc -DestinationDir $egoNativeDst
      } else {
        New-Item -ItemType Junction -Path $egoNativeDst -Target $resolvedEgoNativeSrc | Out-Null
      }
      $egoNativeInfo = Inspect-EgoNativeState -SrcDir $resolvedEgoNativeSrc -DstPath $egoNativeDst -Mode $EgoNativeMode
      if (-not $egoNativeInfo.ok) {
        $errors.Add("ego_native verification after setup failed: $($egoNativeInfo.detail)")
      }
    }

    if ($errors.Count -eq 0) {
      foreach ($p in $patchResults) {
        if ($p.status -ne "applicable") { continue }
        $ap = Invoke-NativeGit -GitArgs @("-C", $resolvedChromiumSrc, "apply", "--", $p.path)
        if ($ap.ExitCode -ne 0) {
          $errors.Add("git apply failed for $($p.name): $($ap.Output)")
          $p.status = "apply_failed"
          $p.detail = $ap.Output
          break
        }
        $revVerify = Invoke-NativeGit -GitArgs @("-C", $resolvedChromiumSrc, "apply", "--reverse", "--check", "--", $p.path)
        if ($revVerify.ExitCode -ne 0) {
          $errors.Add("Post-apply reverse-check failed for $($p.name): $($revVerify.Output)")
          $p.status = "verify_failed"
          $p.detail = $revVerify.Output
          break
        }
        $p.status = "applied"
        $p.reverseOk = $true
        $p.appliedNow = $true
        $p.detail = "Applied cleanly and verified with --reverse --check."
      }
    }
  }

  # Execute -Build only if explicitly requested and no errors so far.
  if ($wantsBuild -and $errors.Count -eq 0) {
    if ($toolchain.status -ne "ready") {
      $errors.Add("Cannot run -Build: VS toolchain is not ready ($($toolchain.detail)).")
    }
    if (-not $resolvedGnExe) {
      $errors.Add("Cannot run -Build: gn executable not found (pass -GnExe or -DepotToolsDir).")
    }
    if (-not $resolvedNinjaExe) {
      $errors.Add("Cannot run -Build: autoninja/ninja executable not found (pass -NinjaExe or -DepotToolsDir).")
    }
    if (-not $argsTemplateExists) {
      $errors.Add("Cannot run -Build: args template not found at '$resolvedArgsTemplate'.")
    }
    if ($missingCliSources.Count -gt 0) {
      $errors.Add("Cannot run -Build: missing C++ CLI sources: $($missingCliSources -join ', ')")
    }

    if ($errors.Count -eq 0) {
      if (-not (Test-Path -LiteralPath $resolvedBuildDir)) {
        New-Item -ItemType Directory -Path $resolvedBuildDir -Force | Out-Null
      }
      $destArgsGn = Join-Path $resolvedBuildDir "args.gn"
      if (-not (Test-Path -LiteralPath $destArgsGn -PathType Leaf)) {
        Copy-Item -LiteralPath $resolvedArgsTemplate -Destination $destArgsGn -Force
      }

      $savedEnv = @{
        PATH                      = $env:Path
        DEPOT_TOOLS_WIN_TOOLCHAIN = $env:DEPOT_TOOLS_WIN_TOOLCHAIN
        GYP_MSVS_OVERRIDE_PATH    = $env:GYP_MSVS_OVERRIDE_PATH
        vs2022_install            = $env:vs2022_install
        INCLUDE                   = $env:INCLUDE
        LIB                       = $env:LIB
        LIBPATH                   = $env:LIBPATH
      }
      # GN searches upward from the working directory for .gn. The source
      # archive can live on a different volume from the Chromium checkout.
      Push-Location -LiteralPath $resolvedChromiumSrc
      try {
        if ($resolvedDepotTools) {
          $env:Path = "$resolvedDepotTools;$env:Path"
        }
        $env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"
        if ($toolchain.installDir) {
          $env:GYP_MSVS_OVERRIDE_PATH = $toolchain.installDir
          $env:vs2022_install = $toolchain.installDir
        }
        Remove-Item Env:INCLUDE, Env:LIB, Env:LIBPATH -ErrorAction SilentlyContinue

        & $resolvedGnExe gen $resolvedBuildDir | Out-Host
        if ($LASTEXITCODE -ne 0) {
          throw "gn gen failed with exit code $LASTEXITCODE."
        }
        & $resolvedNinjaExe -C $resolvedBuildDir -j $Jobs chrome | Out-Host
        if ($LASTEXITCODE -ne 0) {
          throw "ninja build failed with exit code $LASTEXITCODE."
        }

        New-Item -ItemType Directory -Path $resolvedCliOutDir -Force | Out-Null
        New-Item -ItemType Directory -Path $cliObjDir -Force | Out-Null
        & cmd.exe /d /s /c $cliFullCmd | Out-Host
        if ($LASTEXITCODE -ne 0) {
          throw "cl.exe C++ CLI build failed with exit code $LASTEXITCODE."
        }
      } finally {
        Pop-Location
        $env:Path = $savedEnv.PATH
        $env:DEPOT_TOOLS_WIN_TOOLCHAIN = $savedEnv.DEPOT_TOOLS_WIN_TOOLCHAIN
        $env:GYP_MSVS_OVERRIDE_PATH = $savedEnv.GYP_MSVS_OVERRIDE_PATH
        $env:vs2022_install = $savedEnv.vs2022_install
        if ($null -ne $savedEnv.INCLUDE) { $env:INCLUDE = $savedEnv.INCLUDE }
        if ($null -ne $savedEnv.LIB) { $env:LIB = $savedEnv.LIB }
        if ($null -ne $savedEnv.LIBPATH) { $env:LIBPATH = $savedEnv.LIBPATH }
      }
    }
  }

  # Execute -Stage only if explicitly requested and no errors so far.
  if ($wantsStage -and $errors.Count -eq 0) {
    $stagePlan = Collect-StagePlan -SourceBuildDir $resolvedBuildDir
    if ($stagePlan.missingItems.Count -gt 0) {
      $errors.Add("Cannot stage from '$resolvedBuildDir': missing required items: $($stagePlan.missingItems -join ', ')")
    } else {
      if (-not (Test-Path -LiteralPath $resolvedStagingDir)) {
        New-Item -ItemType Directory -Path $resolvedStagingDir -Force | Out-Null
      }
      # Preflight every existing destination before writing the first file.
      # Never follow a directory junction or file link in an old staging tree.
      $checked = @{}
      foreach ($entry in $stagePlan.files) {
        $stagePathToInspect = $resolvedStagingDir
        foreach ($part in @("") + ($entry.Relative -split '[\\/]')) {
          if ($part) { $stagePathToInspect = Join-Path $stagePathToInspect $part }
          if ($checked.ContainsKey($stagePathToInspect)) { continue }
          $checked[$stagePathToInspect] = $true
          if (Test-Path -LiteralPath $stagePathToInspect) {
            $existing = Get-Item -LiteralPath $stagePathToInspect -Force
            if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
              throw "Unexpected link in staging destination: $stagePathToInspect"
            }
          }
        }
      }
      foreach ($entry in $stagePlan.files) {
        $destPath = Join-Path $resolvedStagingDir $entry.Relative
        $destParent = Split-Path -Parent $destPath
        if (-not (Test-Path -LiteralPath $destParent)) {
          New-Item -ItemType Directory -Path $destParent -Force | Out-Null
        }
        Copy-Item -LiteralPath $entry.Source -Destination $destPath -Force
      }
      $stagedMissing = @()
      foreach ($req in $requiredReleaseItems) {
        $checkPath = Join-Path $resolvedStagingDir $req.Name
        if ($req.Type -eq "dir") {
          if (-not (Test-Path -LiteralPath $checkPath -PathType Container)) { $stagedMissing += $req.Name }
        } else {
          if (-not (Test-Path -LiteralPath $checkPath -PathType Leaf)) { $stagedMissing += $req.Name }
        }
      }
      $stagingInfo.executed = $true
      $stagingInfo.missingItems = $stagedMissing
      $stagingInfo.ok = ($stagedMissing.Count -eq 0)
      if ($stagedMissing.Count -gt 0) {
        $errors.Add("Staging verification failed: missing $($stagedMissing -join ', ') in '$resolvedStagingDir'.")
      }
    }
  }
}

$ok = ($errors.Count -eq 0)
$report = [ordered]@{
  ok        = $ok
  mode      = $modeName
  dryRun    = $isDryRun
  revision  = $revisionInfo
  egoNative = $egoNativeInfo
  patches   = $patchResults.ToArray()
  toolchain = $toolchain
  config    = $Config
  plan      = $planInfo
  staging   = $stagingInfo
  errors    = $errors.ToArray()
}

if ($Json) {
  Write-Output ($report | ConvertTo-Json -Depth 8)
} else {
  if ($ok) {
    Write-Output ("BUILD_NATIVE_OK mode={0} config={1} rev={2} patches={3} egoNative={4} toolchain={5}" -f $modeName, $Config, $actualHead.Substring(0, 10), $patchResults.Count, $egoNativeInfo.status, $toolchain.status)
  } else {
    Write-Output ("BUILD_NATIVE_FAIL mode={0} errors={1}" -f $modeName, $errors.Count)
    foreach ($e in $errors) {
      Write-Output (" - {0}" -f $e)
    }
  }
}

if (-not $ok) {
  exit 1
}
exit 0
