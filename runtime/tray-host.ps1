# my-ego Windows System Tray Manager (PowerShell 5.1 compatible)
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File runtime\tray-host.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File runtime\tray-host.ps1 --install-autostart [-DryRun] [-Json]
#   powershell -NoProfile -ExecutionPolicy Bypass -File runtime\tray-host.ps1 --uninstall-autostart [-DryRun] [-Json]
#   powershell -NoProfile -ExecutionPolicy Bypass -File runtime\tray-host.ps1 --status | --pause-all | --resume-all | --toggle-default-policy | --set-default-policy <full|guarded> | --open-new-window [-DryRun] [-Json]
#   powershell -NoProfile -ExecutionPolicy Bypass -File runtime\tray-host.ps1 -DryRun [-Json]

$ErrorActionPreference = "Stop"

$action = "run"
$dryRun = $false
$jsonOut = $false
$startupDir = $null
$userDataDir = $null
$stateDir = $env:MY_EGO_STATE_DIR
$setDefaultPolicyValue = $null
$reasonValue = $null
$browserPipe = $env:MY_EGO_PIPE
if (-not $browserPipe) {
  $browserPipe = "\\.\pipe\my-ego-browser"
}
$runnerPipe = $env:MY_EGO_RUNNER_PIPE
$humanToken = $env:MY_EGO_HUMAN_TOKEN

$i = 0
while ($i -lt $args.Count) {
  $arg = [string]$args[$i]
  switch ($arg) {
    "--install-autostart"   { $action = "install-autostart" }
    "-InstallAutostart"     { $action = "install-autostart" }
    "--uninstall-autostart" { $action = "uninstall-autostart" }
    "-UninstallAutostart"   { $action = "uninstall-autostart" }
    "--status"              { $action = "status" }
    "-Status"               { $action = "status" }
    "--pause-all"           { $action = "pause-all" }
    "-PauseAll"             { $action = "pause-all" }
    "--resume-all"          { $action = "resume-all" }
    "-ResumeAll"            { $action = "resume-all" }
    "--toggle-default-policy" { $action = "toggle-default-policy" }
    "-ToggleDefaultPolicy"    { $action = "toggle-default-policy" }
    "--open-new-window"     { $action = "open-new-window" }
    "-OpenNewWindow"        { $action = "open-new-window" }
    "--set-default-policy" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --set-default-policy" }
      $i += 1
      $action = "set-default-policy"
      $setDefaultPolicyValue = [string]$args[$i]
    }
    "-SetDefaultPolicy" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -SetDefaultPolicy" }
      $i += 1
      $action = "set-default-policy"
      $setDefaultPolicyValue = [string]$args[$i]
    }
    "--reason" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --reason" }
      $i += 1
      $reasonValue = [string]$args[$i]
    }
    "-Reason" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -Reason" }
      $i += 1
      $reasonValue = [string]$args[$i]
    }
    "-DryRun"  { $dryRun = $true }
    "--dry-run" { $dryRun = $true }
    "-Json"    { $jsonOut = $true }
    "--json"   { $jsonOut = $true }
    "-StartupDir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -StartupDir" }
      $i += 1
      $startupDir = [string]$args[$i]
    }
    "--startup-dir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --startup-dir" }
      $i += 1
      $startupDir = [string]$args[$i]
    }
    "-UserDataDir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -UserDataDir" }
      $i += 1
      $userDataDir = [string]$args[$i]
    }
    "--user-data-dir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --user-data-dir" }
      $i += 1
      $userDataDir = [string]$args[$i]
    }
    "-StateDir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -StateDir" }
      $i += 1
      $stateDir = [string]$args[$i]
    }
    "--state-dir" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --state-dir" }
      $i += 1
      $stateDir = [string]$args[$i]
    }
    "-BrowserPipe" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -BrowserPipe" }
      $i += 1
      $browserPipe = [string]$args[$i]
    }
    "--browser-pipe" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --browser-pipe" }
      $i += 1
      $browserPipe = [string]$args[$i]
    }
    "-RunnerPipe" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -RunnerPipe" }
      $i += 1
      $runnerPipe = [string]$args[$i]
    }
    "--runner-pipe" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --runner-pipe" }
      $i += 1
      $runnerPipe = [string]$args[$i]
    }
    "-HumanToken" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for -HumanToken" }
      $i += 1
      $humanToken = [string]$args[$i]
    }
    "--human-token" {
      if ($i + 1 -ge $args.Count) { throw "Missing value for --human-token" }
      $i += 1
      $humanToken = [string]$args[$i]
    }
    "-Help" { $action = "help" }
    "--help" { $action = "help" }
    "-h" { $action = "help" }
    default { throw "Unknown tray-host argument: $arg" }
  }
  $i += 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$launcherScript = Join-Path $scriptDir "launch-my-ego.mjs"
