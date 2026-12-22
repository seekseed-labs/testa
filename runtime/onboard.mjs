/**
 * Interactive & CLI onboarding wizard (`runtime/onboard.mjs`) for `my-ego`.
 *
 * Capabilities:
 * - Read-only discovery of installed Windows Chrome, Edge, and Brave profiles.
 * - Safe one-shot profile import into `my-ego`'s UserData directory (never
 *   mutates real browser directories).
 * - Optional one-time localhost Cookie Bridge (`chrome-sync-bridge` MV3).
 * - Optional Windows Desktop / Start Menu `.lnk` shortcut + CLI `.cmd` shim
 *   installation (`--install-shortcut`).
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";

import {
  getChromiumPaths,
  isPortableInstallation,
  REPO_ROOT,
} from "./local-paths.mjs";
import {
  discoverBrowserProfiles,
  importCookiesViaCdp,
  resolveDefaultTargetUserDataDir,
  startCookieBridgeServer,
  SUPPORTED_BROWSERS,
  syncBrowserProfile,
} from "./profile-sync.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_LAUNCHER_PATH = path.resolve(
  import.meta.dirname,
  "launch-my-ego.mjs",
);
const DEFAULT_MY_EGO_CLI_PATH = path.resolve(
  import.meta.dirname,
  "my-ego-cli.mjs",
);
const EXTENSION_DIR = path.resolve(REPO_ROOT, "extensions", "chrome-sync-bridge");
const RELEASE_CHROME_EXE = path.resolve(REPO_ROOT, "dist", "release", "chrome.exe");
const BUNDLED_SDK_PATH = path.resolve(
  REPO_ROOT,
  "vendor",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);
const BUNDLED_NODE_EXE = path.resolve(REPO_ROOT, "node", "node.exe");
const BUNDLED_CLI_EXE = path.resolve(REPO_ROOT, "my-ego.exe");
const MY_EGO_VERSION = "0.3.0";

/**
 * Resolves the bundled portable `ego-browser` SDK path relative to this module
 * (independent of CWD). Does not fall back to external dev checkouts.
 */
export function resolveBundledSdkPath() {
  if (
    process.env.MY_EGO_SDK_PATH &&
    fs.existsSync(process.env.MY_EGO_SDK_PATH)
  ) {
    return path.resolve(process.env.MY_EGO_SDK_PATH);
  }
  if (fs.existsSync(BUNDLED_SDK_PATH)) {
    return BUNDLED_SDK_PATH;
  }
  return null;
}

function resolvePreferredNodeExe() {
  if (fs.existsSync(BUNDLED_NODE_EXE)) {
    return BUNDLED_NODE_EXE;
  }
  return process.execPath;
}

function resolvePreferredBrowserExe() {
  if (
    process.env.MY_EGO_BROWSER_EXE &&
    fs.existsSync(process.env.MY_EGO_BROWSER_EXE)
  ) {
    return path.resolve(process.env.MY_EGO_BROWSER_EXE);
  }
  if (fs.existsSync(RELEASE_CHROME_EXE)) {
    return RELEASE_CHROME_EXE;
  }
  // Only fall back to dev perf build when not running from a portable bundle.
  if (!isPortableInstallation(REPO_ROOT)) {
    const { chromePerfExe } = getChromiumPaths();
    if (fs.existsSync(chromePerfExe)) {
      return chromePerfExe;
    }
  }
  return null;
}

function escapeCmdValue(value) {
  return String(value).replace(/%/g, "%%");
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

export function resolveDefaultBinDir() {
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "my-ego", "bin");
  }
  return path.join(os.homedir(), ".local", "bin");
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

