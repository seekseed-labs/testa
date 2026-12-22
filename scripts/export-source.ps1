<#
.SYNOPSIS
  Deterministic standalone curated source exporter for `my-ego`.

.DESCRIPTION
  Produces a reproducible source ZIP archive containing ONLY the curated
  allowlist of `my-ego` sources, tests, patches, configs, extension assets,
  safe scripts, documentation, `LICENSE` (MIT License for `my-ego` original
  code), upstream pin metadata (`UPSTREAM_PINS.json`), upstream `ego-lite`
  MIT license (`THIRD_PARTY/ego-lite-LICENSE.txt`), `SHA256SUMS`, and
  canonical `manifest.json`.

  Note: `my-ego` original code is licensed under the MIT License
  (`Copyright (c) 2026 my-ego contributors`). Upstream and third-party rights
  remain with their respective authors; `THIRD_PARTY/ego-lite-LICENSE.txt`
  is attributed to upstream `ego-lite`.

  Guarantees:
  - Byte-identical ZIP and manifest SHA256 across repeated runs on identical
    inputs (Ordinal-sorted POSIX paths, fixed UTC timestamp 2026-01-01T00:00:00Z,
    fixed POSIX mode 0100644, UTF-8 no-BOM, LF line endings).
  - Strict path containment (rejects traversal and symlink/junction escapes).
  - Hard fail on secret/credential files or secret key patterns in allowlisted
    directories, missing required files, upstream pin/license mismatches, or
    developer machine path/username/hostname leaks in generated metadata.
  - Excludes `.git`, `out`, `dist`, `node_modules`, `notes` (incl. `notes/phase7`),
    `bench/results`, caches, binaries, logs, `scripts/babe-sync-release.mjs`,
    and unlisted scripts.
  - Supports `-Check` (read-only validation, zero writes) and `-VerifyArchive`
    (validates an existing ZIP archive against containment, hygiene, manifest,
    and per-entry SHA256 hashes).
#>

[CmdletBinding()]
param(
  [string]$SourceRoot = "",
  [string]$OutputZip = "",
  [string]$ManifestOut = "",
  [string]$UpstreamLicensePath = "",
  [string]$EgoLiteRoot = "",
  [string]$ChromiumSrc = "",
  [string]$VerifyArchive = "",
  [switch]$Check,
  [switch]$Json,
  [switch]$NoSidecars
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# ---------------------------------------------------------------------------
# Pinned upstream reference metadata (verified read-only; no dev paths)
# ---------------------------------------------------------------------------
$Pins = [ordered]@{
  chromium = [ordered]@{
    head    = "a259e88d3501a6d234a6757f4940f66f07d52db2"
    version = "161.0.8205.0"
  }
  egoLite = [ordered]@{
    upstreamRepo             = "citrolabs/ego-lite"
    upstreamCompatibleCommit = "f35c16543da6c8239d20b640a4b1288395e9dda2"
    upstreamMainCommit       = "1d6c2e61c99f445f97c5ab1e91b47ee86f207ff9"
    windowsUnitTestsBranch   = "fix/windows-unit-tests"
    windowsUnitTestsCommit   = "9a74090053513ce5307a658e3bce12a9f67e9024"
    sdkPackageName           = "ego-browser-v2"
    sdkPackageVersion        = "0.1.0"
    sdkBundlePath            = "package/ego-browser/dist/out/index.js"
    sdkBundleBytes           = 927563
    sdkBundleSha256          = "8e045025fe3fe623ecb8621afa6a3f95e635486f79b436bf648edf40b97bb08e"
    license                  = "MIT"
    licenseCopyright         = "Copyright (c) 2026 CitroLabs"
    licenseBytes             = 1066
    licenseSha256            = "325b6f26ca9452fcfb81cc6f52e3889573a7c141e9d07ab35f678b7d95d48e52"
  }
}

$FixedTimestampUtc = New-Object System.DateTimeOffset(2026, 1, 1, 0, 0, 0, [System.TimeSpan]::Zero)
$FixedTimestampIso = "2026-01-01T00:00:00Z"
$FixedPosixFileAttr = [int](0x81A40000)
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$Utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)
$OrdinalComparer = [System.StringComparer]::Ordinal

$LicenseStatus = [ordered]@{
  myEgo                      = "MIT"
  myEgoLicensePath           = "LICENSE"
  myEgoNote                  = "my-ego original code is licensed under the MIT License (Copyright (c) 2026 my-ego contributors). Upstream and third-party rights remain with their respective authors."
  upstreamEgoLite            = "MIT"
  upstreamEgoLiteLicensePath = "THIRD_PARTY/ego-lite-LICENSE.txt"
}

# ---------------------------------------------------------------------------
# Curated allowlist & strict denylist definitions
# ---------------------------------------------------------------------------
$AllowlistedDocs = @(
  "architecture.md",
  "build-windows.md",
  "ipc-protocol.md",
  "privacy.md",
  "third-party.md",
  "upstream-notices.md"
)

$AllowlistedScripts = @(
  "run-official-e2e.mjs",
  "build-cpp-smoke.ps1",
  "build-native.ps1",
  "export-chromium-patches.ps1",
  "export-source.ps1",
  "package-portable.ps1"
)

$SkillFiles = @("skills/my-ego/SKILL.md", "skills/my-ego/agents/openai.yaml")

$AllowlistedBenchFiles = @(
  "README.md",
  "efficiency.mjs",
  "efficiency.test.mjs",
  "fixture-server.mjs",
  "live.mjs",
  "rounds.mjs",
  "rounds.test.mjs"
)

$RequiredPaths = @(
  "LICENSE",
  "README.md",
  "docs/architecture.md",
  "docs/build-windows.md",
  "docs/ipc-protocol.md",
  "docs/privacy.md",
  "docs/third-party.md",
  "configs/args.dev-win32gb.gn",
  "configs/args.perf-win32gb.gn",
  "configs/args.release-win64gb.gn",
  "src/ego_native/BUILD.gn",
  "src/ego_native/ego_cdp_bridge.cc",
  "src/ego_native/ego_ipc_server_win.cc",
  "src/ego_native/ego_shell_host.cc",
  "src/ego_native/ipc_protocol.cc",
  "src/ego_native/ipc_protocol.h",
  "src/ego_native/my_ego_cli_win.cc",
  "patches/0001-chrome-browser-ego-host.patch",
  "patches/0002-chrome-permission-choosers.patch",
  "patches/0003-content-shell-and-ax-combiner.patch",
  "patches/0004-sandbox-and-branding.patch",
  "extensions/chrome-sync-bridge/README.md",
  "extensions/chrome-sync-bridge/manifest.json",
  "extensions/chrome-sync-bridge/popup.html",
  "extensions/chrome-sync-bridge/popup.js",
  "runtime/cli.mjs",
  "runtime/daemon.mjs",
  "runtime/ego-shim.mjs",
  "runtime/frame-pointer.mjs",
  "runtime/page-find.mjs",
  "runtime/launch-my-ego.mjs",
  "runtime/my-ego-cli.mjs",
  "runtime/phase7-reproduce.test.mjs",
  "runtime/phase7-source.test.mjs",
  "runtime/protocol.mjs",
  "runtime/tray-host.ps1",
  "scripts/build-native.ps1",
  "scripts/export-source.ps1",
  "scripts/package-portable.ps1",
  "bench/fixture-server.mjs"
)