$cliScript = Join-Path $scriptDir "my-ego-cli.mjs"
$dashboardScript = Join-Path $scriptDir "dashboard-ui.mjs"
$onboardUiScript = Join-Path $scriptDir "onboard-ui.mjs"

if (-not $userDataDir) {
  if ($env:MY_EGO_USER_DATA_DIR) {
    $userDataDir = [System.IO.Path]::GetFullPath($env:MY_EGO_USER_DATA_DIR)
  } else {
    $localApp = $env:LOCALAPPDATA
    if (-not $localApp) {
      $localApp = Join-Path $env:USERPROFILE "AppData\Local"
    }
    $userDataDir = Join-Path $localApp "my-ego\UserData"
  }
} else {
  $userDataDir = [System.IO.Path]::GetFullPath($userDataDir)
}

function Resolve-StartupDir {
  param([string]$ExplicitDir)
  if ($ExplicitDir) {
    return [System.IO.Path]::GetFullPath($ExplicitDir)
  }
  if ($env:APPDATA -and $env:APPDATA.Trim()) {
    return [System.IO.Path]::GetFullPath(
      (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup")
    )
  }
  $specialStartup = [Environment]::GetFolderPath(
    [Environment+SpecialFolder]::Startup,
    [Environment+SpecialFolderOption]::DoNotVerify
  )
  if ($specialStartup) {
    return [System.IO.Path]::GetFullPath($specialStartup)
  }
  $specialAppData = [Environment]::GetFolderPath(
    [Environment+SpecialFolder]::ApplicationData,
    [Environment+SpecialFolderOption]::DoNotVerify
  )
  if ($specialAppData) {
    return [System.IO.Path]::GetFullPath(
      (Join-Path $specialAppData "Microsoft\Windows\Start Menu\Programs\Startup")
    )
  }
  if ($env:USERPROFILE -and $env:USERPROFILE.Trim()) {
    return [System.IO.Path]::GetFullPath(
      (Join-Path $env:USERPROFILE "AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup")
    )
  }
  return $null
}

$startupDir = Resolve-StartupDir -ExplicitDir $startupDir
$shortcutName = "my-ego Tray.lnk"
$shortcutPath = if ($startupDir) { Join-Path $startupDir $shortcutName } else { $null }

function Write-ResultObject {
  param([hashtable]$Data)
  if ($jsonOut) {
    Write-Output ($Data | ConvertTo-Json -Depth 6 -Compress)
  } else {
    foreach ($k in $Data.Keys) {
      Write-Output ("{0}: {1}" -f $k, ($Data[$k] -join ", "))
    }
  }
}

function Resolve-NodeExe {
  if ($env:MY_EGO_NODE -and $env:MY_EGO_NODE.Trim()) {
    $envCandidate = $env:MY_EGO_NODE.Trim()
    if (Test-Path -LiteralPath $envCandidate -PathType Leaf) {
      return [System.IO.Path]::GetFullPath($envCandidate)
    }
  }
  $bundledCandidates = @(
    (Join-Path $repoRoot "node\node.exe"),
    (Join-Path $repoRoot "vendor\node\node.exe")
  )
  foreach ($candidate in $bundledCandidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return [System.IO.Path]::GetFullPath($candidate)
    }
  }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $cmd2 = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd2) { return $cmd2.Source }
  return "node.exe"
}