async function queryWindowsSpecialFolder(folderName) {
  if (process.platform !== "win32") return null;
  try {
    const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Environment]::GetFolderPath('${escapePsSingleQuoted(folderName)}')`;
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        encodePowerShellCommand(script),
      ],
      { timeout: 5000, windowsHide: true, encoding: "utf8" },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function buildWindowsCmdShim({ nodeExe, scriptPath, browserExe, sdkPath, fastCli, windowCli }) {
  const lines = [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    "chcp 65001 >nul",
  ];
  if (browserExe) {
    lines.push(
      `if not defined MY_EGO_BROWSER_EXE set "MY_EGO_BROWSER_EXE=${escapeCmdValue(browserExe)}"`,
    );
  }
  if (sdkPath) {
    lines.push(
      `if not defined MY_EGO_SDK_PATH set "MY_EGO_SDK_PATH=${escapeCmdValue(sdkPath)}"`,
    );
  }
  // Launch the detached runner on demand and request exactly one human
  // window per shortcut invocation. Explicit launcher options still use the
  // low-level launcher, including its existing foreground service behavior.
  if (windowCli) {
    lines.push('if not "%~1"=="" goto :run_launcher');
    lines.push(`"${escapeCmdValue(nodeExe)}" "${escapeCmdValue(windowCli)}" window`);
    lines.push("exit /b %ERRORLEVEL%", ":run_launcher");
  }
  if (fastCli) {
    lines.push(`if not exist "${escapeCmdValue(fastCli)}" goto :run_node_cli`);
    lines.push(`"${escapeCmdValue(fastCli)}" %*`);
    lines.push("exit /b %ERRORLEVEL%", ":run_node_cli");
  }
  lines.push(`"${escapeCmdValue(nodeExe)}" "${escapeCmdValue(scriptPath)}" %*`);
  lines.push("exit /b %ERRORLEVEL%");
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Writes self-contained Windows `.cmd` launcher shims (`my-ego.cmd`,
 * `my-ego-launch.cmd`, and `my-ego-onboard.cmd`) into `binDir`.
 * Each shim sets portable `MY_EGO_BROWSER_EXE` and `MY_EGO_SDK_PATH` (when
 * available) so execution is independent of CWD and external env vars.
 */
export async function installCliShims({
  binDir = resolveDefaultBinDir(),
  nodeExe = resolvePreferredNodeExe(),
  launcherPath = DEFAULT_LAUNCHER_PATH,
  onboardPath = import.meta.filename,
  myEgoCliPath = DEFAULT_MY_EGO_CLI_PATH,
  browserExe = resolvePreferredBrowserExe(),
  sdkPath = resolveBundledSdkPath(),
} = {}) {
  const resolvedBinDir = path.resolve(binDir);
  await fsp.mkdir(resolvedBinDir, { recursive: true });

  const written = [];
  if (process.platform === "win32") {
    const cliShim = path.join(resolvedBinDir, "my-ego.cmd");
    const launchShim = path.join(resolvedBinDir, "my-ego-launch.cmd");
    const onboardShim = path.join(resolvedBinDir, "my-ego-onboard.cmd");
    await fsp.writeFile(
      cliShim,
      buildWindowsCmdShim({
        nodeExe,
        scriptPath: myEgoCliPath,
        fastCli: myEgoCliPath === DEFAULT_MY_EGO_CLI_PATH &&
          nodeExe === BUNDLED_NODE_EXE && fs.existsSync(BUNDLED_CLI_EXE) ?
          BUNDLED_CLI_EXE : null,
        browserExe,
        sdkPath,
      }),
      "utf8",
    );
    await fsp.writeFile(
      launchShim,
      buildWindowsCmdShim({
        nodeExe,
        scriptPath: launcherPath,
        windowCli: launcherPath === DEFAULT_LAUNCHER_PATH ? myEgoCliPath : null,
        browserExe,
        sdkPath,
      }),
      "utf8",
    );
    await fsp.writeFile(
      onboardShim,
      buildWindowsCmdShim({
        nodeExe,
        scriptPath: onboardPath,
        browserExe,
        sdkPath,
      }),
      "utf8",
    );
    written.push(cliShim, launchShim, onboardShim);
  } else {
    const envLines = [];
    if (browserExe) {
      envLines.push(`: "\${MY_EGO_BROWSER_EXE:=${browserExe}}"; export MY_EGO_BROWSER_EXE`);
    }
    if (sdkPath) {
      envLines.push(`: "\${MY_EGO_SDK_PATH:=${sdkPath}}"; export MY_EGO_SDK_PATH`);
    }
    const envPrefix = envLines.length > 0 ? `${envLines.join("\n")}\n` : "";
    const cliShim = path.join(resolvedBinDir, "my-ego");
    const launchShim = path.join(resolvedBinDir, "my-ego-launch");
    await fsp.writeFile(
      cliShim,
      `#!/usr/bin/env sh\n${envPrefix}exec "${nodeExe}" "${myEgoCliPath}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    await fsp.writeFile(
      launchShim,
      `#!/usr/bin/env sh\n${envPrefix}exec "${nodeExe}" "${launcherPath}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    written.push(cliShim, launchShim);
  }

  return { binDir: resolvedBinDir, shims: written, browserExe, sdkPath };
}

/**
 * Installs Windows Desktop and Start Menu `.lnk` shortcuts invoking the
 * portable `my-ego-launch.cmd` shim (or explicit `targetPath`/`argumentsStr`)
 * and records an `install-manifest.json` inside `binDir` for safe uninstall.
 */
export async function installLauncherShortcuts({
  shortcutDir = undefined,
  desktopDir = undefined,
  startMenuDir = undefined,
  shortcutName = "my-ego Browser",
  targetPath = undefined,
  argumentsStr = undefined,
  workingDirectory = REPO_ROOT,
  description = "Launch my-ego human + AI Chromium browser",
  iconLocation = resolvePreferredBrowserExe(),
  binDir = resolveDefaultBinDir(),
  nodeExe = resolvePreferredNodeExe(),
  browserExe = resolvePreferredBrowserExe(),
  sdkPath = resolveBundledSdkPath(),
} = {}) {
  const shims = await installCliShims({
    binDir,
    nodeExe,
    browserExe,
    sdkPath,
  });

  if (process.platform !== "win32") {
    return {
      installed: false,
      reason: "Windows shortcuts (.lnk) are only supported on win32",
      shortcuts: [],
      shims,
      manifestPath: null,
    };
  }

  const defaultLaunchShim = path.join(shims.binDir, "my-ego-launch.cmd");
  const resolvedTargetPath = targetPath ?? defaultLaunchShim;
  const resolvedArgumentsStr =
    argumentsStr ?? (targetPath ? `"${DEFAULT_LAUNCHER_PATH}"` : "");

  const dirs = [];
  let recordedDesktopDir = null;
  let recordedStartMenuDir = null;
  if (shortcutDir) {
    dirs.push(path.resolve(shortcutDir));
  } else {
    recordedDesktopDir =
      desktopDir || (await queryWindowsSpecialFolder("Desktop"));
    const resolvedPrograms =
      startMenuDir || (await queryWindowsSpecialFolder("Programs"));
    if (recordedDesktopDir) dirs.push(recordedDesktopDir);
    if (resolvedPrograms) {
      recordedStartMenuDir = path.join(resolvedPrograms, "my-ego");
      dirs.push(recordedStartMenuDir);
    }
  }

  const shortcuts = [];
  for (const dir of dirs) {
    await fsp.mkdir(dir, { recursive: true });
    const lnkPath = path.join(dir, `${shortcutName}.lnk`);
    const iconStmt = iconLocation
      ? `$s.IconLocation = '${escapePsSingleQuoted(iconLocation)},0';`
      : "";
    const psCmd = [
      "$ErrorActionPreference = 'Stop';",
      "$ws = New-Object -ComObject WScript.Shell;",
      `$s = $ws.CreateShortcut('${escapePsSingleQuoted(lnkPath)}');`,
      `$s.TargetPath = '${escapePsSingleQuoted(resolvedTargetPath)}';`,
      `$s.Arguments = '${escapePsSingleQuoted(resolvedArgumentsStr)}';`,
      `$s.WorkingDirectory = '${escapePsSingleQuoted(workingDirectory)}';`,
      `$s.Description = '${escapePsSingleQuoted(description)}';`,
      targetPath ? "" : "$s.WindowStyle = 7;",
      iconStmt,
      "$s.Save();",
    ].join(" ");
    await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        encodePowerShellCommand(psCmd),
      ],
      { timeout: 10000, windowsHide: true },
    );
    shortcuts.push(lnkPath);
  }

  const manifestPath = path.join(shims.binDir, "install-manifest.json");
  const manifest = {
    version: MY_EGO_VERSION,
    installRoot: REPO_ROOT,
    installedAt: new Date().toISOString(),
    binDir: shims.binDir,
    shims: shims.shims,
    shortcuts,
    desktopDir: recordedDesktopDir,
    startMenuDir: recordedStartMenuDir,
    browserExe: browserExe || null,
    sdkPath: sdkPath || null,
  };
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    installed: shortcuts.length > 0,
    shortcuts,
    shims,
    manifestPath,
  };
}

export function parseOnboardArgs(argv) {
  const opts = {
    nonInteractive: false,
    browser: undefined,
    sourceProfile: undefined,
    targetUserDataDir: undefined,
    installShortcut: false,
    shortcutDir: undefined,
    binDir: undefined,
    items: undefined,
    setAsDefault: false,
    cookieBridge: false,
    cookieBridgeTimeoutMs: 120_000,
    ui: false,
    noOpen: false,
    json: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--onboard") {
      continue;
    } else if (arg === "--ui" || arg === "--gui" || arg === "--open-ui") {
      opts.ui = true;
    } else if (arg === "--no-open") {
      opts.noOpen = true;
    } else if (arg === "--non-interactive" || arg === "--yes" || arg === "-y") {
      opts.nonInteractive = true;
    } else if (arg === "--browser" && i + 1 < argv.length) {
      opts.browser = argv[++i].toLowerCase().trim();
    } else if (arg === "--source-profile" && i + 1 < argv.length) {
      opts.sourceProfile = argv[++i];
    } else if (arg === "--target-user-data-dir" && i + 1 < argv.length) {
      opts.targetUserDataDir = argv[++i];
    } else if (arg === "--install-shortcut") {
      opts.installShortcut = true;
    } else if (arg === "--shortcut-dir" && i + 1 < argv.length) {
      opts.shortcutDir = argv[++i];
    } else if (arg === "--bin-dir" && i + 1 < argv.length) {
      opts.binDir = argv[++i];
    } else if (arg === "--items" && i + 1 < argv.length) {
      opts.items = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--set-default") {
      opts.setAsDefault = true;
    } else if (arg === "--cookie-bridge") {
      opts.cookieBridge = true;
    } else if (arg === "--cookie-bridge-timeout" && i + 1 < argv.length) {
      opts.cookieBridgeTimeoutMs = Number(argv[++i]) || 120_000;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown onboard flag: ${arg}`);
    }
  }
  return opts;
}