$AllowlistedSourceDirs = @(
  "skills",
  "bench",
  "configs",
  "docs",
  "extensions",
  "patches",
  "runtime",
  "scripts",
  "src"
)

$ForbiddenDirSegments = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(
    ".git", ".hg", ".svn", "node_modules", "out", "dist", "notes", "phase7",
    "userdata", "cache", "logs", "tmp", "temp", "secrets", "credentials",
    ".ssh", ".gnupg", ".aws", ".azure", "results", "__pycache__", "coverage"
  ),
  [System.StringComparer]::OrdinalIgnoreCase
)

$ForbiddenBinaryExtensions = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(
    ".exe", ".dll", ".pdb", ".obj", ".lib", ".exp", ".ilk", ".pch",
    ".so", ".dylib", ".a", ".o", ".node", ".zip", ".tar", ".gz", ".7z",
    ".rar", ".msi", ".dmg", ".ninja", ".ninja_deps", ".ninja_log",
    ".pyc", ".pyo", ".log", ".dump", ".dmp", ".sqlite", ".db",
    ".bak", ".swp", ".tmp", ".cache", ".lock"
  ),
  [System.StringComparer]::OrdinalIgnoreCase
)

$ForbiddenScriptNames = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(
    "babe-sync-release.mjs",
    "ab-ego-vs-myego.mjs",
    "doctor.ps1",
    "env.ps1",
    "hydrogen-live-qa.mjs"
  ),
  [System.StringComparer]::OrdinalIgnoreCase
)

$NativeSourceExtensions = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(".cc", ".h", ".gn", ".gni", ".c", ".hpp", ".mm"),
  [System.StringComparer]::OrdinalIgnoreCase
)

$ExtensionAssetExtensions = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(".json", ".html", ".js", ".css", ".md", ".svg", ".png"),
  [System.StringComparer]::OrdinalIgnoreCase
)

$RuntimeExtensions = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(".mjs", ".ps1"),
  [System.StringComparer]::OrdinalIgnoreCase
)

$TextScanExtensions = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@(".md", ".yaml", ".txt", ".json", ".mjs", ".js", ".ps1", ".cc", ".c", ".h", ".hpp", ".mm", ".gn", ".gni", ".patch", ".html", ".css", ".svg"),
  [System.StringComparer]::OrdinalIgnoreCase
)

$SecretContentPatterns = @(
  [ordered]@{ name = "private_key_pem"; regex = '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----' },
  [ordered]@{ name = "aws_access_key";  regex = '\bAKIA[0-9A-Z]{16}\b' },
  [ordered]@{ name = "github_classic";  regex = '\bghp_[A-Za-z0-9]{36}\b' },
  [ordered]@{ name = "github_pat";      regex = '\bgithub_pat_[A-Za-z0-9_]{60,}\b' },
  [ordered]@{ name = "slack_token";     regex = '\bxox[baprs]-[A-Za-z0-9-]{24,}\b' },
  [ordered]@{ name = "openai_key";      regex = '\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b' }
)

$GenericIdentityWords = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@("user", "users", "root", "admin", "administrator", "system", "runner", "build", "app", "ego", "bin", "win", "test", "node", "default", "local", "host", "localhost"),
  [System.StringComparer]::OrdinalIgnoreCase
)

