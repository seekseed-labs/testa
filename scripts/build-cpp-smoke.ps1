<#
.SYNOPSIS
  Builds the standalone Win32 C++20 Milestone-1 Named Pipe IPC server and CLI
  (`out/m1_pipe_server.exe` and `out/my-ego.exe`).

.DESCRIPTION
  Zero external or Chromium dependencies — compiles with MSVC `cl.exe`.
  Resolves the Visual Studio x64 environment from an explicit `-VcvarsPath`
  override, `-VsInstallDir`, standard VS environment variables (`VSINSTALLDIR`,
  `VCINSTALLDIR`), or `vswhere.exe`.
#>

[CmdletBinding()]
param(
  [string]$VcvarsPath = "",
  [string]$VsInstallDir = "",
  [string]$VsWhereExe = "",
  [switch]$Check
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-FullExistingPath {
  param(
    [Parameter(Mandatory = $true)][string]$Value,
    [Parameter(Mandatory = $true)][string]$Label,
    [switch]$MustBeDirectory,
    [switch]$MustBeFile
  )
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "Invalid $Label path: value is empty or whitespace."
  }
  foreach ($ch in [System.IO.Path]::GetInvalidPathChars()) {
    if ($Value.IndexOf($ch) -ge 0) {
      throw "Invalid $Label path '$Value': contains illegal path character."
    }
  }
  $full = [System.IO.Path]::GetFullPath($Value)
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
  return $full
}

function Find-VcvarsInDir {
  param(
    [Parameter(Mandatory = $true)][string]$BaseDir,
    [Parameter(Mandatory = $true)][string]$SubDir,
    [Parameter(Mandatory = $true)][string]$Source
  )
  $auxDir = Join-Path $BaseDir $SubDir
  $vc64 = Join-Path $auxDir "vcvars64.bat"
  if (Test-Path -LiteralPath $vc64 -PathType Leaf) {
    return [pscustomobject]@{
      Path   = [System.IO.Path]::GetFullPath($vc64)
      Args   = ""
      Source = $Source
    }
  }
  $vcall = Join-Path $auxDir "vcvarsall.bat"
  if (Test-Path -LiteralPath $vcall -PathType Leaf) {
    return [pscustomobject]@{
      Path   = [System.IO.Path]::GetFullPath($vcall)
      Args   = "x64"
      Source = $Source
    }
  }
  return $null
}