export async function runOnboarding(options = {}) {
  const discovered = await discoverBrowserProfiles(options.discoverOptions || {});
  const targetUserDataDir = path.resolve(
    options.targetUserDataDir || resolveDefaultTargetUserDataDir(),
  );
  const interactive =
    !options.nonInteractive &&
    !options.json &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  let selectedProfile = null;
  let wantCookieBridge = Boolean(options.cookieBridge);
  let wantShortcut = Boolean(options.installShortcut);

  if (options.browser) {
    if (!SUPPORTED_BROWSERS.includes(options.browser)) {
      throw new Error(
        `Unsupported browser "${options.browser}" (expected chrome | edge | brave)`,
      );
    }
    selectedProfile =
      discovered.find(
        (p) =>
          p.browser === options.browser &&
          (!options.sourceProfile || p.profileDir === options.sourceProfile),
      ) || null;
  } else if (options.sourceProfile) {
    selectedProfile =
      discovered.find((p) => p.profileDir === options.sourceProfile) || null;
  }

  let rl = null;
  try {
    if (interactive) {
      rl = createInterface({ input: process.stdin, output: process.stdout });
      process.stdout.write("\n=== my-ego Onboarding Wizard ===\n");
      if (discovered.length === 0) {
        process.stdout.write("No Chrome / Edge / Brave profiles detected.\n");
      } else {
        process.stdout.write("Detected installed browser profiles (read-only):\n");
        discovered.forEach((p, idx) => {
          process.stdout.write(
            `  [${idx + 1}] ${p.browser} / ${p.profileDir} (${p.name}${p.email ? ` <${p.email}>` : ""}) — bookmarks=${p.hasBookmarks}, ext=${p.extensionCount}\n`,
          );
        });
        if (!selectedProfile) {
          const answer = (
            await rl.question(
              "Select profile number to import into my-ego (or Enter to skip): ",
            )
          ).trim();
          if (answer) {
            const index = Number(answer) - 1;
            if (Number.isInteger(index) && index >= 0 && index < discovered.length) {
              selectedProfile = discovered[index];
            }
          }
        }
      }

      if (!wantCookieBridge) {
        const cbAnswer = (
          await rl.question(
            "Start one-time Cookie Bridge listener after sync? [y/N]: ",
          )
        )
          .trim()
          .toLowerCase();
        wantCookieBridge = cbAnswer === "y" || cbAnswer === "yes";
      }
      if (!wantShortcut) {
        const scAnswer = (
          await rl.question(
            "Install Desktop/Start Menu shortcut + CLI shims? [y/N]: ",
          )
        )
          .trim()
          .toLowerCase();
        wantShortcut = scAnswer === "y" || scAnswer === "yes";
      }
    }
  } finally {
    rl?.close();
  }

  let legacyPasswordsShredded = null;
  if (!options.dryRun) {
    try {
      const { shredLegacyPasswordsImportFile } = await import("./onboard-ui.mjs");
      legacyPasswordsShredded = await shredLegacyPasswordsImportFile(
        targetUserDataDir,
        options.discoverOptions?.localAppData,
      );
    } catch {
      // Ignore if targetUserDataDir cannot be inspected during non-blocking cleanup.
    }
  }

  let syncReport = null;
  const syncItems = options.items;
  const setAsDefault = Boolean(options.setAsDefault);
  if (selectedProfile && !options.dryRun) {
    const { syncProfileWithCompanionHistory } = await import("./onboard-ui.mjs");
    syncReport = await syncProfileWithCompanionHistory({
      syncFn: syncBrowserProfile,
      browser: selectedProfile.browser,
      sourceUserDataDir: selectedProfile.userDataDir,
      sourceProfileDir: selectedProfile.profileDir,
      targetUserDataDir,
      targetProfileDir: selectedProfile.profileDir,
      ...(syncItems !== undefined ? { items: syncItems } : {}),
      setAsDefault,
      localAppData: options.discoverOptions?.localAppData,
    });
  } else if (options.browser && !selectedProfile && !options.dryRun && !options.ignoreMissingProfile) {
    const { syncProfileWithCompanionHistory } = await import("./onboard-ui.mjs");
    syncReport = await syncProfileWithCompanionHistory({
      syncFn: syncBrowserProfile,
      browser: options.browser,
      ...(options.sourceProfile ? { sourceProfileDir: options.sourceProfile } : {}),
      targetUserDataDir,
      ...(syncItems !== undefined ? { items: syncItems } : {}),
      setAsDefault,
      localAppData: options.discoverOptions?.localAppData,
    });
  }

  let shortcutReport = null;
  if (wantShortcut && !options.dryRun) {
    shortcutReport = await installLauncherShortcuts({
      shortcutDir: options.shortcutDir,
      binDir: options.binDir,
    });
  }

  let cookieBridge = null;
  if (wantCookieBridge && !options.dryRun) {
    const capturedCookies = [];
    const bridge = await startCookieBridgeServer({
      timeoutMs: options.cookieBridgeTimeoutMs || 120_000,
      async onImportCookies(cookies) {
        capturedCookies.push(...cookies);
        if (typeof options.sendCdp === "function") {
          return importCookiesViaCdp(options.sendCdp, cookies);
        }
        return {
          ok: false,
          mode: "failed_offline",
          statusCode: 503,
          succeeded: 0,
          failed: cookies.length,
          error: "No browser CDP connection available",
        };
      },
    });
    cookieBridge = {
      url: bridge.url,
      token: bridge.token,
      extensionDir: EXTENSION_DIR,
      close: bridge.close,
      waitForTransfer: bridge.waitForTransfer,
      capturedCookies,
    };
  }

  return {
    discoveredProfiles: discovered,
    selectedProfile,
    targetUserDataDir,
    extensionDir: EXTENSION_DIR,
    syncReport,
    shortcutReport,
    cookieBridge,
    legacyPasswordsShredded,
  };
}