$GeneratedPaths = [System.Collections.Generic.HashSet[string]]::new(
  [string[]]@("UPSTREAM_PINS.json", "THIRD_PARTY/ego-lite-LICENSE.txt", "SHA256SUMS", "manifest.json"),
  [System.StringComparer]::Ordinal
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
function Get-Sha256Hex {
  param([byte[]]$Bytes)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($Bytes)
    return ([System.BitConverter]::ToString($hash)).Replace("-", "").ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function ConvertTo-CanonicalJson {
  param(
    [object]$Value,
    [int]$Indent = 0
  )
  $pad = " " * ($Indent * 2)
  $childPad = " " * (($Indent + 1) * 2)

  if ($null -eq $Value) {
    return "null"
  }
  if ($Value -is [bool]) {
    if ($Value) { return "true" } else { return "false" }
  }
  if ($Value -is [int] -or $Value -is [long] -or $Value -is [uint32] -or $Value -is [uint64] -or $Value -is [double] -or $Value -is [decimal]) {
    return [System.Convert]::ToString($Value, [System.Globalization.CultureInfo]::InvariantCulture)
  }
  if ($Value -is [string]) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    for ($i = 0; $i -lt $Value.Length; $i++) {
      $ch = $Value[$i]
      $code = [int]$ch
      switch ($code) {
        0x22 { [void]$sb.Append('\"') }
        0x5C { [void]$sb.Append('\\') }
        0x08 { [void]$sb.Append('\b') }
        0x0C { [void]$sb.Append('\f') }
        0x0A { [void]$sb.Append('\n') }
        0x0D { [void]$sb.Append('\r') }
        0x09 { [void]$sb.Append('\t') }
        default {
          if ($code -lt 0x20) {
            [void]$sb.AppendFormat([System.Globalization.CultureInfo]::InvariantCulture, '\u{0:x4}', $code)
          } else {
            [void]$sb.Append($ch)
          }
        }
      }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
  }
  if ($Value -is [System.Collections.IDictionary]) {
    $keys = @($Value.Keys)
    if ($keys.Count -eq 0) { return "{}" }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($k in $keys) {
      $ks = ConvertTo-CanonicalJson -Value ([string]$k) -Indent 0
      $vs = ConvertTo-CanonicalJson -Value $Value[$k] -Indent ($Indent + 1)
      $lines.Add($childPad + $ks + ": " + $vs)
    }
    return "{`n" + ($lines -join ",`n") + "`n" + $pad + "}"
  }
  if ($Value -is [System.Collections.IEnumerable]) {
    $items = New-Object System.Collections.Generic.List[string]
    foreach ($item in $Value) {
      $items.Add($childPad + (ConvertTo-CanonicalJson -Value $item -Indent ($Indent + 1)))
    }
    if ($items.Count -eq 0) { return "[]" }
    return "[`n" + ($items -join ",`n") + "`n" + $pad + "]"
  }
  return (ConvertTo-CanonicalJson -Value ([string]$Value) -Indent $Indent)
}

function Normalize-RelPosixPath {
  param([string]$RelPath)
  if ([string]::IsNullOrWhiteSpace($RelPath)) {
    throw "Empty relative path is not allowed."
  }
  if ($RelPath.IndexOf([char]0) -ge 0) {
    throw "Null byte in path '$RelPath' is not allowed."
  }
  $norm = $RelPath.Replace("\", "/")
  if ($norm.StartsWith("/") -or $norm -match '^[A-Za-z]:') {
    throw "Absolute or drive-prefixed archive path rejected: '$RelPath'"
  }
  $segments = $norm.Split("/")
  foreach ($seg in $segments) {
    if ($seg -eq "" -or $seg -eq "." -or $seg -eq "..") {
      throw "Invalid or traversal path segment in '$RelPath'"
    }
    if ($seg -match '[\x00-\x1F]') {
      throw "Control character in path '$RelPath' is not allowed."
    }
  }
  return ($segments -join "/")
}

function Assert-NoReparseAndContained {
  param(
    [string]$RootFullPath,
    [string]$CandidateFullPath,
    [string]$Label
  )
  $rootTrim = $RootFullPath.TrimEnd("\", "/")
  $rootWithSep = $rootTrim + [System.IO.Path]::DirectorySeparatorChar
  $candFull = [System.IO.Path]::GetFullPath($CandidateFullPath)
  if (-not $candFull.StartsWith($rootWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Path containment violation ($Label): escapes source root."
  }
  $rel = $candFull.Substring($rootWithSep.Length)
  $null = Normalize-RelPosixPath -RelPath $rel

  $parts = $rel.Split([char[]]@('\', '/'), [System.StringSplitOptions]::RemoveEmptyEntries)
  $cur = $rootTrim
  foreach ($part in $parts) {
    $cur = Join-Path $cur $part
    if (Test-Path -LiteralPath $cur) {
      $item = Get-Item -LiteralPath $cur -Force
      if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        $relNorm = $rel.Replace("\", "/")
        throw "Reparse point (symlink/junction) rejected inside workspace: '$relNorm'"
      }
    }
  }
  return $candFull
}

function Test-ForbiddenDirSegment {
  param([string]$RelPosixPath)
  $parts = $RelPosixPath.Split("/")
  for ($i = 0; $i -lt ($parts.Length - 1); $i++) {
    if ($ForbiddenDirSegments.Contains($parts[$i])) {
      return $parts[$i]
    }
  }
  return $null
}

function Test-SecretFileName {
  param([string]$RelPosixPath)
  $leaf = $RelPosixPath.Split("/")[-1]
  $lower = $leaf.ToLowerInvariant()
  if ($lower -eq ".env" -or $lower.StartsWith(".env.") -or $lower.EndsWith(".env")) { return $true }
  foreach ($ext in @(".pem", ".key", ".pfx", ".p12", ".crt", ".kdbx")) {
    if ($lower.EndsWith($ext)) { return $true }
  }
  if ($lower -eq "id_rsa" -or $lower.StartsWith("id_rsa.") -or $lower -eq "id_ed25519" -or $lower.StartsWith("id_ed25519.")) {
    return $true
  }
  if ($lower -in @("credentials.json", "cookies", "login data", "web data", "history", "bookmarks", "local state")) {
    return $true
  }
  if ($leaf -match '(?i)(^|[._-])(secret|secrets|credential|credentials|private[-_]?key|api[-_]?key|auth[-_]?token|access[-_]?token)([._-]|$)') {
    return $true
  }
  return $false
}

function Assert-NoSecretContent {
  param(
    [string]$RelPosixPath,
    [byte[]]$Bytes
  )
  $ext = [System.IO.Path]::GetExtension($RelPosixPath)
  if (-not $TextScanExtensions.Contains($ext)) { return }
  $text = $null
  try {
    $text = $Utf8Strict.GetString($Bytes)
  } catch {
    return
  }
  foreach ($pat in $SecretContentPatterns) {
    if ($text -match $pat.regex) {
      throw "Secret pattern '$($pat.name)' detected in allowlisted file: '$RelPosixPath'"
    }
  }
}

function Get-DeveloperIdentityTokens {
  $tokens = New-Object System.Collections.Generic.List[string]
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $candidates = @($env:USERNAME, $env:USER, $env:COMPUTERNAME)
  try { $candidates += [System.Net.Dns]::GetHostName() } catch { }
  foreach ($c in $candidates) {
    if ([string]::IsNullOrWhiteSpace($c)) { continue }
    $trim = $c.Trim()
    if ($trim.Length -lt 3) { continue }
    if ($GenericIdentityWords.Contains($trim)) { continue }
    if ($seen.Add($trim)) {
      $tokens.Add($trim)
    }
  }
  return $tokens
}

function Assert-NoDevPathLeaks {
  param(
    [string]$Label,
    [string]$Text
  )
  if ($Text -match '(?<![A-Za-z0-9])[A-Za-z]:[\\/]') {
    throw "Developer drive path leaked in $Label."
  }
  if ($Text -match '[\\/]+(Users|home)[\\/]+[^\\/\s"'']+') {
    throw "Developer home directory path leaked in $Label."
  }
  if ($Text -match '\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+') {
    throw "UNC path leaked in $Label."
  }
  if ($Text -match '(?i)(babe-sync-release|lan-babeyana|notes[\\/]+phase7)') {
    throw "Forbidden internal reference leaked in $Label."
  }
  foreach ($tok in (Get-DeveloperIdentityTokens)) {
    $escaped = [regex]::Escape($tok)
    if ($Text -match "(?i)(?<![A-Za-z0-9_-])$escaped(?![A-Za-z0-9_-])") {
      throw "Developer username/hostname token leaked in $Label."
    }
  }
}

function Test-AllowedArchiveEntryPath {
  param([string]$EntryPath)
  $norm = Normalize-RelPosixPath -RelPath $EntryPath
  if ($GeneratedPaths.Contains($norm)) { return $true }
  if ($null -ne (Test-ForbiddenDirSegment -RelPosixPath $norm)) { return $false }
  if (Test-SecretFileName -RelPosixPath $norm) { return $false }
  $ext = [System.IO.Path]::GetExtension($norm)
  if ($ForbiddenBinaryExtensions.Contains($ext)) { return $false }

  if ($norm -ceq "LICENSE" -or $norm -eq "README.md") { return $true }
  if ($SkillFiles -ccontains $norm) { return $true }

  $parts = $norm.Split("/")
  if ($parts.Length -eq 2 -and $parts[0] -eq "docs") {
    return ($AllowlistedDocs -contains $parts[1])
  }
  if ($parts.Length -eq 2 -and $parts[0] -eq "scripts") {
    if ($ForbiddenScriptNames.Contains($parts[1]) -or $parts[1] -match '(?i)^babe[-_]') { return $false }
    return ($AllowlistedScripts -contains $parts[1])
  }
  if ($parts.Length -eq 2 -and $parts[0] -eq "bench") {
    return ($AllowlistedBenchFiles -contains $parts[1])
  }
  if ($parts.Length -eq 2 -and $parts[0] -eq "configs") {
    return ($ext.Equals(".gn", [System.StringComparison]::OrdinalIgnoreCase))
  }
  if ($parts.Length -eq 2 -and $parts[0] -eq "runtime") {
    return $RuntimeExtensions.Contains($ext)
  }
  if ($parts.Length -ge 3 -and $parts[0] -eq "src" -and $parts[1] -eq "ego_native") {
    return $NativeSourceExtensions.Contains($ext)
  }
  if ($parts.Length -eq 2 -and $parts[0] -eq "patches") {
    return ($ext.Equals(".patch", [System.StringComparison]::OrdinalIgnoreCase))
  }
  if ($parts.Length -eq 3 -and $parts[0] -eq "patches" -and $parts[1] -eq "chromium") {
    return ($ext.Equals(".md", [System.StringComparison]::OrdinalIgnoreCase))
  }
  if ($parts.Length -ge 3 -and $parts[0] -eq "extensions" -and $parts[1] -eq "chrome-sync-bridge") {
    return $ExtensionAssetExtensions.Contains($ext)
  }
  return $false
}

function Assert-MyEgoLicenseText {
  param(
    [byte[]]$Bytes,
    [string]$Label
  )
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) {
    throw "$Label is empty; expected standard MIT License text for my-ego."
  }
  $text = $null
  try {
    $text = $Utf8Strict.GetString($Bytes)
  } catch {
    throw "$Label is not valid UTF-8."
  }
  if (
    $text -notmatch '(?m)^MIT License\r?$' -or
    $text -notmatch 'Permission is hereby granted, free of charge' -or
    $text -notmatch 'Copyright \(c\).*my-ego contributors'
  ) {
    throw "$Label does not contain expected my-ego MIT License text (Copyright (c) ... my-ego contributors)."
  }
}

function Resolve-UpstreamLicense {
  param(
    [string]$RootPath,
    [string]$ExplicitLicensePath,
    [string]$ExplicitEgoLiteRoot
  )
  $resolvedPath = ""
  if (-not [string]::IsNullOrWhiteSpace($ExplicitLicensePath)) {
    $resolvedPath = [System.IO.Path]::GetFullPath($ExplicitLicensePath)
  } elseif (-not [string]::IsNullOrWhiteSpace($ExplicitEgoLiteRoot)) {
    $resolvedPath = [System.IO.Path]::GetFullPath((Join-Path $ExplicitEgoLiteRoot "LICENSE"))
  } elseif (Test-Path -LiteralPath (Join-Path $RootPath "THIRD_PARTY\ego-lite-LICENSE.txt") -PathType Leaf) {
    # An unpacked export contains this exact pinned license. Repacking it
    # should not require a sibling Git checkout or access to a network.
    $resolvedPath = Join-Path $RootPath "THIRD_PARTY\ego-lite-LICENSE.txt"
    $null = Assert-NoReparseAndContained -RootFullPath $RootPath -CandidateFullPath $resolvedPath -Label "bundled upstream license"
  } else {
    $parent = Split-Path -Parent $RootPath
    if (-not [string]::IsNullOrWhiteSpace($parent)) {
      $resolvedPath = [System.IO.Path]::GetFullPath((Join-Path $parent "ego-lite\LICENSE"))
    }
  }
  if ([string]::IsNullOrWhiteSpace($resolvedPath) -or -not (Test-Path -LiteralPath $resolvedPath -PathType Leaf)) {
    throw "Upstream ego-lite MIT LICENSE file not found. Pass -UpstreamLicensePath or -EgoLiteRoot."
  }
  $bytes = [System.IO.File]::ReadAllBytes($resolvedPath)
  $sha = Get-Sha256Hex -Bytes $bytes
  # A Windows checkout may have CRLF. Accept only the previously verified
  # byte sequence, then verify and ship the exact LF bytes from the Git blob.
  if ($bytes.Length -eq 1087 -and $sha -eq "e5715cb0fc3f51d5db967b9c68983a0c32ff877d4382fa8cdda47dcf3d73b117") {
    $bytes = $Utf8NoBom.GetBytes($Utf8Strict.GetString($bytes).Replace("`r`n", "`n"))
    $sha = Get-Sha256Hex -Bytes $bytes
  }
  if ($sha -ne $Pins.egoLite.licenseSha256 -or $bytes.Length -ne $Pins.egoLite.licenseBytes) {
    throw "Upstream ego-lite LICENSE pin mismatch: got $($bytes.Length) bytes / $sha, expected $($Pins.egoLite.licenseBytes) bytes / $($Pins.egoLite.licenseSha256)."
  }
  return @{ Bytes = $bytes; Sha256 = $sha }
}

function Invoke-GitReadOnly {
  param(
    [string]$RepoPath,
    [string[]]$GitArgs
  )
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $out = & git -C $RepoPath @GitArgs 2>$null
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  return @{ ExitCode = $code; Output = (($out | Out-String).Trim()) }
}

function Assert-OptionalRepoPins {
  param(
    [string]$ChromiumPath,
    [string]$EgoLitePath
  )
  if (-not [string]::IsNullOrWhiteSpace($ChromiumPath)) {
    $cFull = [System.IO.Path]::GetFullPath($ChromiumPath)
    $res = Invoke-GitReadOnly -RepoPath $cFull -GitArgs @("rev-parse", "HEAD")
    if ($res.ExitCode -ne 0) {
      throw "Failed to read Chromium HEAD via git -C (exit $($res.ExitCode))."
    }
    $headStr = $res.Output.ToLowerInvariant()
    if ($headStr -ne $Pins.chromium.head) {
      throw "Chromium HEAD pin mismatch: got $headStr, expected $($Pins.chromium.head)."
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($EgoLitePath)) {
    $eFull = [System.IO.Path]::GetFullPath($EgoLitePath)
    # Check what was actually checked out. Upstream users should be able to
    # build detached at the public commit without the Windows test branch.
    $res = Invoke-GitReadOnly -RepoPath $eFull -GitArgs @("rev-parse", "--verify", "HEAD")
    $head = $res.Output.ToLowerInvariant()
    if ($res.ExitCode -ne 0 -or $head -notin @($Pins.egoLite.upstreamCompatibleCommit, $Pins.egoLite.windowsUnitTestsCommit)) {
      throw "ego-lite HEAD pin mismatch: expected $($Pins.egoLite.upstreamCompatibleCommit) or $($Pins.egoLite.windowsUnitTestsCommit)."
    }
    $sdkPath = Join-Path $eFull ($Pins.egoLite.sdkBundlePath.Replace("/", "\"))
    if (-not (Test-Path -LiteralPath $sdkPath -PathType Leaf)) {
      throw "ego-lite SDK bundle missing at expected relative path '$($Pins.egoLite.sdkBundlePath)'."
    }
    $sdkBytes = [System.IO.File]::ReadAllBytes($sdkPath)
    $sdkSha = Get-Sha256Hex -Bytes $sdkBytes
    if ($sdkSha -ne $Pins.egoLite.sdkBundleSha256 -or $sdkBytes.Length -ne $Pins.egoLite.sdkBundleBytes) {
      throw "ego-lite SDK bundle pin mismatch: got $($sdkBytes.Length) bytes / $sdkSha, expected $($Pins.egoLite.sdkBundleBytes) bytes / $($Pins.egoLite.sdkBundleSha256)."
    }
  }
}

function Add-ZipEntryDeterministic {
  param(
    [System.IO.Compression.ZipArchive]$Archive,
    [string]$EntryPath,
    [byte[]]$Bytes
  )
  $entry = $Archive.CreateEntry($EntryPath, [System.IO.Compression.CompressionLevel]::Optimal)
  $entry.LastWriteTime = $FixedTimestampUtc
  $entry.ExternalAttributes = $FixedPosixFileAttr
  $stream = $entry.Open()
  try {
    if ($Bytes.Length -gt 0) {
      $stream.Write($Bytes, 0, $Bytes.Length)
    }
  } finally {
    $stream.Dispose()
  }
}

function Test-ExistingArchive {
  param([string]$ArchivePath)
  $full = [System.IO.Path]::GetFullPath($ArchivePath)
  if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
    throw "Archive not found: '$full'"
  }
  $zipBytes = [System.IO.File]::ReadAllBytes($full)
  $zipSha = Get-Sha256Hex -Bytes $zipBytes

  $archive = [System.IO.Compression.ZipFile]::OpenRead($full)
  try {
    $seenNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $entryData = @{}
    foreach ($entry in $archive.Entries) {
      $rawName = $entry.FullName
      if ($rawName.EndsWith("/")) {
        throw "Unexpected directory entry in archive: '$rawName'"
      }
      if ($rawName.Contains("\")) {
        throw "Non-POSIX backslash in archive entry: '$rawName'"
      }
      $norm = Normalize-RelPosixPath -RelPath $rawName
      if (-not $seenNames.Add($norm)) {
        throw "Duplicate archive entry: '$norm'"
      }
      Assert-NoDevPathLeaks -Label "archive entry name '$norm'" -Text $norm
      if (-not (Test-AllowedArchiveEntryPath -EntryPath $norm)) {
        throw "Forbidden or non-allowlisted entry in archive: '$norm'"
      }
      $ms = New-Object System.IO.MemoryStream
      $es = $entry.Open()
      try {
        $es.CopyTo($ms)
        $bytes = $ms.ToArray()
      } finally {
        $es.Dispose()
        $ms.Dispose()
      }
      if ($norm -ne "THIRD_PARTY/ego-lite-LICENSE.txt") {
        Assert-NoSecretContent -RelPosixPath $norm -Bytes $bytes
      }
      $entryData[$norm] = $bytes
    }

    foreach ($gen in @("UPSTREAM_PINS.json", "THIRD_PARTY/ego-lite-LICENSE.txt", "SHA256SUMS", "manifest.json")) {
      if (-not $entryData.ContainsKey($gen)) {
        throw "Archive missing required generated entry: '$gen'"
      }
    }

    $pinsText = $Utf8Strict.GetString($entryData["UPSTREAM_PINS.json"])
    $sumsText = $Utf8Strict.GetString($entryData["SHA256SUMS"])
    $manifestText = $Utf8Strict.GetString($entryData["manifest.json"])

    Assert-NoDevPathLeaks -Label "UPSTREAM_PINS.json" -Text $pinsText
    Assert-NoDevPathLeaks -Label "SHA256SUMS" -Text $sumsText
    Assert-NoDevPathLeaks -Label "manifest.json" -Text $manifestText

    $pinsObj = $pinsText | ConvertFrom-Json
    if ($pinsObj.licenseStatus.myEgo -ne "MIT") { throw "Invalid UPSTREAM_PINS.json licenseStatus.myEgo (must be MIT)." }
    $pinsLicPathProp = $pinsObj.licenseStatus.PSObject.Properties["myEgoLicensePath"]
    if ($null -eq $pinsLicPathProp -or [string]$pinsLicPathProp.Value -ne "LICENSE") {
      throw "Invalid UPSTREAM_PINS.json licenseStatus.myEgoLicensePath (must be LICENSE)."
    }

    $manifestObj = $manifestText | ConvertFrom-Json
    if ($manifestObj.schemaVersion -ne 1) { throw "Unsupported manifest schemaVersion." }
    if ($manifestObj.licenseStatus.myEgo -ne "MIT") { throw "Invalid licenseStatus.myEgo (must be MIT)." }
    $myEgoLicPathProp = $manifestObj.licenseStatus.PSObject.Properties["myEgoLicensePath"]
    if ($null -eq $myEgoLicPathProp -or [string]$myEgoLicPathProp.Value -ne "LICENSE") {
      throw "Invalid licenseStatus.myEgoLicensePath (must be LICENSE)."
    }
    if ($manifestObj.licenseStatus.upstreamEgoLite -ne "MIT") { throw "Invalid licenseStatus.upstreamEgoLite (must be MIT)." }
    if ($manifestObj.upstreamPins.chromium.head -ne $Pins.chromium.head) { throw "Archive Chromium HEAD pin mismatch." }
    if ($manifestObj.upstreamPins.egoLite.upstreamCompatibleCommit -ne $Pins.egoLite.upstreamCompatibleCommit) { throw "Archive ego-lite compatible commit mismatch." }
    if ($manifestObj.upstreamPins.egoLite.windowsUnitTestsCommit -ne $Pins.egoLite.windowsUnitTestsCommit) { throw "Archive ego-lite fix/windows-unit-tests commit mismatch." }
    if ($manifestObj.upstreamPins.egoLite.sdkBundleSha256 -ne $Pins.egoLite.sdkBundleSha256) { throw "Archive ego-lite SDK bundle SHA256 mismatch." }

    $licSha = Get-Sha256Hex -Bytes $entryData["THIRD_PARTY/ego-lite-LICENSE.txt"]
    foreach ($pinSet in @($pinsObj.pins, $manifestObj.upstreamPins)) {
      if ($pinSet.egoLite.licenseSha256 -ne $Pins.egoLite.licenseSha256 -or
          $pinSet.egoLite.licenseBytes -ne $Pins.egoLite.licenseBytes) {
        throw "Archive upstream ego-lite LICENSE metadata mismatch."
      }
    }
    if ($licSha -ne $Pins.egoLite.licenseSha256) { throw "Archive upstream ego-lite LICENSE SHA256 mismatch." }

    if (-not $entryData.ContainsKey("LICENSE")) {
      throw "Archive missing required file: 'LICENSE'"
    }
    Assert-MyEgoLicenseText -Bytes $entryData["LICENSE"] -Label "Archive LICENSE"

    $manifestPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    foreach ($f in $manifestObj.files) {
      $fp = [string]$f.path
      if (-not $manifestPaths.Add($fp)) { throw "Duplicate file path in manifest.json: '$fp'" }
      if (-not $entryData.ContainsKey($fp)) { throw "Manifest references missing archive entry: '$fp'" }
      $actualBytes = $entryData[$fp]
      $actualSha = Get-Sha256Hex -Bytes $actualBytes
      if ($actualSha -ne ([string]$f.sha256)) { throw "SHA256 mismatch for '$fp'." }
      if ($actualBytes.Length -ne ([int64]$f.size)) { throw "Size mismatch for '$fp'." }
    }

    foreach ($k in $entryData.Keys) {
      if ($k -eq "manifest.json" -or $k -eq "SHA256SUMS") { continue }
      if (-not $manifestPaths.Contains($k)) { throw "Archive entry not listed in manifest.json: '$k'" }
    }

    foreach ($req in $RequiredPaths) {
      if (-not $manifestPaths.Contains($req)) { throw "Archive missing required file: '$req'" }
    }

    $computedTree = Get-Sha256Hex -Bytes $entryData["SHA256SUMS"]
    if ($computedTree -ne ([string]$manifestObj.summary.contentTreeSha256)) {
      throw "manifest.json summary.contentTreeSha256 mismatch."
    }
    $expectedSumLines = New-Object System.Collections.Generic.List[string]
    $manifestByPath = @{}
    foreach ($f in $manifestObj.files) {
      $manifestByPath[[string]$f.path] = [string]$f.sha256
    }
    $sortedManifestPaths = @($manifestByPath.Keys)
    [System.Array]::Sort($sortedManifestPaths, $OrdinalComparer)
    foreach ($mp in $sortedManifestPaths) {
      $expectedSumLines.Add("$($manifestByPath[$mp])  $mp")
    }
    $expectedSumsText = ($expectedSumLines -join "`n") + "`n"
    if ($sumsText -ne $expectedSumsText) {
      throw "SHA256SUMS contents do not match manifest.json entries."
    }

    $manifestSha = Get-Sha256Hex -Bytes $entryData["manifest.json"]
    return [ordered]@{
      mode              = "verify-archive"
      ok                = $true
      archiveSha256     = $zipSha
      archiveBytes      = $zipBytes.Length
      manifestSha256    = $manifestSha
      contentTreeSha256 = $computedTree
      fileCount         = $manifestObj.summary.fileCount
      totalBytes        = $manifestObj.summary.totalBytes
    }
  } finally {
    $archive.Dispose()
  }
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
if (-not [string]::IsNullOrWhiteSpace($VerifyArchive)) {
  $verifyResult = Test-ExistingArchive -ArchivePath $VerifyArchive
  if ($Json) {
    Write-Output (ConvertTo-CanonicalJson -Value $verifyResult)
  } else {
    Write-Output ("[export-source] VERIFY OK: {0} files, contentTreeSha256={1}, manifestSha256={2}, archiveSha256={3}" -f `
      $verifyResult.fileCount, $verifyResult.contentTreeSha256, $verifyResult.manifestSha256, $verifyResult.archiveSha256)
  }
  exit 0
}

if ([string]::IsNullOrWhiteSpace($SourceRoot)) {
  $SourceRoot = Split-Path -Parent $PSScriptRoot
}
$SourceRoot = [System.IO.Path]::GetFullPath($SourceRoot)
if (-not (Test-Path -LiteralPath $SourceRoot -PathType Container)) {
  throw "SourceRoot does not exist: '$SourceRoot'"
}

if ([string]::IsNullOrWhiteSpace($OutputZip)) {
  $OutputZip = Join-Path $SourceRoot "dist\my-ego-source.zip"
}
$OutputZip = [System.IO.Path]::GetFullPath($OutputZip)

# Prevent writing output archive into any allowlisted source directory.
if (-not $Check) {
  $srcTrim = $SourceRoot.TrimEnd("\", "/") + [System.IO.Path]::DirectorySeparatorChar
  if ($OutputZip.StartsWith($srcTrim, [System.StringComparison]::OrdinalIgnoreCase)) {
    $outRel = $OutputZip.Substring($srcTrim.Length).Replace("\", "/")
    $topSeg = $outRel.Split("/")[0]
    if ($AllowlistedSourceDirs -contains $topSeg) {
      throw "Refusing to write OutputZip inside allowlisted source directory '$topSeg'."
    }
  }
}

Assert-OptionalRepoPins -ChromiumPath $ChromiumSrc -EgoLitePath $EgoLiteRoot
$upstreamLic = Resolve-UpstreamLicense -RootPath $SourceRoot -ExplicitLicensePath $UpstreamLicensePath -ExplicitEgoLiteRoot $EgoLiteRoot

# Collect curated files with strict containment and hygiene enforcement.
$collected = @{} # relPosix -> @{ Category; FullPath; Bytes; Sha256; Size }
$excludedCounts = [ordered]@{
  forbiddenDir     = 0
  binaryOrArtifact = 0
  unlistedScript   = 0
  unlistedBench    = 0
  unlistedDoc      = 0
  unlistedOther    = 0
}

function Register-CandidateFile {
  param(
    [string]$FullPath,
    [string]$Category
  )
  $checkedFull = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $FullPath -Label $Category
  $rootWithSep = $SourceRoot.TrimEnd("\", "/") + [System.IO.Path]::DirectorySeparatorChar
  $relPosix = Normalize-RelPosixPath -RelPath $checkedFull.Substring($rootWithSep.Length)

  $badDir = Test-ForbiddenDirSegment -RelPosixPath $relPosix
  if ($null -ne $badDir) {
    $excludedCounts.forbiddenDir += 1
    return
  }
  if (Test-SecretFileName -RelPosixPath $relPosix) {
    throw "Secret/credential filename rejected inside allowlisted directory: '$relPosix'"
  }
  $ext = [System.IO.Path]::GetExtension($relPosix)
  if ($ForbiddenBinaryExtensions.Contains($ext)) {
    $excludedCounts.binaryOrArtifact += 1
    return
  }

  $bytes = [System.IO.File]::ReadAllBytes($checkedFull)
  Assert-NoSecretContent -RelPosixPath $relPosix -Bytes $bytes
  Assert-NoDevPathLeaks -Label "archive entry name '$relPosix'" -Text $relPosix

  $collected[$relPosix] = @{
    Category = $Category
    FullPath = $checkedFull
    Bytes    = $bytes
    Size     = $bytes.Length
    Sha256   = (Get-Sha256Hex -Bytes $bytes)
  }
}

# Check top-level directory entries for excluded dirs count (do not descend into notes/ or .git/).
foreach ($top in (Get-ChildItem -LiteralPath $SourceRoot -Force)) {
  if ($top.PSIsContainer) {
    if ($ForbiddenDirSegments.Contains($top.Name)) {
      $excludedCounts.forbiddenDir += 1
    }
  } else {
    if ($top.Name -ceq "LICENSE") {
      Register-CandidateFile -FullPath $top.FullName -Category "license"
    } elseif ($top.Name -eq "README.md") {
      Register-CandidateFile -FullPath $top.FullName -Category "docs"
    } elseif ($ForbiddenBinaryExtensions.Contains($top.Extension)) {
      $excludedCounts.binaryOrArtifact += 1
    } else {
      $excludedCounts.unlistedOther += 1
    }
  }
}

# docs/: explicit allowlist only
$docsDir = Join-Path $SourceRoot "docs"
if (Test-Path -LiteralPath $docsDir -PathType Container) {
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $docsDir -Label "docs"
  foreach ($item in (Get-ChildItem -LiteralPath $docsDir -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label "docs"
    if ($item.PSIsContainer) {
      if ($ForbiddenDirSegments.Contains($item.Name)) { $excludedCounts.forbiddenDir += 1 }
      else { $excludedCounts.unlistedDoc += 1 }
      continue
    }
    if ($AllowlistedDocs -contains $item.Name) {
      Register-CandidateFile -FullPath $item.FullName -Category "docs"
    } else {
      $excludedCounts.unlistedDoc += 1
    }
  }
}

foreach ($relativeFile in $SkillFiles) {
  $skillPath = Join-Path $SourceRoot $relativeFile
  if (Test-Path -LiteralPath $skillPath -PathType Leaf) {
    Register-CandidateFile -FullPath $skillPath -Category "skill"
  }
}

# scripts/: explicit allowlist only (never glob)
$scriptsDir = Join-Path $SourceRoot "scripts"
if (Test-Path -LiteralPath $scriptsDir -PathType Container) {
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $scriptsDir -Label "scripts"
  foreach ($item in (Get-ChildItem -LiteralPath $scriptsDir -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label "scripts"
    if ($item.PSIsContainer) {
      if ($ForbiddenDirSegments.Contains($item.Name)) { $excludedCounts.forbiddenDir += 1 }
      else { $excludedCounts.unlistedScript += 1 }
      continue
    }
    if ($ForbiddenScriptNames.Contains($item.Name) -or $item.Name -match '(?i)^babe[-_]') {
      $excludedCounts.unlistedScript += 1
      continue
    }
    if ($AllowlistedScripts -contains $item.Name) {
      Register-CandidateFile -FullPath $item.FullName -Category "scripts"
    } else {
      $excludedCounts.unlistedScript += 1
    }
  }
}

# bench/: explicit allowlist only (never bench/results/)
$benchDir = Join-Path $SourceRoot "bench"
if (Test-Path -LiteralPath $benchDir -PathType Container) {
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $benchDir -Label "bench"
  foreach ($item in (Get-ChildItem -LiteralPath $benchDir -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label "bench"
    if ($item.PSIsContainer) {
      if ($ForbiddenDirSegments.Contains($item.Name)) { $excludedCounts.forbiddenDir += 1 }
      else { $excludedCounts.unlistedBench += 1 }
      continue
    }
    if ($AllowlistedBenchFiles -contains $item.Name) {
      Register-CandidateFile -FullPath $item.FullName -Category "bench"
    } else {
      $excludedCounts.unlistedBench += 1
    }
  }
}

# configs/: direct *.gn only
$configsDir = Join-Path $SourceRoot "configs"
if (Test-Path -LiteralPath $configsDir -PathType Container) {
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $configsDir -Label "configs"
  foreach ($item in (Get-ChildItem -LiteralPath $configsDir -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label "configs"
    if ($item.PSIsContainer) {
      $excludedCounts.unlistedOther += 1
      continue
    }
    if (Test-SecretFileName -RelPosixPath ("configs/" + $item.Name)) {
      throw "Secret/credential filename rejected inside allowlisted directory: 'configs/$($item.Name)'"
    }
    if ($item.Extension.Equals(".gn", [System.StringComparison]::OrdinalIgnoreCase)) {
      Register-CandidateFile -FullPath $item.FullName -Category "configs"
    } elseif ($ForbiddenBinaryExtensions.Contains($item.Extension)) {
      $excludedCounts.binaryOrArtifact += 1
    } else {
      $excludedCounts.unlistedOther += 1
    }
  }
}

# runtime/: direct *.mjs and *.ps1 only
$runtimeDir = Join-Path $SourceRoot "runtime"
if (Test-Path -LiteralPath $runtimeDir -PathType Container) {
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $runtimeDir -Label "runtime"
  foreach ($item in (Get-ChildItem -LiteralPath $runtimeDir -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label "runtime"
    if ($item.PSIsContainer) {
      if ($ForbiddenDirSegments.Contains($item.Name)) { $excludedCounts.forbiddenDir += 1 }
      else { $excludedCounts.unlistedOther += 1 }
      continue
    }
    if (Test-SecretFileName -RelPosixPath ("runtime/" + $item.Name)) {
      throw "Secret/credential filename rejected inside allowlisted directory: 'runtime/$($item.Name)'"
    }
    if ($ForbiddenBinaryExtensions.Contains($item.Extension)) {
      $excludedCounts.binaryOrArtifact += 1
    } elseif ($RuntimeExtensions.Contains($item.Extension)) {
      Register-CandidateFile -FullPath $item.FullName -Category "runtime"
    } else {
      $excludedCounts.unlistedOther += 1
    }
  }
}

# Recursive safe collector for strictly scoped directories
function Collect-ScopedDirectory {
  param(
    [string]$DirFullPath,
    [string]$Category,
    [System.Collections.Generic.HashSet[string]]$AllowedExts,
    [switch]$TopLevelOnly
  )
  if (-not (Test-Path -LiteralPath $DirFullPath -PathType Container)) { return }
  $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $DirFullPath -Label $Category
  $rootWithSep = $SourceRoot.TrimEnd("\", "/") + [System.IO.Path]::DirectorySeparatorChar
  foreach ($item in (Get-ChildItem -LiteralPath $DirFullPath -Force)) {
    $null = Assert-NoReparseAndContained -RootFullPath $SourceRoot -CandidateFullPath $item.FullName -Label $Category
    if ($item.PSIsContainer) {
      if ($ForbiddenDirSegments.Contains($item.Name)) {
        $excludedCounts.forbiddenDir += 1
        continue
      }
      if (-not $TopLevelOnly) {
        Collect-ScopedDirectory -DirFullPath $item.FullName -Category $Category -AllowedExts $AllowedExts
      } else {
        $excludedCounts.unlistedOther += 1
      }
      continue
    }
    $relPosix = Normalize-RelPosixPath -RelPath $item.FullName.Substring($rootWithSep.Length)
    if (Test-SecretFileName -RelPosixPath $relPosix) {
      throw "Secret/credential filename rejected inside allowlisted directory: '$relPosix'"
    }
    if ($ForbiddenBinaryExtensions.Contains($item.Extension)) {
      $excludedCounts.binaryOrArtifact += 1
    } elseif ($AllowedExts.Contains($item.Extension)) {
      Register-CandidateFile -FullPath $item.FullName -Category $Category
    } else {
      $excludedCounts.unlistedOther += 1
    }
  }
}

Collect-ScopedDirectory -DirFullPath (Join-Path $SourceRoot "src\ego_native") -Category "native" -AllowedExts $NativeSourceExtensions
Collect-ScopedDirectory -DirFullPath (Join-Path $SourceRoot "extensions\chrome-sync-bridge") -Category "extensions" -AllowedExts $ExtensionAssetExtensions

$patchExts = [System.Collections.Generic.HashSet[string]]::new([string[]]@(".patch"), [System.StringComparer]::OrdinalIgnoreCase)
$patchNoteExts = [System.Collections.Generic.HashSet[string]]::new([string[]]@(".md"), [System.StringComparer]::OrdinalIgnoreCase)
Collect-ScopedDirectory -DirFullPath (Join-Path $SourceRoot "patches") -Category "patches" -AllowedExts $patchExts -TopLevelOnly
$patchesChromiumDir = Join-Path $SourceRoot "patches\chromium"
if (Test-Path -LiteralPath $patchesChromiumDir -PathType Container) {
  # Adjust unlistedOther count if patches/chromium was counted by TopLevelOnly above
  if ($excludedCounts.unlistedOther -gt 0) { $excludedCounts.unlistedOther -= 1 }
  Collect-ScopedDirectory -DirFullPath $patchesChromiumDir -Category "patches" -AllowedExts $patchNoteExts -TopLevelOnly
}

# Validate all required allowlisted files are present.
$missingRequired = New-Object System.Collections.Generic.List[string]
foreach ($req in $RequiredPaths) {
  if (-not $collected.ContainsKey($req)) {
    $missingRequired.Add($req)
  }
}
if ($missingRequired.Count -gt 0) {
  throw ("Missing required allowlisted file(s): " + ($missingRequired -join ", "))
}
Assert-MyEgoLicenseText -Bytes $collected["LICENSE"].Bytes -Label "LICENSE"

# Add synthetic generated entries (upstream metadata + upstream MIT license).
$upstreamPinsObj = [ordered]@{
  schemaVersion = 1
  project       = "my-ego"
  licenseStatus = $LicenseStatus
  pins          = $Pins
}
$upstreamPinsText = (ConvertTo-CanonicalJson -Value $upstreamPinsObj) + "`n"
$upstreamPinsBytes = $Utf8NoBom.GetBytes($upstreamPinsText)
Assert-NoDevPathLeaks -Label "UPSTREAM_PINS.json" -Text $upstreamPinsText

$collected["UPSTREAM_PINS.json"] = @{
  Category = "metadata"
  FullPath = $null
  Bytes    = $upstreamPinsBytes
  Size     = $upstreamPinsBytes.Length
  Sha256   = (Get-Sha256Hex -Bytes $upstreamPinsBytes)
}

$collected["THIRD_PARTY/ego-lite-LICENSE.txt"] = @{
  Category = "third-party-license"
  FullPath = $null
  Bytes    = $upstreamLic.Bytes
  Size     = $upstreamLic.Bytes.Length
  Sha256   = $upstreamLic.Sha256
}

# Sort entries deterministically (ASCII Ordinal) and build SHA256SUMS + manifest.json.
$sortedPaths = @($collected.Keys)
[System.Array]::Sort($sortedPaths, $OrdinalComparer)

$sumLines = New-Object System.Collections.Generic.List[string]
$manifestFiles = New-Object System.Collections.Generic.List[object]
[int64]$totalBytes = 0

foreach ($p in $sortedPaths) {
  $info = $collected[$p]
  $totalBytes += [int64]$info.Size
  $sumLines.Add("$($info.Sha256)  $p")
  $manifestFiles.Add([ordered]@{
    path     = $p
    size     = [int64]$info.Size
    sha256   = $info.Sha256
    category = $info.Category
  })
}

$sha256SumsText = ($sumLines -join "`n") + "`n"
$sha256SumsBytes = $Utf8NoBom.GetBytes($sha256SumsText)
$contentTreeSha256 = Get-Sha256Hex -Bytes $sha256SumsBytes
Assert-NoDevPathLeaks -Label "SHA256SUMS" -Text $sha256SumsText

$manifestObj = [ordered]@{
  schemaVersion     = 1
  project           = "my-ego"
  archiveFormat     = "zip"
  entryTimestampUtc = $FixedTimestampIso
  licenseStatus     = $LicenseStatus
  upstreamPins      = $Pins
  summary           = [ordered]@{
    fileCount         = $manifestFiles.Count
    totalBytes        = $totalBytes
    contentTreeSha256 = $contentTreeSha256
  }
  files             = $manifestFiles
}
$manifestText = (ConvertTo-CanonicalJson -Value $manifestObj) + "`n"
$manifestBytes = $Utf8NoBom.GetBytes($manifestText)
$manifestSha256 = Get-Sha256Hex -Bytes $manifestBytes
Assert-NoDevPathLeaks -Label "manifest.json" -Text $manifestText

# Build final entry map including SHA256SUMS and manifest.json, sorted Ordinally.
$archiveEntries = @{}
foreach ($p in $sortedPaths) {
  $archiveEntries[$p] = $collected[$p].Bytes
}
$archiveEntries["SHA256SUMS"] = $sha256SumsBytes
$archiveEntries["manifest.json"] = $manifestBytes

$allEntryNames = @($archiveEntries.Keys)
[System.Array]::Sort($allEntryNames, $OrdinalComparer)

if ($Check) {
  $checkResult = [ordered]@{
    mode              = "check"
    ok                = $true
    entryTimestampUtc = $FixedTimestampIso
    licenseStatus     = $LicenseStatus
    upstreamPins      = $Pins
    fileCount         = $manifestFiles.Count
    archiveEntryCount = $allEntryNames.Count
    totalBytes        = $totalBytes
    contentTreeSha256 = $contentTreeSha256
    manifestSha256    = $manifestSha256
    excludedCounts    = $excludedCounts
  }
  if ($Json) {
    Write-Output (ConvertTo-CanonicalJson -Value $checkResult)
  } else {
    Write-Output ("[export-source] CHECK OK: {0} files ({1} archive entries), contentTreeSha256={2}, manifestSha256={3}" -f `
      $manifestFiles.Count, $allEntryNames.Count, $contentTreeSha256, $manifestSha256)
  }
  exit 0
}

# Write archive deterministically via temp file in destination directory.
$outDir = Split-Path -Parent $OutputZip
if (-not (Test-Path -LiteralPath $outDir -PathType Container)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}
$tmpZip = Join-Path $outDir (".export-source-" + [System.Guid]::NewGuid().ToString("N") + ".tmp")
try {
  $fs = New-Object System.IO.FileStream($tmpZip, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  try {
    $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false)
    try {
      foreach ($name in $allEntryNames) {
        Add-ZipEntryDeterministic -Archive $zip -EntryPath $name -Bytes $archiveEntries[$name]
      }
    } finally {
      $zip.Dispose()
    }
  } finally {
    $fs.Dispose()
  }

  $zipBytes = [System.IO.File]::ReadAllBytes($tmpZip)
  $zipSha256 = Get-Sha256Hex -Bytes $zipBytes
  Move-Item -LiteralPath $tmpZip -Destination $OutputZip -Force
} finally {
  if (Test-Path -LiteralPath $tmpZip) {
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
  }
}

if (-not $NoSidecars) {
  $manifestSidecar = if ([string]::IsNullOrWhiteSpace($ManifestOut)) { "$OutputZip.manifest.json" } else { [System.IO.Path]::GetFullPath($ManifestOut) }
  $manifestParent = Split-Path -Parent $manifestSidecar
  if (-not (Test-Path -LiteralPath $manifestParent -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $manifestParent | Out-Null
  }
  [System.IO.File]::WriteAllBytes($manifestSidecar, $manifestBytes)

  $zipLeaf = Split-Path -Leaf $OutputZip
  $shaSidecarText = "$zipSha256  $zipLeaf`n"
  Assert-NoDevPathLeaks -Label "output .sha256 sidecar" -Text $shaSidecarText
  [System.IO.File]::WriteAllBytes("$OutputZip.sha256", $Utf8NoBom.GetBytes($shaSidecarText))
}

$exportResult = [ordered]@{
  mode              = "export"
  ok                = $true
  entryTimestampUtc = $FixedTimestampIso
  archiveName       = (Split-Path -Leaf $OutputZip)
  archiveBytes      = $zipBytes.Length
  archiveSha256     = $zipSha256
  manifestSha256    = $manifestSha256
  contentTreeSha256 = $contentTreeSha256
  fileCount         = $manifestFiles.Count
  archiveEntryCount = $allEntryNames.Count
  totalBytes        = $totalBytes
  excludedCounts    = $excludedCounts
}
if ($Json) {
  Write-Output (ConvertTo-CanonicalJson -Value $exportResult)
} else {
  Write-Output ("[export-source] EXPORT OK: {0} ({1} files, {2:N0} bytes), archiveSha256={3}, manifestSha256={4}" -f `
    $exportResult.archiveName, $exportResult.fileCount, $exportResult.archiveBytes, $exportResult.archiveSha256, $exportResult.manifestSha256)
}