function Format-Win32CommandLineArg {
  param([string]$Arg)
  if ($null -eq $Arg -or $Arg -eq "") {
    return '""'
  }
  if ($Arg -notmatch '[\s"]') {
    return $Arg
  }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashCount = 0
  for ($idx = 0; $idx -lt $Arg.Length; $idx++) {
    $ch = $Arg[$idx]
    if ($ch -eq '\') {
      $backslashCount += 1
    } elseif ($ch -eq '"') {
      if ($backslashCount -gt 0) {
        [void]$sb.Append('\', $backslashCount * 2)
        $backslashCount = 0
      }
      [void]$sb.Append('\"')
    } else {
      if ($backslashCount -gt 0) {
        [void]$sb.Append('\', $backslashCount)
        $backslashCount = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashCount -gt 0) {
    [void]$sb.Append('\', $backslashCount * 2)
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Format-Win32CommandLine {
  param([string[]]$ArgList)
  return (($ArgList | ForEach-Object { Format-Win32CommandLineArg -Arg ([string]$_) }) -join ' ')
}

function Get-ConfigPath {
  return (Join-Path $userDataDir "my-ego-dashboard-config.json")
}

function Get-SavedPolicyState {
  $cfgPath = Get-ConfigPath
  if (-not (Test-Path $cfgPath)) {
    return @{
      configStatus = "default"
      configError = $null
      paused = $false
      pauseReason = ""
      defaultPolicy = "full"
      autoGuardEnabled = $true
    }
  }
  try {
    $raw = Get-Content -Path $cfgPath -Raw -Encoding UTF8
    $parsed = $raw | ConvertFrom-Json
    if ($null -eq $parsed -or $parsed -is [array]) {
      throw "Config must be a JSON object"
    }
    $pol = "full"
    if ($null -ne $parsed.defaultPolicy) {
      if ($parsed.defaultPolicy -eq "guarded") {
        $pol = "guarded"
      } elseif ($parsed.defaultPolicy -eq "full") {
        $pol = "full"
      } else {
        throw "Invalid defaultPolicy value"
      }
    }
    $paused = $false
    if ($null -ne $parsed.paused) {
      if ($parsed.paused -isnot [bool]) {
        throw "Invalid paused value"
      }
      $paused = [bool]$parsed.paused
    }
    $autoGuard = $true
    if ($null -ne $parsed.autoGuardEnabled) {
      if ($parsed.autoGuardEnabled -isnot [bool]) {
        throw "Invalid autoGuardEnabled value"
      }
      $autoGuard = [bool]$parsed.autoGuardEnabled
    }
    $reason = ""
    if ($null -ne $parsed.pauseReason) {
      $reason = [string]$parsed.pauseReason
    }
    return @{
      configStatus = "loaded"
      configError = $null
      paused = $paused
      pauseReason = $reason
      defaultPolicy = $pol
      autoGuardEnabled = $autoGuard
    }
  } catch {
    [Console]::Error.WriteLine("my-ego tray: failed to parse ${cfgPath}: $($_.Exception.Message)")
    return @{
      configStatus = "corrupt"
      configError = $_.Exception.Message
      paused = $true
      pauseReason = "policy_load_failed"
      defaultPolicy = "guarded"
      autoGuardEnabled = $true
    }
  }
}

function Get-DefaultPolicy {
  $saved = Get-SavedPolicyState
  return [string]$saved.defaultPolicy
}

# Security boundary: pass MY_EGO_HUMAN_TOKEN via child ProcessStartInfo
# environment variables, never via command-line arguments.
function Build-DashboardCommonArgs {
  $common = @("--user-data-dir", $userDataDir, "--browser-pipe", $browserPipe)
  if ($runnerPipe) {
    $common += @("--runner-pipe", $runnerPipe)
  }
  if ($stateDir) {
    $common += @("--state-dir", $stateDir)
  }
  return $common
}

function Apply-ChildEnvironment {
  param([System.Diagnostics.ProcessStartInfo]$Psi)
  if ($humanToken) {
    $Psi.EnvironmentVariables["MY_EGO_HUMAN_TOKEN"] = $humanToken
  }
  if ($stateDir) {
    $Psi.EnvironmentVariables["MY_EGO_STATE_DIR"] = $stateDir
  }
  if ($runnerPipe) {
    $Psi.EnvironmentVariables["MY_EGO_RUNNER_PIPE"] = $runnerPipe
  }
}

function Invoke-SyncDashboardAction {
  param([string[]]$ActionArgs)
  $nodeExeLocal = Resolve-NodeExe
  $fullArgs = @($dashboardScript) + $ActionArgs + (Build-DashboardCommonArgs)
  if ($dryRun) {
    $payload = @{
      ok = $true
      action = $action
      dryRun = $true
      hasHumanToken = [bool]$humanToken
      userDataDir = $userDataDir
      browserPipe = $browserPipe
      runnerPipe = $runnerPipe
      stateDir = $stateDir
      commandArgs = $fullArgs
    }
    if ($jsonOut) {
      [Console]::Out.WriteLine(($payload | ConvertTo-Json -Depth 6 -Compress))
    } else {
      foreach ($k in $payload.Keys) {
        [Console]::Out.WriteLine(("{0}: {1}" -f $k, ($payload[$k] -join ", ")))
      }
    }
    return 0
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeExeLocal
  $psi.Arguments = Format-Win32CommandLine -ArgList $fullArgs
  $psi.WorkingDirectory = $repoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  Apply-ChildEnvironment -Psi $psi
  $proc = [System.Diagnostics.Process]::Start($psi)
  if (-not $proc) {
    throw "Failed to start Node CLI process"
  }
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  $exitCode = $proc.ExitCode
  $proc.Dispose()
  if ($stdout -and $stdout.Trim()) {
    [Console]::Out.WriteLine($stdout.Trim())
  } elseif ($stderr -and $stderr.Trim()) {
    [Console]::Error.WriteLine($stderr.Trim())
  }
  return $exitCode
}

if ($action -eq "help") {
  Write-Output "Usage: tray-host.ps1 [--install-autostart | --uninstall-autostart | --status | --pause-all | --resume-all | --toggle-default-policy | --set-default-policy <full|guarded> | --open-new-window] [-DryRun] [-Json] [-StartupDir <dir>] [-UserDataDir <dir>] [-StateDir <dir>]"
  exit 0
}

if ($action -eq "status") {
  exit (Invoke-SyncDashboardAction -ActionArgs @("--status"))
}

if ($action -eq "pause-all") {
  $a = @("--pause-all")
  if ($reasonValue) { $a += @("--reason", $reasonValue) }
  exit (Invoke-SyncDashboardAction -ActionArgs $a)
}

if ($action -eq "resume-all") {
  $a = @("--resume-all")
  if ($reasonValue) { $a += @("--reason", $reasonValue) }
  exit (Invoke-SyncDashboardAction -ActionArgs $a)
}

if ($action -eq "toggle-default-policy") {
  exit (Invoke-SyncDashboardAction -ActionArgs @("--toggle-default-policy"))
}

if ($action -eq "set-default-policy") {
  if ($setDefaultPolicyValue -ne "full" -and $setDefaultPolicyValue -ne "guarded") {
    throw 'set-default-policy must be "full" or "guarded"'
  }
  exit (Invoke-SyncDashboardAction -ActionArgs @("--set-default-policy", $setDefaultPolicyValue))
}

if ($action -eq "open-new-window") {
  exit (Invoke-SyncDashboardAction -ActionArgs @("--open-new-window"))
}

if ($action -eq "install-autostart") {
  if (-not $startupDir -or -not $shortcutPath) {
    throw "Could not resolve Startup directory; pass -StartupDir <dir> or set APPDATA"
  }
  $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $trayAbs = [System.IO.Path]::GetFullPath($MyInvocation.MyCommand.Path)
  $psArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$trayAbs`""

  if (-not $dryRun) {
    if (-not (Test-Path -LiteralPath $startupDir)) {
      New-Item -ItemType Directory -Path $startupDir -Force | Out-Null
    }
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($shortcutPath)
    $sc.TargetPath = $psExe
    $sc.Arguments = $psArgs
    $sc.WorkingDirectory = $repoRoot
    $sc.Description = "my-ego System Tray Manager"
    $sc.WindowStyle = 7
    $releaseExe = Join-Path $repoRoot "dist\release\chrome.exe"
    if (Test-Path -LiteralPath $releaseExe) {
      $sc.IconLocation = "$releaseExe,0"
    }
    $sc.Save()
  }

  Write-ResultObject @{
    ok = $true
    action = "install-autostart"
    dryRun = $dryRun
    startupDir = $startupDir
    shortcutPath = $shortcutPath
    targetPath = $psExe
    arguments = $psArgs
  }
  exit 0
}

if ($action -eq "uninstall-autostart") {
  if (-not $startupDir -or -not $shortcutPath) {
    throw "Could not resolve Startup directory; pass -StartupDir <dir> or set APPDATA"
  }
  $existed = Test-Path -LiteralPath $shortcutPath
  if (-not $dryRun -and $existed) {
    Remove-Item -LiteralPath $shortcutPath -Force
  }
  Write-ResultObject @{
    ok = $true
    action = "uninstall-autostart"
    dryRun = $dryRun
    startupDir = $startupDir
    shortcutPath = $shortcutPath
    removed = ($existed -and (-not $dryRun))
    existed = $existed
  }
  exit 0
}

# Build WinForms NotifyIcon + ContextMenuStrip
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$nodeExe = Resolve-NodeExe
$childProcesses = New-Object System.Collections.ArrayList
$pendingAsyncTasks = New-Object System.Collections.ArrayList

function Remove-ExitedChildProcesses {
  for ($idx = $childProcesses.Count - 1; $idx -ge 0; $idx--) {
    $p = $childProcesses[$idx]
    if (-not $p) {
      $childProcesses.RemoveAt($idx)
      continue
    }
    try {
      if ($p.HasExited) {
        $p.Dispose()
        $childProcesses.RemoveAt($idx)
      }
    } catch [System.InvalidOperationException] {
      $childProcesses.RemoveAt($idx)
    }
  }
}

function Start-BackgroundNode {
  param([string[]]$NodeArgs)
  Remove-ExitedChildProcesses
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeExe
  $psi.Arguments = Format-Win32CommandLine -ArgList $NodeArgs
  $psi.WorkingDirectory = $repoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  Apply-ChildEnvironment -Psi $psi
  $proc = [System.Diagnostics.Process]::Start($psi)
  if ($proc) {
    [void]$childProcesses.Add($proc)
  }
  return $proc
}

$asyncPollTimer = New-Object System.Windows.Forms.Timer
$asyncPollTimer.Interval = 80
$asyncPollTimer.add_Tick({
  for ($idx = $pendingAsyncTasks.Count - 1; $idx -ge 0; $idx--) {
    $task = $pendingAsyncTasks[$idx]
    $proc = $task.Proc
    if ($proc.HasExited -and $task.StdoutTask.IsCompleted -and $task.StderrTask.IsCompleted) {
      $pendingAsyncTasks.RemoveAt($idx)
      $exitCode = 1
      $stdout = ""
      $stderr = ""
      $errMsg = $null
      try {
        $exitCode = $proc.ExitCode
        $stdout = $task.StdoutTask.GetAwaiter().GetResult()
        $stderr = $task.StderrTask.GetAwaiter().GetResult()
      } catch {
        $errMsg = $_.Exception.Message
      } finally {
        try {
          [void]$childProcesses.Remove($proc)
          $proc.Dispose()
        } catch [System.InvalidOperationException] {}
      }
      try {
        & $task.OnComplete $exitCode $stdout $stderr $errMsg
      } catch {
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Handler error: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
      }
    }
  }
  if ($pendingAsyncTasks.Count -eq 0) {
    $asyncPollTimer.Stop()
  }
})

function Invoke-AsyncNodeCli {
  param(
    [string[]]$NodeArgs,
    [scriptblock]$OnComplete
  )
  Remove-ExitedChildProcesses
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeExe
  $psi.Arguments = Format-Win32CommandLine -ArgList $NodeArgs
  $psi.WorkingDirectory = $repoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  Apply-ChildEnvironment -Psi $psi
  $proc = [System.Diagnostics.Process]::Start($psi)
  if (-not $proc) {
    throw "Failed to start Node CLI process"
  }
  [void]$childProcesses.Add($proc)
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  [void]$pendingAsyncTasks.Add(@{
    Proc = $proc
    StdoutTask = $stdoutTask
    StderrTask = $stderrTask
    OnComplete = $OnComplete
  })
  if (-not $asyncPollTimer.Enabled) {
    $asyncPollTimer.Start()
  }
}

$savedState = Get-SavedPolicyState
$currentPolicy = [string]$savedState.defaultPolicy
$liveConnected = $false
$liveNativePauseSupported = $false
$livePaused = $false

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = New-Object System.Windows.Forms.ToolStripMenuItem ("Status: Checking... | Saved: " + $currentPolicy)
$miStatus.Enabled = $false
$miRefresh = New-Object System.Windows.Forms.ToolStripMenuItem "Refresh Status"
$miSepTop = New-Object System.Windows.Forms.ToolStripSeparator
$miNewWindow = New-Object System.Windows.Forms.ToolStripMenuItem "Open New Window"
$miDashboard = New-Object System.Windows.Forms.ToolStripMenuItem "Open Dashboard"
$miOnboard = New-Object System.Windows.Forms.ToolStripMenuItem "Open Onboarding / Sync Chrome"
$miPolicy = New-Object System.Windows.Forms.ToolStripMenuItem ("Toggle Default Policy (current: " + $currentPolicy + ", saved)")
$miPauseAll = New-Object System.Windows.Forms.ToolStripMenuItem "Pause All Agents"
$miResumeAll = New-Object System.Windows.Forms.ToolStripMenuItem "Resume Agents"
$miResumeAll.Enabled = $false
$miSeparator = New-Object System.Windows.Forms.ToolStripSeparator
$miQuit = New-Object System.Windows.Forms.ToolStripMenuItem "Quit"

[void]$menu.Items.Add($miStatus)
[void]$menu.Items.Add($miRefresh)
[void]$menu.Items.Add($miSepTop)
[void]$menu.Items.Add($miNewWindow)
[void]$menu.Items.Add($miDashboard)
[void]$menu.Items.Add($miOnboard)
[void]$menu.Items.Add($miPolicy)
[void]$menu.Items.Add($miPauseAll)
[void]$menu.Items.Add($miResumeAll)
[void]$menu.Items.Add($miSeparator)
[void]$menu.Items.Add($miQuit)

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Text = "my-ego Tray (checking...)"
$notifyIcon.ContextMenuStrip = $menu

function Set-TrayTooltip {
  param([string]$Text)
  if ($Text.Length -gt 63) {
    $notifyIcon.Text = $Text.Substring(0, 63)
  } else {
    $notifyIcon.Text = $Text
  }
}

function Update-TrayStateDisplay {
  param($StatusPayload)
  if (-not $StatusPayload) {
    $local = Get-SavedPolicyState
    $script:currentPolicy = [string]$local.defaultPolicy
    $cfgLabel = if ($local.configStatus -eq "corrupt") { "CORRUPT(fail-closed)" } else { $script:currentPolicy }
    $miStatus.Text = "Status: OFFLINE | Saved: $cfgLabel"
    $miPolicy.Text = "Toggle Default Policy (current: " + $script:currentPolicy + ", saved)"
    $miResumeAll.Enabled = $false
    Set-TrayTooltip "my-ego: OFFLINE (saved: $($script:currentPolicy))"
    return
  }

  $savedObj = $StatusPayload.saved
  $liveObj = $StatusPayload.live
  $driftAny = ($StatusPayload.drift -and $StatusPayload.drift.any -eq $true)
  $savedPol = if ($savedObj -and $savedObj.defaultPolicy) { [string]$savedObj.defaultPolicy } else { "unknown" }
  $savedCfgStatus = if ($savedObj -and $savedObj.configStatus) { [string]$savedObj.configStatus } else { "unknown" }

  if ($StatusPayload.connected -eq $true -and $liveObj) {
    $script:liveConnected = $true
    $script:liveNativePauseSupported = ($liveObj.nativePauseSupported -eq $true)
    $script:livePaused = ($liveObj.paused -eq $true)
    $livePol = if ($liveObj.defaultPolicy) { [string]$liveObj.defaultPolicy } else { $savedPol }
    $script:currentPolicy = $livePol
    $gateLabel = if ($liveObj.hydrationRequired -eq $true -and $liveObj.hydrated -ne $true) {
      "UNHYDRATED"
    } elseif ($script:liveNativePauseSupported -and $script:livePaused) {
      "PAUSED"
    } elseif ($script:liveNativePauseSupported) {
      "RUNNING"
    } else {
      "LEGACY"
    }
    $driftSuffix = if ($driftAny) { " [DRIFT]" } else { "" }
    $miStatus.Text = "Status: LIVE $gateLabel ($livePol) | Saved: $savedPol$driftSuffix"
    $polNote = if ($driftAny) { "live; drift vs saved:$savedPol" } else { "live" }
    $miPolicy.Text = "Toggle Default Policy (current: " + $livePol + ", " + $polNote + ")"
    $miResumeAll.Enabled = ($script:liveNativePauseSupported -and $script:livePaused)
    Set-TrayTooltip "my-ego: $gateLabel ($livePol)"
  } else {
    $script:liveConnected = $false
    $script:liveNativePauseSupported = $false
    $script:livePaused = $false
    $script:currentPolicy = $savedPol
    $savedDesc = if ($savedCfgStatus -eq "corrupt") { "CORRUPT(fail-closed)" } else { $savedPol }
    $miStatus.Text = "Status: OFFLINE | Saved: $savedDesc"
    $miPolicy.Text = "Toggle Default Policy (current: " + $savedPol + ", saved)"
    $miResumeAll.Enabled = $false
    Set-TrayTooltip "my-ego: OFFLINE (saved: $savedPol)"
  }
}

function Request-TrayStatusRefresh {
  try {
    $argsList = @($dashboardScript, "--status") + (Build-DashboardCommonArgs)
    Invoke-AsyncNodeCli -NodeArgs $argsList -OnComplete {
      param($exitCode, $stdout, $stderr, $errMsg)
      if ($errMsg -or $exitCode -ne 0) {
        Update-TrayStateDisplay -StatusPayload $null
        return
      }
      $parsed = $null
      try {
        if ($stdout -and $stdout.Trim()) {
          $parsed = $stdout.Trim() | ConvertFrom-Json
        }
      } catch {}
      Update-TrayStateDisplay -StatusPayload $parsed
    }
  } catch {
    Update-TrayStateDisplay -StatusPayload $null
  }
}

$iconSet = $false
$releaseExe = Join-Path $repoRoot "dist\release\chrome.exe"
if (Test-Path $releaseExe) {
  try {
    $notifyIcon.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon($releaseExe)
    $iconSet = $true
  } catch {}
}
if (-not $iconSet) {
  $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}

if ($dryRun) {
  $menuTitles = @()
  foreach ($item in $menu.Items) {
    if ($item -is [System.Windows.Forms.ToolStripMenuItem]) {
      $menuTitles += $item.Text
    }
  }
  $asyncPollTimer.Dispose()
  $notifyIcon.Dispose()
  $menu.Dispose()
  Write-ResultObject @{
    ok = $true
    action = "tray-dry-run"
    dryRun = $true
    defaultPolicy = $currentPolicy
    savedPolicyState = $savedState
    hasHumanToken = [bool]$humanToken
    userDataDir = $userDataDir
    browserPipe = $browserPipe
    stateDir = $stateDir
    menuItems = $menuTitles
  }
  exit 0
}

$miRefresh.add_Click({
  Request-TrayStatusRefresh
})

$menu.add_Opening({
  Request-TrayStatusRefresh
})

$miNewWindow.add_Click({
  try {
    $argsList = @($dashboardScript, "--open-new-window") + (Build-DashboardCommonArgs)
    Invoke-AsyncNodeCli -NodeArgs $argsList -OnComplete {
      param($exitCode, $stdout, $stderr, $errMsg)
      if ($errMsg) {
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Open window failed: $errMsg", [System.Windows.Forms.ToolTipIcon]::Error)
        return
      }
      $parsed = $null
      try {
        if ($stdout -and $stdout.Trim()) {
          $parsed = $stdout.Trim() | ConvertFrom-Json
        }
      } catch {}
      if ($exitCode -eq 0 -and $parsed -and $parsed.ok -eq $true) {
        return
      }
      if ($exitCode -eq 2 -or ($parsed -and $parsed.browserOffline -eq $true)) {
        if (Test-Path $cliScript) {
          $startArgs = @($cliScript, "start", "--user-data-dir", $userDataDir, "--browser-pipe", $browserPipe)
          if ($runnerPipe) { $startArgs += @("--runner-pipe", $runnerPipe) }
          [void](Start-BackgroundNode $startArgs)
        } else {
          $launchArgs = @($launcherScript, "--user-data-dir", $userDataDir, "--browser-pipe", $browserPipe)
          if ($runnerPipe) { $launchArgs += @("--runner-pipe", $runnerPipe) }
          [void](Start-BackgroundNode $launchArgs)
        }
        return
      }
      $reason = if ($parsed -and $parsed.error) { $parsed.error } elseif ($stderr -and $stderr.Trim()) { $stderr.Trim() } else { "exit code $exitCode" }
      $notifyIcon.ShowBalloonTip(3000, "my-ego", "Open window failed: $reason", [System.Windows.Forms.ToolTipIcon]::Error)
    }
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego", "Launch error: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miDashboard.add_Click({
  try {
    $argsList = @($dashboardScript, "--open") + (Build-DashboardCommonArgs)
    [void](Start-BackgroundNode $argsList)
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego", "Dashboard error: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miOnboard.add_Click({
  try {
    [void](Start-BackgroundNode @($onboardUiScript, "--open", "--user-data-dir", $userDataDir, "--browser-pipe", $browserPipe))
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego", "Onboarding error: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miPolicy.add_Click({
  try {
    $argsList = @($dashboardScript, "--toggle-default-policy") + (Build-DashboardCommonArgs)
    Invoke-AsyncNodeCli -NodeArgs $argsList -OnComplete {
      param($exitCode, $stdout, $stderr, $errMsg)
      if ($errMsg) {
        $notifyIcon.ShowBalloonTip(3000, "my-ego Policy", "Failed: $errMsg", [System.Windows.Forms.ToolTipIcon]::Error)
        return
      }
      $parsed = $null
      try {
        if ($stdout -and $stdout.Trim()) {
          $parsed = $stdout.Trim() | ConvertFrom-Json
        }
      } catch {}
      if ($exitCode -eq 0 -and $parsed -and $parsed.ok -eq $true) {
        $nextPol = [string]$parsed.defaultPolicy
        $note = if ($parsed.browserOffline -eq $true) { " (saved locally; browser offline)" } else { " (applied live)" }
        $polTag = if ($parsed.browserOffline -eq $true) { "saved" } else { "live" }
        $miPolicy.Text = "Toggle Default Policy (current: " + $nextPol + ", " + $polTag + ")"
        $notifyIcon.ShowBalloonTip(2500, "my-ego Policy", "Default policy is now: ${nextPol}${note}", [System.Windows.Forms.ToolTipIcon]::Info)
        Request-TrayStatusRefresh
      } else {
        $reason = if ($parsed -and $parsed.error) { $parsed.error } elseif ($stderr -and $stderr.Trim()) { $stderr.Trim() } else { "exit code $exitCode" }
        $notifyIcon.ShowBalloonTip(3000, "my-ego Policy", "Failed: $reason", [System.Windows.Forms.ToolTipIcon]::Error)
        Request-TrayStatusRefresh
      }
    }
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego Policy", "Failed: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miPauseAll.add_Click({
  try {
    $argsList = @($dashboardScript, "--pause-all") + (Build-DashboardCommonArgs)
    Invoke-AsyncNodeCli -NodeArgs $argsList -OnComplete {
      param($exitCode, $stdout, $stderr, $errMsg)
      if ($errMsg) {
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Pause all failed: $errMsg", [System.Windows.Forms.ToolTipIcon]::Error)
        return
      }
      $res = $null
      try {
        if ($stdout -and $stdout.Trim()) {
          $res = $stdout.Trim() | ConvertFrom-Json
        }
      } catch {}
      if ($exitCode -eq 0 -and $res -and $res.ok -eq $true) {
        $count = if ($null -ne $res.pausedCount) { $res.pausedCount } else { 0 }
        if ($res.nativePauseSupported -eq $true) {
          $miResumeAll.Enabled = $true
          $notifyIcon.ShowBalloonTip(3000, "my-ego Agents Paused", "Paused natively (gen $($res.pauseGeneration)); revoked $count space(s). Default policy unchanged.", [System.Windows.Forms.ToolTipIcon]::Warning)
        } else {
          if ($res.defaultPolicy -eq "guarded") {
            $miPolicy.Text = "Toggle Default Policy (current: guarded, live)"
          }
          $notifyIcon.ShowBalloonTip(3500, "my-ego Legacy Pause", "Host lacks pause_all_v1: revoked $count space(s) and set defaultPolicy=guarded.", [System.Windows.Forms.ToolTipIcon]::Warning)
        }
        Request-TrayStatusRefresh
      } else {
        $reason = if ($res -and $res.error) { $res.error } elseif ($stderr -and $stderr.Trim()) { $stderr.Trim() } else { "exit code $exitCode" }
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Pause all failed: $reason", [System.Windows.Forms.ToolTipIcon]::Error)
        Request-TrayStatusRefresh
      }
    }
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego", "Pause all failed: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miResumeAll.add_Click({
  try {
    $argsList = @($dashboardScript, "--resume-all") + (Build-DashboardCommonArgs)
    Invoke-AsyncNodeCli -NodeArgs $argsList -OnComplete {
      param($exitCode, $stdout, $stderr, $errMsg)
      if ($errMsg) {
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Resume failed: $errMsg", [System.Windows.Forms.ToolTipIcon]::Error)
        return
      }
      $res = $null
      try {
        if ($stdout -and $stdout.Trim()) {
          $res = $stdout.Trim() | ConvertFrom-Json
        }
      } catch {}
      if ($exitCode -eq 0 -and $res -and $res.ok -eq $true) {
        $miResumeAll.Enabled = $false
        $msg = if ($res.note) { [string]$res.note } else { "Agents resumed. Previously revoked spaces remain revoked." }
        $notifyIcon.ShowBalloonTip(3000, "my-ego Agents Resumed", $msg, [System.Windows.Forms.ToolTipIcon]::Info)
      } else {
        $reason = if ($res -and $res.error) { $res.error } elseif ($stderr -and $stderr.Trim()) { $stderr.Trim() } else { "exit code $exitCode" }
        $notifyIcon.ShowBalloonTip(3000, "my-ego", "Resume failed: $reason", [System.Windows.Forms.ToolTipIcon]::Error)
      }
      Request-TrayStatusRefresh
    }
  } catch {
    $notifyIcon.ShowBalloonTip(3000, "my-ego", "Resume failed: $($_.Exception.Message)", [System.Windows.Forms.ToolTipIcon]::Error)
  }
})

$miQuit.add_Click({
  $asyncPollTimer.Stop()
  $pendingAsyncTasks.Clear()
  $notifyIcon.Visible = $false
  $quitErrors = New-Object System.Collections.ArrayList
  foreach ($proc in @($childProcesses)) {
    if (-not $proc) { continue }
    try {
      if (-not $proc.HasExited) {
        $proc.Kill()
      }
      $proc.Dispose()
    } catch [System.InvalidOperationException] {
      try { $proc.Dispose() } catch {}
    } catch {
      [void]$quitErrors.Add($_.Exception.Message)
    }
  }
  $childProcesses.Clear()
  if ($quitErrors.Count -gt 0) {
    [Console]::Error.WriteLine("my-ego tray quit cleanup error: " + ($quitErrors -join "; "))
  }
  $asyncPollTimer.Dispose()
  $notifyIcon.Dispose()
  $menu.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$notifyIcon.Visible = $true
Request-TrayStatusRefresh
$notifyIcon.ShowBalloonTip(2000, "my-ego Tray Active", "Right-click icon for Status, Dashboard, Pause/Resume Agents.", [System.Windows.Forms.ToolTipIcon]::Info)
[System.Windows.Forms.Application]::Run()