function Resolve-VsVcvars {
  param(
    [string]$ExplicitVcvarsPath,
    [string]$ExplicitVsInstallDir,
    [string]$ExplicitVsWhereExe
  )

  if (-not [string]::IsNullOrWhiteSpace($ExplicitVcvarsPath)) {
    $resolved = Resolve-FullExistingPath -Value $ExplicitVcvarsPath -Label "VcvarsPath" -MustBeFile
    $leaf = [System.IO.Path]::GetFileName($resolved).ToLowerInvariant()
    $vcArgs = if ($leaf -eq "vcvarsall.bat") { "x64" } else { "" }
    return [pscustomobject]@{
      Path   = $resolved
      Args   = $vcArgs
      Source = "explicit-vcvars"
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($ExplicitVsInstallDir)) {
    $vsRoot = Resolve-FullExistingPath -Value $ExplicitVsInstallDir -Label "VsInstallDir" -MustBeDirectory
    $found = Find-VcvarsInDir -BaseDir $vsRoot -SubDir "VC\Auxiliary\Build" -Source "explicit-install-dir"
    if (-not $found) {
      throw "Neither vcvars64.bat nor vcvarsall.bat found under '$vsRoot\VC\Auxiliary\Build'."
    }
    return $found
  }

  if (-not [string]::IsNullOrWhiteSpace($env:VSINSTALLDIR)) {
    $vsEnvDir = [System.IO.Path]::GetFullPath($env:VSINSTALLDIR)
    if (Test-Path -LiteralPath $vsEnvDir -PathType Container) {
      $found = Find-VcvarsInDir -BaseDir $vsEnvDir -SubDir "VC\Auxiliary\Build" -Source "env:VSINSTALLDIR"
      if ($found) { return $found }
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($env:VCINSTALLDIR)) {
    $vcEnvDir = [System.IO.Path]::GetFullPath($env:VCINSTALLDIR)
    if (Test-Path -LiteralPath $vcEnvDir -PathType Container) {
      $found = Find-VcvarsInDir -BaseDir $vcEnvDir -SubDir "Auxiliary\Build" -Source "env:VCINSTALLDIR"
      if ($found) { return $found }
    }
  }

  $vsWhereCandidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($ExplicitVsWhereExe)) {
    $vsWhereCandidates.Add((Resolve-FullExistingPath -Value $ExplicitVsWhereExe -Label "VsWhereExe" -MustBeFile))
  } else {
    if (${env:ProgramFiles(x86)}) {
      $vsWhereCandidates.Add((Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"))
    }
    if ($env:ProgramFiles) {
      $vsWhereCandidates.Add((Join-Path $env:ProgramFiles "Microsoft Visual Studio\Installer\vswhere.exe"))
    }
    $pathCmd = Get-Command vswhere.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pathCmd -and $pathCmd.Source) {
      $vsWhereCandidates.Add($pathCmd.Source)
    }
  }

  foreach ($cand in $vsWhereCandidates) {
    if (-not (Test-Path -LiteralPath $cand -PathType Leaf)) { continue }
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      $installPath = (@(& $cand -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null) |
        Where-Object { $_ -and $_.Trim() } |
        Select-Object -First 1)
    } finally {
      $ErrorActionPreference = $prevPref
    }
    if ($installPath) {
      $found = Find-VcvarsInDir -BaseDir ([string]$installPath).Trim() -SubDir "VC\Auxiliary\Build" -Source "vswhere"
      if ($found) { return $found }
    }
  }

  throw "Unable to locate Visual Studio x64 build tools (vcvars64.bat / vcvarsall.bat). Pass -VcvarsPath, -VsInstallDir, or -VsWhereExe, or set VSINSTALLDIR / VCINSTALLDIR."
}

$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$RepoRoot = Split-Path -Parent $scriptDir
$SrcDir = Join-Path $RepoRoot "src\ego_native"
$OutDir = Join-Path $RepoRoot "out"
$ObjDir = Join-Path $OutDir "obj"
$ServerExe = Join-Path $OutDir "m1_pipe_server.exe"
$CliExe = Join-Path $OutDir "my-ego.exe"

$vsInfo = Resolve-VsVcvars -ExplicitVcvarsPath $VcvarsPath -ExplicitVsInstallDir $VsInstallDir -ExplicitVsWhereExe $VsWhereExe

$ServerSources = @(
  (Join-Path $SrcDir "standalone_m1_server.cc"),
  (Join-Path $SrcDir "ipc_protocol.cc"),
  (Join-Path $SrcDir "ego_ipc_server_win.cc")
)
$CliSources = @(
  (Join-Path $SrcDir "my_ego_cli_win.cc"),
  (Join-Path $SrcDir "ipc_protocol.cc")
)

foreach ($src in ($ServerSources + $CliSources | Select-Object -Unique)) {
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Missing C++ source file: $src"
  }
}

if ($Check) {
  Write-Host ("[build-cpp-smoke] CHECK OK: vcvars='{0}' (source={1}, args='{2}')" -f $vsInfo.Path, $vsInfo.Source, $vsInfo.Args)
  exit 0
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
New-Item -ItemType Directory -Force -Path $ObjDir | Out-Null

$QuotedServerSources = ($ServerSources | ForEach-Object { "`"$_`"" }) -join " "
$QuotedCliSources = ($CliSources | ForEach-Object { "`"$_`"" }) -join " "
$VcvarsCall = if ([string]::IsNullOrEmpty($vsInfo.Args)) {
  "call `"$($vsInfo.Path)`""
} else {
  "call `"$($vsInfo.Path)`" $($vsInfo.Args)"
}
$CmdLine = "$VcvarsCall >nul && cl.exe /nologo /std:c++20 /EHsc /W4 /WX /O2 /utf-8 /DEGO_NATIVE_STANDALONE /I`"$SrcDir`" /Fo`"$ObjDir\\`" /Fe:`"$ServerExe`" $QuotedServerSources && cl.exe /nologo /std:c++20 /EHsc /W4 /WX /O2 /utf-8 /DEGO_NATIVE_STANDALONE /I`"$SrcDir`" /Fo`"$ObjDir\\`" /Fe:`"$CliExe`" $QuotedCliSources"

Write-Host ("[build-cpp-smoke] Using {0} ({1})" -f $vsInfo.Path, $vsInfo.Source)
Write-Host "[build-cpp-smoke] Compiling $ServerExe & $CliExe ..."
& cmd.exe /d /s /c $CmdLine
if ($LASTEXITCODE -ne 0) {
  throw "cl.exe failed with exit code $LASTEXITCODE"
}

foreach ($bin in @($ServerExe, $CliExe)) {
  if (-not (Test-Path -LiteralPath $bin -PathType Leaf)) {
    throw "Expected output binary missing: $bin"
  }
  $Item = Get-Item -LiteralPath $bin
  Write-Host ("[build-cpp-smoke] OK: {0} ({1:N0} bytes)" -f $Item.FullName, $Item.Length)
}