/**
 * Gracefully launches the localhost graphical onboarding web UI (`onboard-ui.mjs`).
 */
export async function launchOnboardUi({
  port = 0,
  targetUserDataDir = undefined,
  browserPipe = undefined,
  open = true,
  dryRun = false,
  openUrlFn = undefined,
} = {}) {
  const mod = await import("./onboard-ui.mjs");
  const ui = await mod.startOnboardUiServer({
    port,
    targetUserDataDir,
    browserPipe,
    dryRun,
  });
  let openResult = null;
  if (open && !dryRun) {
    const opener = openUrlFn || mod.openUrlInDefaultBrowser;
    openResult = await opener(ui.url);
  }
  return { ...ui, openResult };
}

function redactUrlToken(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.has("token")) {
      parsed.searchParams.set("token", "[REDACTED]");
    }
    return parsed.toString().replace(/%5BREDACTED%5D/gi, "[REDACTED]");
  } catch {
    return rawUrl.replace(/([?&]token=)[^&\s]+/gi, "$1[REDACTED]");
  }
}

export async function runOnboardingCli(argv = process.argv.slice(2)) {
  const opts = parseOnboardArgs(argv);
  if (opts.help) {
    process.stdout.write(
      [
        "Usage: node runtime/onboard.mjs [options]",
        "  --ui, --gui                Launch graphical localhost onboarding web app",
        "  --no-open                  Do not auto-open browser (prints one-time URL in non-JSON mode)",
        "  --non-interactive, --yes   Skip interactive prompts",
        "  --browser <chrome|edge|brave>  Import profile from browser",
        "  --source-profile <dir>     Source profile directory (e.g. Default)",
        "  --target-user-data-dir <dir>  Target my-ego UserData directory",
        "  --install-shortcut         Create Windows Desktop/Start Menu shortcut & CLI shims",
        "  --shortcut-dir <dir>       Custom directory for .lnk shortcut",
        "  --bin-dir <dir>            Custom directory for CLI .cmd shims",
        "  --items <a,b,...>          Explicit opt-in sync items (e.g. bookmarks,preferences)",
        "  --set-default              Mark imported profile as Local State default (opt-in)",
        "  --cookie-bridge            Start one-time Cookie Bridge listener",
        "  --dry-run                  Discover only without writing",
        "  --json                     Print JSON summary",
      ].join("\n") + "\n",
    );
    return 0;
  }

  if (opts.ui) {
    const shouldOpen = !opts.dryRun && !opts.json && !opts.noOpen;
    const { handoffUiUrl } = await import("./onboard-ui.mjs");
    const ui = await launchOnboardUi({
      targetUserDataDir: opts.targetUserDataDir,
      open: false,
      dryRun: opts.dryRun,
    });
    if (opts.json || opts.dryRun) {
      await handoffUiUrl({
        label: "MY_EGO_ONBOARD_UI",
        ui,
        open: false,
        noOpen: opts.noOpen,
        json: true,
        dryRun: opts.dryRun,
        jsonPayload: {
          targetUserDataDir: ui.targetUserDataDir,
          dryRun: opts.dryRun,
        },
        jsonIndent: 2,
      });
      await ui.close();
      return 0;
    }
    await handoffUiUrl({
      label: "MY_EGO_ONBOARD_UI",
      ui,
      open: shouldOpen,
      noOpen: opts.noOpen,
      json: false,
      dryRun: false,
    });
    await new Promise((resolve) => {
      const shutdown = () => ui.close().finally(resolve);
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }

  const result = await runOnboarding(opts);
  if (opts.json) {
    const printable = {
      ...result,
      dryRun: opts.dryRun,
      cookieBridge: result.cookieBridge
        ? {
            url: redactUrlToken(result.cookieBridge.url),
            tokenPresent: Boolean(result.cookieBridge.token),
            hasToken: Boolean(result.cookieBridge.token),
            extensionDir: result.cookieBridge.extensionDir,
          }
        : null,
    };
    process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
    if (result.cookieBridge) {
      await result.cookieBridge.close();
    }
    return 0;
  }

  process.stdout.write(
    `Discovered ${result.discoveredProfiles.length} browser profile(s).\n`,
  );
  if (result.syncReport) {
    process.stdout.write(
      `Synced profile "${result.syncReport.profileName}" -> ${result.syncReport.targetUserDataDir}\n`,
    );
    if (Array.isArray(result.syncReport.warnings) && result.syncReport.warnings.length > 0) {
      for (const w of result.syncReport.warnings) {
        process.stdout.write(`  Warning: ${w}\n`);
      }
    }
  }
  if (result.shortcutReport) {
    process.stdout.write(
      `Installed shortcuts: ${result.shortcutReport.shortcuts.join(", ")}\n`,
    );
    process.stdout.write(
      `Installed CLI shims in: ${result.shortcutReport.shims.binDir}\n`,
    );
  }
  if (result.cookieBridge) {
    process.stdout.write(
      `Cookie Bridge ready!\n  Extension dir: ${result.cookieBridge.extensionDir}\n  Bridge URL: ${result.cookieBridge.url}\n  Bearer token: ${result.cookieBridge.token}\nWaiting for transfer...\n`,
    );
    const outcome = await result.cookieBridge.waitForTransfer;
    process.stdout.write(`Cookie Bridge closed: ${JSON.stringify(outcome)}\n`);
  }
  return 0;
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  // Avoid top-level await here so dynamic import("./onboard-ui.mjs") does not
  // deadlock on onboard-ui.mjs's static back-import of onboard.mjs (exit 13).
  runOnboardingCli(process.argv.slice(2)).then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (err) => {
      process.stderr.write(
        `${err instanceof Error ? err.stack || err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
