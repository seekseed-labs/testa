/**
 * Persistent human + AI browser launcher (`runtime/launch-my-ego.mjs`).
 *
 * Starts either full `chrome.exe` (`MY_EGO_BROWSER_EXE` or `out/perf/chrome.exe`)
 * or fallback `content_shell.exe` with a persistent `--user-data-dir` and
 * `--ego-pipe=<browserPipe>` (explicitly without `--enable-automation` or
 * `--remote-debugging-port`), then hosts `runtime/daemon.mjs` on `--runner-pipe`.
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveDefaultSdkPath, startRunnerDaemon } from "./daemon.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import {
  getChromiumPaths,
  isPortableInstallation,
  REPO_ROOT,
  resolveSdkStateDir,
} from "./local-paths.mjs";
import { runOnboardingCli } from "./onboard.mjs";
import {
  discoverBrowserProfiles,
  importCookiesViaCdp,
  startCookieBridgeServer,
  syncBrowserProfile,
} from "./profile-sync.mjs";
import {
  DEFAULT_BROWSER_PIPE,
  DEFAULT_SENSITIVE_DOMAINS,
  IPC_CAPABILITIES,
  isUnknownMethodError,
  normalizeSensitiveDomainsList,
  redactSensitiveData,
  redactSensitiveText,
  redactUrlTokens,
} from "./protocol.mjs";

const CHROME_RELEASE_EXE = path.join(REPO_ROOT, "dist", "release", "chrome.exe");
const DEFAULT_RUNNER_PIPE =
  process.platform === "win32"
    ? "\\\\.\\pipe\\my-ego-runner"
    : "/tmp/my-ego-runner.sock";

const MAX_STDERR_TAIL_CHARS = 8192;
const GRACEFUL_CLOSE_TIMEOUT_MS = 10000;
const checkedLpacDirs = new Set();

// Chromium uses SHGetFolderPath(CSIDL_LOCAL_APPDATA) to prepare the Windows
// network AppContainer. A newly created profile can have a valid environment
// override while the Shell folder itself is still missing. Chromium then
// records launch error 44 and can persist a fallback for the whole milestone.
// Let Windows resolve its own folder. Never change an existing profile's ACL
// or edit Chromium's network preferences here.
export function prepareWindowsLocalAppData() {
  if (process.platform !== "win32") return;
  const profile = process.env.USERPROFILE;
  if (!profile || !path.isAbsolute(profile)) return;
  const expected = path.join(profile, "AppData", "Local");
  if (fs.statSync(expected, {throwIfNoEntry:false})?.isDirectory()) return;
  const executable = path.join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(executable, [
    "-NoProfile", "-NonInteractive", "-Command",
    "$p=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData," +
    "[Environment+SpecialFolderOption]::Create); " +
    "if (!$p -or ![IO.Directory]::Exists($p)) {exit 1}; 'LOCAL_APP_DATA_READY'",
  ], {encoding:"utf8", windowsHide:true, timeout:8000});
  if (result.status !== 0 || result.stdout?.trim() !== "LOCAL_APP_DATA_READY") {
    throw new Error("Windows could not initialize LocalApplicationData for the network sandbox. Check this Windows user profile and retry.");
  }
}

export function isRestrictedLpacIcaclsText(output) {
  if (!output || typeof output !== "string") return false;
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    // Strictly require S-1-15-2-2 / ALL RESTRICTED APPLICATION PACKAGES (or localized).
    // NEVER match S-1-15-2-1 / ALL APPLICATION PACKAGES alone!
    const hasAllowRxOrFull = /\((?:OI\)\(CI\)\()?(?:RX|F)\)/i.test(line);
    if (!hasAllowRxOrFull) continue;
    if (/(?:\*?S-1-15-2-2\b|ALL\s+RESTRICTED\s+APPLICATION\s+PACKAGES|受限制的应用程序包|限制的应用程序包)/i.test(line)) {
      return true;
    }
  }
  return false;
}

export function hasWindowsLpacRxAcl(targetPath) {
  if (process.platform !== "win32" || !targetPath) return false;
  try {
    const res = spawnSync("icacls", [targetPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout && isRestrictedLpacIcaclsText(res.stdout)) {
      return true;
    }
  } catch {
    // Fall through to locale-independent .NET SID inspection.
  }

  // Locale-independent check: on non-English Windows (e.g. zh-CN), icacls writes
  // OEM codepage text which garbles localized group names when decoded as UTF-8.
  // Query raw SecurityIdentifier S-1-15-2-2 directly via .NET FileSystemSecurity.
  try {
    const escapedPath = String(targetPath).replace(/'/g, "''");
    const ps = `$acl = (Get-Item -LiteralPath '${escapedPath}').GetAccessControl('Access'); $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]); $ok = $false; foreach ($r in $rules) { if ($r.IdentityReference.Value -eq 'S-1-15-2-2' -and $r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) { $rights = [int]$r.FileSystemRights; $hasRx = (($rights -band 0x200a9) -eq 0x200a9) -or (($rights -band 0x1200a9) -eq 0x1200a9) -or (($rights -band 0x1f01ff) -eq 0x1f01ff) -or ($r.FileSystemRights.ToString() -match 'ReadAndExecute|FullControl'); $inh = $r.InheritanceFlags; if ($hasRx -and $inh.HasFlag([System.Security.AccessControl.InheritanceFlags]::ContainerInherit) -and $inh.HasFlag([System.Security.AccessControl.InheritanceFlags]::ObjectInherit)) { $ok = $true; break } } }; if ($ok) { 'OK' }`;
    const psRes = spawnSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", ps],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
    );
    return psRes.status === 0 && /\bOK\b/.test(psRes.stdout || "");
  } catch {
    return false;
  }
}

export function ensureWindowsLpacAcl(browserExeDir) {
  if (process.platform !== "win32" || !browserExeDir) {
    return { skipped: true, granted: false };
  }
  const resolvedDir = path.resolve(browserExeDir);
  if (checkedLpacDirs.has(resolvedDir)) {
    return { skipped: true, cached: true, granted: false, alreadyPresent: true };
  }
  if (hasWindowsLpacRxAcl(resolvedDir)) {
    checkedLpacDirs.add(resolvedDir);
    return { skipped: false, alreadyPresent: true, granted: false };
  }
  try {
    const grantRes = spawnSync(
      "icacls",
      [
        resolvedDir,
        "/grant",
        "*S-1-15-2-2:(OI)(CI)(RX)",
        "/grant",
        "*S-1-15-2-1:(OI)(CI)(RX)",
        "/T",
        "/Q",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    const ok = grantRes.status === 0 && hasWindowsLpacRxAcl(resolvedDir);
    if (ok) {
      checkedLpacDirs.add(resolvedDir);
    } else {
      const detail = (grantRes.stderr || grantRes.stdout || "").trim();
      process.stderr.write(
        `[launch-my-ego] WARNING: Failed to grant *S-1-15-2-2 (ALL RESTRICTED APPLICATION PACKAGES) RX ACL on ${resolvedDir} (status=${grantRes.status})${detail ? `: ${detail}` : ""}\n`,
      );
    }
    return { skipped: false, alreadyPresent: false, granted: ok };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[launch-my-ego] WARNING: Failed to grant *S-1-15-2-2 (ALL RESTRICTED APPLICATION PACKAGES) RX ACL on ${resolvedDir}: ${message}\n`,
    );
    return {
      skipped: false,
      alreadyPresent: false,
      granted: false,
      error: message,
    };
  }
}

export function resolveRuntimeStateDir(explicitDir) {
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  if (process.env.MY_EGO_STATE_DIR?.trim()) {
    return path.resolve(process.env.MY_EGO_STATE_DIR.trim());
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "my-ego", "run");
  }
  return path.join(os.homedir(), ".config", "my-ego", "run");
}

export function getDaemonLockPaths(
  runnerPipe = DEFAULT_RUNNER_PIPE,
  stateDir = undefined,
) {
  const dir = resolveRuntimeStateDir(stateDir);
  const hash = crypto
    .createHash("sha256")
    .update(String(runnerPipe))
    .digest("hex")
    .slice(0, 16);
  return {
    stateDir: dir,
    lockPath: path.join(dir, `daemon-${hash}.lock`),
    startupLockPath: path.join(dir, `startup-${hash}.lock`),
    statePath: path.join(dir, `daemon-${hash}.json`),
    runnerStatePath: path.join(dir, "my-ego-runner.state.json"),
  };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isPipeReachable(pipeName, timeoutMs = 400) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(pipeName);
    const done = (reachable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function readDaemonState(
  runnerPipe = DEFAULT_RUNNER_PIPE,
  stateDir = undefined,
) {
  const { statePath, runnerStatePath } = getDaemonLockPaths(
    runnerPipe,
    stateDir,
  );
  for (const candidate of [statePath, runnerStatePath]) {
    try {
      const raw = await fsp.readFile(candidate, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (
          candidate === runnerStatePath &&
          parsed.runnerPipe &&
          parsed.runnerPipe !== runnerPipe
        ) {
          continue;
        }
        return parsed;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Reads daemon state with all sensitive fields (`humanToken`, `token`,
 * tokenized URLs) redacted for public CLI/UI/diagnostic output.
 */
export async function readPublicDaemonState(
  runnerPipe = DEFAULT_RUNNER_PIPE,
  stateDir = undefined,
) {
  const raw = await readDaemonState(runnerPipe, stateDir);
  return raw ? redactSensitiveData(raw) : null;
}

/**
 * Loads persisted pause & policy config (`my-ego-dashboard-config.json`) from
 * `userDataDir` before launching the browser.
 *
 * Semantics:
 * - Missing file (`ENOENT`): returns developer-compatible defaults with
 *   `autoGuardEnabled: true`, `paused: false`, `defaultPolicy: "full"`,
 *   `configStatus: "default"`.
 * - Corrupt, unreadable, or schema-invalid file: FAILS CLOSED to
 *   `paused: true`, `pauseReason: "policy_load_failed"`,
 *   `defaultPolicy: "guarded"`, `autoGuardEnabled: true`,
 *   `configStatus: "corrupt"`.
 *
 * @param {string} userDataDir
 */
export async function loadStartupPolicyConfig(userDataDir) {
  const resolvedDir = resolveUserDataDir(userDataDir);
  const configPath = path.join(resolvedDir, "my-ego-dashboard-config.json");
  const failClosed = (err) => ({
    version: 2,
    paused: true,
    pauseReason: "policy_load_failed",
    pauseGeneration: 0,
    pausedAt: null,
    resumedAt: null,
    defaultPolicy: "guarded",
    autoGuardEnabled: true,
    requireEphemeral: true,
    sensitiveDomains: [...DEFAULT_SENSITIVE_DOMAINS],
    updatedAt: null,
    configPath,
    configStatus: "corrupt",
    configError: redactSensitiveText(
      err instanceof Error ? err.message : String(err),
    ),
  });

  let raw;
  try {
    raw = await fsp.readFile(configPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        version: 2,
        paused: false,
        pauseReason: "",
        pauseGeneration: 0,
        pausedAt: null,
        resumedAt: null,
        defaultPolicy: "full",
        autoGuardEnabled: true,
        requireEphemeral: false,
        sensitiveDomains: [...DEFAULT_SENSITIVE_DOMAINS],
        updatedAt: null,
        configPath,
        configStatus: "default",
        configError: null,
      };
    }
    return failClosed(err);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return failClosed(err);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return failClosed(new Error("Policy config must be a JSON object"));
  }

  if (parsed.paused !== undefined && typeof parsed.paused !== "boolean") {
    return failClosed(new Error("Policy config field 'paused' must be boolean"));
  }
  if (
    parsed.pauseReason !== undefined &&
    parsed.pauseReason !== null &&
    typeof parsed.pauseReason !== "string"
  ) {
    return failClosed(
      new Error("Policy config field 'pauseReason' must be string"),
    );
  }
  if (
    parsed.pauseGeneration !== undefined &&
    parsed.pauseGeneration !== null &&
    (typeof parsed.pauseGeneration !== "number" ||
      !Number.isSafeInteger(parsed.pauseGeneration) ||
      parsed.pauseGeneration < 0)
  ) {
    return failClosed(
      new Error(
        "Policy config field 'pauseGeneration' must be a non-negative integer",
      ),
    );
  }
  if (
    parsed.defaultPolicy !== undefined &&
    parsed.defaultPolicy !== "full" &&
    parsed.defaultPolicy !== "guarded"
  ) {
    return failClosed(
      new Error('Policy config field \'defaultPolicy\' must be "full" or "guarded"'),
    );
  }
  if (
    parsed.autoGuardEnabled !== undefined &&
    typeof parsed.autoGuardEnabled !== "boolean"
  ) {
    return failClosed(
      new Error("Policy config field 'autoGuardEnabled' must be boolean"),
    );
  }
  if (
    parsed.requireEphemeral !== undefined &&
    typeof parsed.requireEphemeral !== "boolean"
  ) {
    return failClosed(
      new Error("Policy config field 'requireEphemeral' must be boolean"),
    );
  }

  let sensitiveDomains = [...DEFAULT_SENSITIVE_DOMAINS];
  if (parsed.sensitiveDomains !== undefined) {
    try {
      sensitiveDomains = normalizeSensitiveDomainsList(parsed.sensitiveDomains);
    } catch (err) {
      return failClosed(err);
    }
  }

  const paused = parsed.paused === true;
  const pauseReason = paused
    ? (typeof parsed.pauseReason === "string" && parsed.pauseReason.trim()
        ? parsed.pauseReason.trim()
        : "human_paused")
    : "";

  return {
    version: 2,
    paused,
    pauseReason,
    pauseGeneration:
      typeof parsed.pauseGeneration === "number" ? parsed.pauseGeneration : 0,
    pausedAt: typeof parsed.pausedAt === "string" ? parsed.pausedAt : null,
    resumedAt: typeof parsed.resumedAt === "string" ? parsed.resumedAt : null,
    defaultPolicy:
      parsed.defaultPolicy === "guarded" ? "guarded" : "full",
    autoGuardEnabled:
      typeof parsed.autoGuardEnabled === "boolean"
        ? parsed.autoGuardEnabled
        : true,
    requireEphemeral: parsed.requireEphemeral === true,
    sensitiveDomains,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    configPath,
    configStatus: "loaded",
    configError: null,
  };
}

async function connectShimWithRetry(
  browserPipe,
  { createShimFn = createEgoShim, timeoutMs = 15000, shouldAbort = () => false } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !shouldAbort()) {
    try {
      return await createShimFn(browserPipe);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      throw err;
    }
  }
  if (shouldAbort()) {
    const err = new Error("Startup policy hydration aborted");
    err.error_code = "EGO_BROWSER_UNAVAILABLE";
    throw err;
  }
  const err = new Error(
    `Timed out connecting to browser pipe for policy hydration (${browserPipe})`,
  );
  err.error_code = "EGO_BROWSER_UNAVAILABLE";
  throw err;
}

/**
 * Authenticates as `role: "human"` and hydrates pause + policy + auto-guard
 * state onto the browser host BEFORE admitting the runner daemon.
 *
 * Feature-negotiates cleanly for older hosts that do not advertise
 * `policy_hydration_v1`. On older hosts, if saved policy is paused or corrupt,
 * fails closed (refuses to admit runner unless `allowLegacyWhenPaused` is set).
 */
export async function hydrateHostPolicyState({
  browserPipe,
  humanToken,
  policyConfig,
  startupUiUrls = [],
  createShimFn = createEgoShim,
  timeoutMs = 15000,
  shouldAbort = () => false,
  allowLegacyWhenPaused = false,
} = {}) {
  const shim = await connectShimWithRetry(browserPipe, {
    createShimFn,
    timeoutMs,
    shouldAbort,
  });

  const requireEphemeral = policyConfig?.requireEphemeral === true;
  const assertLegacyAllowed = (subject, ipcLabel) => {
    if ((policyConfig?.paused || policyConfig?.configStatus === "corrupt") && !allowLegacyWhenPaused) {
      const isoSuffix = requireEphemeral
        ? ` and ${IPC_CAPABILITIES.TASK_ISOLATION_V1}`
        : "";
      const err = new Error(
        `${subject} ${ipcLabel}${isoSuffix} while startup policy requires fail-closed pause (${policyConfig?.pauseReason || "paused"})`,
      );
      err.error_code =
        policyConfig?.configStatus === "corrupt"
          ? "EGO_POLICY_BLOCKED"
          : "EGO_AGENT_PAUSED";
      throw err;
    }
    if (requireEphemeral) {
      const err = new Error(
        `${subject} does not advertise ${IPC_CAPABILITIES.TASK_ISOLATION_V1} while startup policy requires ephemeral task isolation`,
      );
      err.error_code = "EGO_POLICY_BLOCKED";
      throw err;
    }
  };

  try {
    if (typeof shim.ego.hello !== "function") {
      assertLegacyAllowed("Legacy host", "lacks pause/hydration IPC");
      return {
        ok: true,
        supported: false,
        isolationSupported: false,
        legacyHost: true,
        capabilities: [],
        hydrated: false,
        defaultPolicyApplied: false,
        hostState: null,
      };
    }

    const helloRes = await shim.ego.hello({
      role: "human",
      agentLabel: "my-ego-launcher",
      ...(humanToken ? { humanToken } : {}),
    });

    if (
      helloRes &&
      typeof helloRes === "object" &&
      typeof helloRes.error === "string"
    ) {
      if (isUnknownMethodError(helloRes)) {
        assertLegacyAllowed("Legacy host", "lacks hello/hydration IPC");
        return {
          ok: true,
          supported: false,
          isolationSupported: false,
          legacyHost: true,
          capabilities: [],
          hydrated: false,
          defaultPolicyApplied: false,
          hostState: null,
        };
      }
      const err = new Error(
        `Launcher human hello rejected (${helloRes.error_code || "EGO_POLICY_BLOCKED"}): ${redactSensitiveText(helloRes.error)}`,
      );
      err.error_code = helloRes.error_code || "EGO_POLICY_BLOCKED";
      throw err;
    }

    const capabilities = Array.isArray(helloRes?.capabilities)
      ? helloRes.capabilities.filter((c) => typeof c === "string")
      : [];
    const supportsHydration = capabilities.includes(
      IPC_CAPABILITIES.POLICY_HYDRATION_V1,
    );
    const supportsIsolation = capabilities.includes(
      IPC_CAPABILITIES.TASK_ISOLATION_V1,
    );

    if (!supportsHydration || typeof shim.ego.hydratePolicyState !== "function") {
      assertLegacyAllowed(
        "Host",
        `does not advertise ${IPC_CAPABILITIES.POLICY_HYDRATION_V1}`,
      );
      let defaultPolicyApplied = false;
      if (
        policyConfig?.defaultPolicy === "guarded" &&
        typeof shim.ego.setDefaultPolicy === "function"
      ) {
        const polRes = await shim.ego.setDefaultPolicy({
          policyMode: "guarded",
        });
        if (
          polRes &&
          typeof polRes === "object" &&
          typeof polRes.error === "string"
        ) {
          if (!isUnknownMethodError(polRes)) {
            const err = new Error(
              `Failed to apply guarded defaultPolicy on legacy host: ${redactSensitiveText(polRes.error)}`,
            );
            err.error_code = polRes.error_code || "EGO_POLICY_BLOCKED";
            throw err;
          }
        } else if (polRes && polRes.ok !== false) {
          defaultPolicyApplied = true;
        }
      }
      return {
        ok: true,
        supported: false,
        isolationSupported: false,
        legacyHost: true,
        capabilities,
        hydrated: false,
        defaultPolicyApplied,
        hostState: null,
      };
    }

    if (requireEphemeral && !supportsIsolation) {
      const err = new Error(
        `Host does not advertise ${IPC_CAPABILITIES.TASK_ISOLATION_V1} while startup policy requires ephemeral task isolation`,
      );
      err.error_code = "EGO_POLICY_BLOCKED";
      throw err;
    }

    const hydratePayload = {
      paused: Boolean(policyConfig?.paused),
      ...(policyConfig?.paused && policyConfig?.pauseReason
        ? { pauseReason: String(policyConfig.pauseReason) }
        : {}),
      defaultPolicy:
        policyConfig?.defaultPolicy === "guarded" ? "guarded" : "full",
      autoGuardEnabled:
        typeof policyConfig?.autoGuardEnabled === "boolean"
          ? policyConfig.autoGuardEnabled
          : true,
      ...(supportsIsolation ? { requireEphemeral } : {}),
      sensitiveDomains: Array.isArray(policyConfig?.sensitiveDomains)
        ? policyConfig.sensitiveDomains
        : [...DEFAULT_SENSITIVE_DOMAINS],
    };

    const hydrateRes = await shim.ego.hydratePolicyState(hydratePayload);
    if (
      !hydrateRes ||
      typeof hydrateRes !== "object" ||
      typeof hydrateRes.error === "string" ||
      hydrateRes.ok !== true ||
      hydrateRes.hydrated !== true
    ) {
      const code = hydrateRes?.error_code || "EGO_POLICY_BLOCKED";
      const detail = redactSensitiveText(
        hydrateRes?.error || "Host failed to confirm policy hydration",
      );
      const err = new Error(`Policy hydration failed (${code}): ${detail}`);
      err.error_code = code;
      throw err;
    }
    if (requireEphemeral && hydrateRes.requireEphemeral !== true) {
      const err = new Error(
        `Host failed to confirm requireEphemeral enforcement (${IPC_CAPABILITIES.TASK_ISOLATION_V1})`,
      );
      err.error_code = "EGO_POLICY_BLOCKED";
      throw err;
    }

    // These loopback URLs contain temporary handoff credentials. Send them
    // only over the authenticated browser connection, never as argv.
    for (const url of startupUiUrls) {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
        throw new Error("Expected a loopback setup or dashboard address");
      }
      const opened = await shim.ego.openUserWindow({ url });
      if (opened?.ok !== true) {
        throw new Error("The browser could not open its local control window");
      }
    }

    return {
      ok: true,
      supported: true,
      isolationSupported: supportsIsolation,
      legacyHost: false,
      capabilities,
      hydrated: true,
      defaultPolicyApplied: true,
      hostState: redactSensitiveData(hydrateRes),
    };
  } finally {
    await shim.close().catch(() => {});
  }
}

export async function acquireExclusiveFileLock(
  lockPath,
  { timeoutMs = 10000, pollMs = 50, metadata = {} } = {},
) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const lockToken = crypto.randomBytes(16).toString("hex");
      const handle = await fsp.open(lockPath, "wx");
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            lockToken,
            createdAt: Date.now(),
            ...metadata,
          }),
          "utf8",
        );
      } catch {
        // Best-effort metadata write; lock ownership is the file creation itself.
      }
      let released = false;
      return {
        lockPath,
        lockToken,
        async release() {
          if (released) return;
          released = true;
          await handle.close().catch(() => {});
          try {
            const currentRaw = await fsp.readFile(lockPath, "utf8");
            const currentInfo = JSON.parse(currentRaw);
            if (currentInfo?.lockToken !== lockToken) {
              return;
            }
          } catch {
            // If the file is missing or unreadable, do not blindly unlink another process's lock.
            return;
          }
          await fsp.rm(lockPath, { force: true }).catch(() => {});
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      let stale = false;
      try {
        const raw = await fsp.readFile(lockPath, "utf8");
        const info = JSON.parse(raw);
        if (typeof info?.pid === "number") {
          // NEVER steal a lock while info.pid is alive, regardless of file age.
          stale = !isProcessAlive(info.pid);
        } else {
          const stat = await fsp.stat(lockPath);
          if (Date.now() - stat.mtimeMs > 5000) {
            stale = true;
          }
        }
      } catch {
        try {
          const stat = await fsp.stat(lockPath);
          if (Date.now() - stat.mtimeMs > 5000) {
            stale = true;
          }
        } catch {
          stale = true;
        }
      }
      if (stale) {
        await fsp.rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error(
          `Timed out acquiring single-instance lock: ${lockPath}`,
        );
        lockErr.code = "EGO_LOCK_TIMEOUT";
        throw lockErr;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

export function resolveBrowserExe(explicit, opts = {}) {
  const mode = (
    opts.browserMode ||
    process.env.MY_EGO_BROWSER_MODE ||
    "chrome"
  )
    .toLowerCase()
    .trim();

  if (explicit) {
    if (fs.existsSync(explicit)) {
      return explicit;
    }
    throw new Error(`Requested browser executable not found: ${explicit}`);
  }
  const envExe = process.env.MY_EGO_BROWSER_EXE?.trim();
  if (envExe) {
    if (fs.existsSync(envExe)) {
      return envExe;
    }
    throw new Error(`MY_EGO_BROWSER_EXE not found: ${envExe}`);
  }
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : REPO_ROOT;
  const releaseChromeExe = opts.repoRoot
    ? path.join(repoRoot, "dist", "release", "chrome.exe")
    : CHROME_RELEASE_EXE;
  const portable =
    typeof opts.isPortable === "boolean"
      ? opts.isPortable
      : isPortableInstallation(repoRoot);
  const { chromePerfExe, contentShellPerfExe } = getChromiumPaths({
    chromiumSrc: opts.chromiumSrc,
  });

  if (mode === "content_shell" || mode === "content-shell") {
    if (!portable && fs.existsSync(contentShellPerfExe)) {
      return contentShellPerfExe;
    }
    throw new Error(
      portable
        ? "content_shell fallback is disabled in a portable installation; pass --browser-exe or set MY_EGO_BROWSER_EXE"
        : `content_shell executable not found at ${contentShellPerfExe}`,
    );
  }
  if (fs.existsSync(releaseChromeExe)) {
    return releaseChromeExe;
  }
  if (portable) {
    throw new Error(
      `Release Chrome executable not found at ${releaseChromeExe} in portable installation (refusing fallback to adjacent developer builds; pass --browser-exe or set MY_EGO_BROWSER_EXE)`,
    );
  }
  if (fs.existsSync(chromePerfExe)) {
    return chromePerfExe;
  }
  throw new Error(
    `Chrome executable not found at ${releaseChromeExe} or ${chromePerfExe} (refusing silent fallback to content_shell.exe; pass --browser-exe or browserMode: "content_shell")`,
  );
}

export function resolveUserDataDir(explicit) {
  if (explicit) {
    return path.resolve(explicit);
  }
  if (process.env.MY_EGO_USER_DATA_DIR) {
    return path.resolve(process.env.MY_EGO_USER_DATA_DIR);
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "my-ego", "UserData");
  }
  return path.join(os.homedir(), ".config", "my-ego", "UserData");
}

function parseArgs(argv) {
  let browserExe = null;
  let browserMode = undefined;
  let userDataDir = null;
  let browserPipe = process.env.MY_EGO_PIPE || DEFAULT_BROWSER_PIPE;
  let runnerPipe = process.env.MY_EGO_RUNNER_PIPE || DEFAULT_RUNNER_PIPE;
  let sdkPath = process.env.MY_EGO_SDK_PATH || undefined;
  let attach = false;
  let onboard = false;
  let openOnboard = false;
  let openDashboard = false;
  let listBrowserProfiles = false;
  let syncFrom = undefined;
  let sourceProfile = undefined;
  let cookieBridge = false;
  let humanToken = process.env.MY_EGO_HUMAN_TOKEN || undefined;
  let maxWorkers = undefined;
  let requireHydration = undefined;
  const extraBrowserArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--browser-exe" && i + 1 < argv.length) {
      browserExe = argv[++i];
    } else if (arg === "--browser-mode" && i + 1 < argv.length) {
      browserMode = argv[++i];
    } else if (arg === "--user-data-dir" && i + 1 < argv.length) {
      userDataDir = argv[++i];
    } else if ((arg === "--browser-pipe" || arg === "-b") && i + 1 < argv.length) {
      browserPipe = argv[++i];
    } else if ((arg === "--runner-pipe" || arg === "-r") && i + 1 < argv.length) {
      runnerPipe = argv[++i];
    } else if (arg === "--sdk" && i + 1 < argv.length) {
      sdkPath = argv[++i];
    } else if (arg === "--human-token" && i + 1 < argv.length) {
      humanToken = argv[++i];
    } else if (arg === "--max-workers" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed > 0) {
        maxWorkers = parsed;
      }
    } else if (arg === "--no-require-hydration") {
      requireHydration = false;
    } else if (arg === "--require-hydration") {
      requireHydration = true;
    } else if (arg === "--attach") {
      attach = true;
    } else if (arg === "--onboard") {
      onboard = true;
    } else if (arg === "--open-onboard") {
      openOnboard = true;
    } else if (arg === "--open-dashboard") {
      openDashboard = true;
    } else if (arg === "--list-browser-profiles") {
      listBrowserProfiles = true;
    } else if (arg === "--sync-from" && i + 1 < argv.length) {
      syncFrom = argv[++i];
    } else if (arg === "--source-profile" && i + 1 < argv.length) {
      sourceProfile = argv[++i];
    } else if (arg === "--cookie-bridge") {
      cookieBridge = true;
    } else {
      extraBrowserArgs.push(arg);
    }
  }
  const skipBrowserResolve = listBrowserProfiles || attach || onboard;
  return {
    browserExe: skipBrowserResolve
      ? null
      : resolveBrowserExe(browserExe, { browserMode }),
    browserMode,
    userDataDir: attach && !userDataDir ? null : resolveUserDataDir(userDataDir),
    browserPipe,
    runnerPipe,
    sdkPath,
    attach,
    onboard,
    openOnboard,
    openDashboard,
    listBrowserProfiles,
    syncFrom,
    sourceProfile,
    cookieBridge,
    humanToken,
    maxWorkers,
    requireHydration,
    extraBrowserArgs,
  };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return { ok: true, alreadyExited: true };
  }
  if (process.platform === "win32" && child.pid) {
    const res = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (
      res.status === 0 ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      return { ok: true, status: res.status ?? 0 };
    }
    try {
      process.kill(child.pid, 0);
    } catch {
      return { ok: true, status: res.status ?? 0 };
    }
    try {
      const killed = child.kill("SIGKILL");
      return { ok: killed, fallbackSigkill: true, taskkillStatus: res.status };
    } catch (err) {
      return {
        ok: false,
        taskkillStatus: res.status,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const killed = child.kill("SIGKILL");
  return { ok: killed };
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

export async function gracefulBrowserClose(
  browserPipe,
  child,
  timeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS,
  humanToken = undefined,
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  let shim = null;
  try {
    shim = await Promise.race([
      createEgoShim(browserPipe),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("connect timeout")), 500),
      ),
    ]);
  } catch {
    return waitForChildExit(child, 100);
  }

  let cdpRejected = false;
  let cdpAccepted = false;
  try {
    if (typeof shim.ego.hello === "function") {
      await Promise.race([
        shim.ego
          .hello({
            role: "human",
            agentLabel: "my-ego-launcher",
            ...(humanToken ? { humanToken } : {}),
          })
          .catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    shim.ego.onSendCDPMessageError = () => {
      cdpRejected = true;
    };
    shim.ego.onCDPMessage = (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg && msg.id === 1) {
          if (msg.error) {
            cdpRejected = true;
          } else {
            cdpAccepted = true;
          }
        }
      } catch {
        // Ignore malformed payloads during shutdown.
      }
    };
    shim.ego.sendCDPMessage(
      JSON.stringify({ id: 1, method: "Browser.close", params: {} }),
    );
  } catch {
    await shim.close().catch(() => {});
    return false;
  }

  // Wait up to timeoutMs, closing the client shim once Browser.close is acknowledged
  // and exiting early if Browser.close itself returned an error.
  const deadline = Date.now() + timeoutMs;
  let shimClosed = false;
  while (Date.now() < deadline) {
    if (cdpAccepted && !shimClosed) {
      shimClosed = true;
      await shim.close().catch(() => {});
    }
    const remaining = Math.min(200, Math.max(10, deadline - Date.now()));
    const exited = await waitForChildExit(child, remaining);
    if (exited) {
      if (!shimClosed) await shim.close().catch(() => {});
      return true;
    }
    if (cdpRejected) {
      break;
    }
  }
  if (!shimClosed) await shim.close().catch(() => {});
  return child.exitCode !== null || child.signalCode !== null;
}

export async function startCookieBridgeForPipe(
  browserPipe,
  bridgeOptions = {},
  humanToken = undefined,
) {
  const effectiveHumanToken =
    typeof humanToken === "string" && humanToken.trim()
      ? humanToken.trim()
      : typeof bridgeOptions?.humanToken === "string" &&
          bridgeOptions.humanToken.trim()
        ? bridgeOptions.humanToken.trim()
        : undefined;
  const createShimFn = bridgeOptions?.createShimFn || createEgoShim;

  return startCookieBridgeServer({
    ...bridgeOptions,
    async onImportCookies(cookies) {
      const shim = await createShimFn(browserPipe);
      let createdTemp = false;
      try {
        if (typeof shim.ego.hello === "function" && effectiveHumanToken) {
          const helloRes = await shim.ego.hello({
            role: "human",
            agentLabel: "my-ego-cookie-bridge",
            humanToken: effectiveHumanToken,
          });
          if (
            helloRes &&
            typeof helloRes === "object" &&
            typeof helloRes.error === "string" &&
            !isUnknownMethodError(helloRes)
          ) {
            throw new Error(
              `Cookie bridge human auth rejected (${helloRes.error_code || "EGO_POLICY_BLOCKED"}): ${redactSensitiveText(helloRes.error)}`,
            );
          }
        }

        // Never reuse an existing agent TaskSpace; always isolate imports in a
        // dedicated temporary space and close it in `finally`.
        const suffix = crypto.randomBytes(4).toString("hex");
        const created = await shim.ego.createTaskSpace(
          `cookie-bridge-${Date.now()}-${suffix}`,
        );
        if (created?.error) {
          throw new Error(
            `${redactSensitiveText(created.error)} (${created.error_code || "EGO_OPERATION_FAILED"})`,
          );
        }
        const spaceId = created.id;
        createdTemp = true;

        shim.ego.useTaskSpace(spaceId);
        const tabsRes = await shim.ego.listTabs();
        const tab = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs[0] : null;
        if (!tab?.targetId) {
          throw new Error("No target tab available for Network.setCookie");
        }

        let nextCdpId = 1;
        const pendingCdp = new Map();
        shim.ego.onCDPMessage = (raw) => {
          try {
            const msg = JSON.parse(raw);
            if (msg && Object.prototype.hasOwnProperty.call(msg, "id")) {
              const entry = pendingCdp.get(msg.id);
              if (entry) {
                pendingCdp.delete(msg.id);
                if (msg.error) {
                  entry.reject(new Error(msg.error.message || "CDP error"));
                } else {
                  entry.resolve(msg.result || {});
                }
              }
            }
          } catch {
            // Ignore malformed CDP payloads.
          }
        };
        const sendCdp = (method, params = {}, sessionId = undefined) =>
          new Promise((resolve, reject) => {
            const id = nextCdpId++;
            const timer = setTimeout(() => {
              pendingCdp.delete(id);
              reject(new Error(`CDP ${method} timed out`));
            }, 5000);
            pendingCdp.set(id, {
              resolve: (val) => {
                clearTimeout(timer);
                resolve(val);
              },
              reject: (err) => {
                clearTimeout(timer);
                reject(err);
              },
            });
            const payload = sessionId
              ? { id, sessionId, method, params }
              : { id, method, params };
            shim.ego.sendCDPMessage(JSON.stringify(payload));
          });

        const attached = await sendCdp("Target.attachToTarget", {
          targetId: tab.targetId,
          flatten: true,
        });
        const sessionId = attached.sessionId;
        await sendCdp("Network.enable", {}, sessionId);
        return await importCookiesViaCdp(
          (method, params) => sendCdp(method, params, sessionId),
          cookies,
        );
      } finally {
        if (createdTemp) {
          await shim.ego.closeTaskSpace().catch(() => {});
        }
        await shim.close().catch(() => {});
      }
    },
  });
}

export async function launchMyEgo(opts = {}) {
  const browserPipe = opts.browserPipe || DEFAULT_BROWSER_PIPE;
  const runnerPipe = opts.runnerPipe || DEFAULT_RUNNER_PIPE;
  const resolvedUserDataDir = resolveUserDataDir(opts.userDataDir);
  const rawHumanToken =
    typeof opts.humanToken === "string" && opts.humanToken.trim()
      ? opts.humanToken.trim()
      : process.env.MY_EGO_HUMAN_TOKEN?.trim() || "";
  const humanToken = rawHumanToken || crypto.randomBytes(32).toString("hex");

  let instanceLock = null;
  const lockPaths = getDaemonLockPaths(runnerPipe, opts.stateDir);
  let statePath = null;
  let runnerStatePath = null;
  if (opts.singleInstance !== false && !opts.attach) {
    if (await isPipeReachable(runnerPipe, 250)) {
      const runningErr = new Error(
        `my-ego daemon is already running on ${runnerPipe}`,
      );
      runningErr.code = "EGO_ALREADY_RUNNING";
      runningErr.runnerPipe = runnerPipe;
      throw runningErr;
    }
    statePath = lockPaths.statePath;
    runnerStatePath = lockPaths.runnerStatePath;
    instanceLock = await acquireExclusiveFileLock(lockPaths.lockPath, {
      timeoutMs: opts.lockTimeoutMs ?? 5000,
      metadata: {
        runnerPipe,
        browserPipe,
        userDataDir: resolvedUserDataDir,
      },
    });
    if (await isPipeReachable(runnerPipe, 250)) {
      await instanceLock.release().catch(() => {});
      const runningErr = new Error(
        `my-ego daemon is already running on ${runnerPipe}`,
      );
      runningErr.code = "EGO_ALREADY_RUNNING";
      runningErr.runnerPipe = runnerPipe;
      throw runningErr;
    }
  }

  let onboardUi = null;
  let dashboardUi = null;
  const cleanupLockAndUi = async () => {
    if (onboardUi) {
      await onboardUi.close().catch(() => {});
      onboardUi = null;
    }
    if (dashboardUi) {
      await dashboardUi.close().catch(() => {});
      dashboardUi = null;
    }
    for (const sp of [statePath, runnerStatePath]) {
      if (!sp) continue;
      try {
        const raw = await fsp.readFile(sp, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed?.pid === process.pid && parsed?.runnerPipe === runnerPipe) {
          await fsp.rm(sp, { force: true }).catch(() => {});
        }
      } catch {
        // Already removed or unreadable.
      }
    }
    if (instanceLock) {
      await instanceLock.release().catch(() => {});
      instanceLock = null;
    }
  };

  try {
    let syncReport = null;
    if (opts.syncFrom) {
      syncReport = await syncBrowserProfile({
        browser: opts.syncFrom,
        ...(opts.sourceProfile ? { sourceProfileDir: opts.sourceProfile } : {}),
        targetUserDataDir: resolvedUserDataDir,
        ...(opts.syncOptions || {}),
      });
    }

    if (opts.openOnboard) {
      const { startOnboardUiServer } = await import("./onboard-ui.mjs");
      onboardUi = await startOnboardUiServer({
        targetUserDataDir: resolvedUserDataDir,
        browserPipe,
        humanToken: opts.attach ? rawHumanToken : humanToken,
      });
    }
    if (opts.openDashboard) {
      const { startDashboardUiServer } = await import("./dashboard-ui.mjs");
      dashboardUi = await startDashboardUiServer({
        targetUserDataDir: resolvedUserDataDir,
        browserPipe,
        runnerPipe,
        stateDir: opts.stateDir,
        humanToken: opts.attach ? rawHumanToken : humanToken,
      });
    }

    if (opts.attach) {
      let attachGate = {
        supported: null,
        paused: false,
        pauseReason: "",
        pauseGeneration: 0,
        hydrationPending: false,
      };
      if (rawHumanToken) {
        let probeShim = null;
        try {
          probeShim = await (opts.createShimFn || createEgoShim)(browserPipe);
          if (typeof probeShim.ego.hello === "function") {
            const helloRes = await probeShim.ego.hello({
              role: "human",
              agentLabel: "my-ego-launcher-attach",
              humanToken: rawHumanToken,
            });
            if (
              helloRes &&
              typeof helloRes === "object" &&
              typeof helloRes.error !== "string"
            ) {
              const caps = Array.isArray(helloRes.capabilities)
                ? helloRes.capabilities
                : [];
              if (caps.includes(IPC_CAPABILITIES.HOST_POLICY_STATE_V1)) {
                attachGate.supported = true;
                attachGate.paused = Boolean(helloRes.paused);
                attachGate.pauseReason =
                  typeof helloRes.pauseReason === "string"
                    ? helloRes.pauseReason
                    : "";
                attachGate.pauseGeneration = Number.isInteger(
                  helloRes.pauseGeneration,
                )
                  ? helloRes.pauseGeneration
                  : 0;
                attachGate.hydrationPending =
                  Boolean(helloRes.hydrationRequired) &&
                  !Boolean(helloRes.hydrated);
              } else {
                attachGate.supported = false;
              }
            } else if (isUnknownMethodError(helloRes)) {
              attachGate.supported = false;
            }
          }
        } catch {
          // Leave auto-negotiation to daemon if probe fails during attach.
        } finally {
          if (probeShim) await probeShim.close().catch(() => {});
        }
      }

      const daemon = await startRunnerDaemon({
        browserPipe,
        runnerPipe,
        sdkStateDir: resolveSdkStateDir(resolvedUserDataDir),
        sdkPath: opts.sdkPath || resolveDefaultSdkPath(),
        ...(opts.maxWorkers ? { maxWorkers: opts.maxWorkers } : {}),
        ...(rawHumanToken ? { humanToken: rawHumanToken } : {}),
        initialPaused: attachGate.paused,
        initialPauseReason: attachGate.pauseReason,
        initialPauseGeneration: attachGate.pauseGeneration,
        initialHydrationPending: attachGate.hydrationPending,
        hostPolicySupported: attachGate.supported,
        skipPrewarm: attachGate.paused || attachGate.hydrationPending,
      });
      const cookieBridge = opts.cookieBridge
        ? await startCookieBridgeForPipe(
            browserPipe,
            opts.cookieBridgeOptions,
            rawHumanToken || undefined,
          )
        : null;
      let closing = false;
      async function close() {
        if (closing) return;
        closing = true;
        if (cookieBridge) {
          await cookieBridge.close().catch(() => {});
        }
        await daemon.close().catch(() => {});
        await cleanupLockAndUi();
      }
      return {
        attached: true,
        browserExe: null,
        userDataDir: opts.userDataDir ? resolvedUserDataDir : null,
        browserPipe,
        runnerPipe,
        humanToken: rawHumanToken || null,
        child: null,
        daemon,
        syncReport,
        cookieBridge,
        onboardUi,
        dashboardUi,
        close,
      };
    }

    const browserExe = resolveBrowserExe(opts.browserExe, {
      browserMode: opts.browserMode,
    });
    const userDataDir = resolvedUserDataDir;

    await fsp.mkdir(userDataDir, { recursive: true });

    const startupPolicy = await loadStartupPolicyConfig(userDataDir);
    const requireHydration =
      opts.requireHydration !== false &&
      process.env.MY_EGO_REQUIRE_HYDRATION !== "0";

    const extraArgs = [...(opts.extraBrowserArgs || [])];
    // A task is distinct from a human window. Keep its viewport live while
    // avoiding desktop activation, including when the SDK switches tabs.
    if (!extraArgs.some((arg) =>
      /^--ego-(?:background-tasks|visible-tasks)(?:=|$)/.test(arg))) {
      extraArgs.push("--ego-background-tasks=inactive");
    }
    const hasNoStartupWindow = extraArgs.includes("--no-startup-window");
    const uiUrls = [];
    if (onboardUi?.url) uiUrls.push(onboardUi.url);
    if (dashboardUi?.url) uiUrls.push(dashboardUi.url);
    if (!hasNoStartupWindow && uiUrls.length) extraArgs.push("--no-startup-window");

    const isComponentBuild = fs.existsSync(
      path.join(path.dirname(browserExe), "base.dll"),
    );

    if (!isComponentBuild) {
      prepareWindowsLocalAppData();
      ensureWindowsLpacAcl(path.dirname(browserExe));
    }

    const browserArgs = [
      `--ego-pipe=${browserPipe}`,
      `--ego-human-token=sha256:${crypto.createHash("sha256").update(humanToken).digest("hex")}`,
      ...(requireHydration ? ["--ego-require-hydration"] : []),
      ...(startupPolicy.paused ? ["--ego-start-paused"] : []),
      `--ego-default-policy=${startupPolicy.defaultPolicy}`,
      `--ego-auto-guard=${startupPolicy.autoGuardEnabled ? "1" : "0"}`,
      `--ego-ephemeral-tasks=${startupPolicy.requireEphemeral ? "1" : "0"}`,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      // Non-official component dev builds disable kNetworkServiceSandbox unless
      // fieldtrial_testing_config turns on NetworkServiceSandboxWindows (which crashes
      // component-build NetworkService on ole32.dll delay-load 0xc06d007e).
      // Static non-component Release builds run NetworkService LPAC natively.
      ...(isComponentBuild ? ["--disable-field-trial-config"] : []),
      ...extraArgs,
    ];

    const browserEnv = { ...process.env };
    delete browserEnv.MY_EGO_HUMAN_TOKEN;
    const child = spawn(browserExe, browserArgs, {
      env: browserEnv,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: false,
    });

    let stderrTail = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR_TAIL_CHARS * 2) {
        stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_CHARS);
      }
    });

    const formatStartupFailure = (baseMessage) => {
      const safeBase = redactSensitiveText(baseMessage);
      const tail = redactSensitiveText(
        stderrTail.slice(-MAX_STDERR_TAIL_CHARS).trim(),
      );
      return tail ? `${safeBase}\nBrowser stderr tail:\n${tail}` : safeBase;
    };

    let onEarlyExit = null;
    let onSpawnError = null;
    let browserExitedEarly = false;
    const earlyExitPromise = new Promise((_, reject) => {
      onEarlyExit = (code, signal) => {
        browserExitedEarly = true;
        reject(
          new Error(
            `Browser exited prematurely during startup (${browserExe}, code=${code}, signal=${signal})`,
          ),
        );
      };
      onSpawnError = (err) => {
        browserExitedEarly = true;
        reject(
          new Error(
            `Failed to spawn browser (${browserExe}): ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      };
      child.once("exit", onEarlyExit);
      child.once("error", onSpawnError);
    });

    // Hydrate persisted pause/policy/auto-guard state BEFORE admitting the runner daemon.
    const startupAbort = new AbortController();
    let hydration;
    try {
      hydration = await Promise.race([
        hydrateHostPolicyState({
          browserPipe,
          humanToken,
          policyConfig: startupPolicy,
          startupUiUrls: hasNoStartupWindow ? [] : uiUrls,
          createShimFn: opts.createShimFn || createEgoShim,
          timeoutMs: opts.hydrationTimeoutMs ?? 15000,
          shouldAbort: () => startupAbort.signal.aborted || browserExitedEarly,
          allowLegacyWhenPaused: Boolean(opts.allowLegacyWhenPaused),
        }),
        earlyExitPromise,
      ]);
    } catch (err) {
      startupAbort.abort();
      if (onEarlyExit) child.removeListener("exit", onEarlyExit);
      if (onSpawnError) child.removeListener("error", onSpawnError);
      killProcessTree(child);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(formatStartupFailure(msg));
    }

    const effectivePaused = hydration.supported
      ? Boolean(hydration.hostState?.paused)
      : Boolean(startupPolicy.paused);
    const effectivePauseReason = hydration.supported
      ? String(hydration.hostState?.pauseReason || "")
      : String(startupPolicy.pauseReason || "");
    const effectivePauseGeneration =
      hydration.supported &&
      Number.isInteger(hydration.hostState?.pauseGeneration)
        ? hydration.hostState.pauseGeneration
        : startupPolicy.pauseGeneration;
    const effectiveDefaultPolicy = hydration.supported
      ? hydration.hostState?.defaultPolicy || startupPolicy.defaultPolicy
      : startupPolicy.defaultPolicy;
    const effectiveAutoGuardEnabled = hydration.supported
      ? typeof hydration.hostState?.autoGuardEnabled === "boolean"
        ? hydration.hostState.autoGuardEnabled
        : startupPolicy.autoGuardEnabled
      : startupPolicy.autoGuardEnabled;
    const effectiveRequireEphemeral =
      hydration.supported && hydration.isolationSupported
        ? typeof hydration.hostState?.requireEphemeral === "boolean"
          ? hydration.hostState.requireEphemeral
          : Boolean(startupPolicy.requireEphemeral)
        : Boolean(startupPolicy.requireEphemeral);

    let daemon = null;
    const daemonPromise = startRunnerDaemon({
      browserPipe,
      runnerPipe,
      sdkStateDir: resolveSdkStateDir(resolvedUserDataDir),
      signal: startupAbort.signal,
      sdkPath: opts.sdkPath || resolveDefaultSdkPath(),
      ...(opts.maxWorkers ? { maxWorkers: opts.maxWorkers } : {}),
      humanToken,
      initialPaused: effectivePaused,
      initialPauseReason: effectivePauseReason,
      initialPauseGeneration: effectivePauseGeneration,
      initialHydrationPending: false,
      hostPolicySupported: hydration.supported,
      skipPrewarm: effectivePaused,
    });
    try {
      daemon = await Promise.race([daemonPromise, earlyExitPromise]);
    } catch (err) {
      startupAbort.abort();
      daemonPromise.then((d) => d?.close().catch(() => {})).catch(() => {});
      killProcessTree(child);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(formatStartupFailure(msg));
    } finally {
      if (onEarlyExit) child.removeListener("exit", onEarlyExit);
      if (onSpawnError) child.removeListener("error", onSpawnError);
    }

    const cookieBridge = opts.cookieBridge
      ? await startCookieBridgeForPipe(
          browserPipe,
          opts.cookieBridgeOptions,
          humanToken,
        )
      : null;

    if (statePath) {
      const statePayload = JSON.stringify(
        {
          pid: process.pid,
          browserPid: child.pid ?? null,
          browserExe,
          userDataDir,
          browserPipe,
          runnerPipe,
          humanToken,
          hasHumanToken: true,
          hydrationSupported: hydration.supported,
          isolationSupported: Boolean(hydration.isolationSupported),
          hydrated: hydration.hydrated,
          paused: effectivePaused,
          pauseReason: effectivePauseReason,
          pauseGeneration: effectivePauseGeneration,
          defaultPolicy: effectiveDefaultPolicy,
          autoGuardEnabled: effectiveAutoGuardEnabled,
          requireEphemeral: effectiveRequireEphemeral,
          configStatus: startupPolicy.configStatus,
          onboardUiUrl: onboardUi?.url ? redactUrlTokens(onboardUi.url) : null,
          dashboardUiUrl: dashboardUi?.url
            ? redactUrlTokens(dashboardUi.url)
            : null,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      );
      await fsp.mkdir(path.dirname(statePath), { recursive: true });
      await fsp
        .writeFile(statePath, statePayload, { encoding: "utf8", mode: 0o600 })
        .catch(() => {});
      if (runnerStatePath) {
        let shouldWriteRunnerState = runnerPipe === DEFAULT_RUNNER_PIPE;
        if (!shouldWriteRunnerState) {
          try {
            const existingRaw = await fsp.readFile(runnerStatePath, "utf8");
            const existingInfo = JSON.parse(existingRaw);
            if (!existingInfo?.pid || !isProcessAlive(existingInfo.pid)) {
              shouldWriteRunnerState = true;
            }
          } catch {
            shouldWriteRunnerState = true;
          }
        }
        if (shouldWriteRunnerState) {
          await fsp
            .writeFile(runnerStatePath, statePayload, {
              encoding: "utf8",
              mode: 0o600,
            })
            .catch(() => {});
        }
      }
    }

    let closing = false;
    async function close() {
      if (closing) return;
      closing = true;
      if (cookieBridge) {
        await cookieBridge.close().catch(() => {});
      }
      if (daemon) {
        await daemon.close().catch(() => {});
      }
      const exitedGracefully = await gracefulBrowserClose(
        browserPipe,
        child,
        opts.gracefulCloseTimeoutMs ?? GRACEFUL_CLOSE_TIMEOUT_MS,
        humanToken,
      ).catch(() => false);
      if (!exitedGracefully) {
        const killResult = killProcessTree(child);
        if (killResult && killResult.ok === false) {
          process.stderr.write(
            `[launch-my-ego] Failed to terminate browser PID ${child.pid}: ${killResult.error || `taskkill=${killResult.taskkillStatus}`}\n`,
          );
        } else {
          await waitForChildExit(child, 1000);
        }
      }
      await cleanupLockAndUi();
    }

    return {
      attached: false,
      browserExe,
      userDataDir,
      browserPipe,
      runnerPipe,
      humanToken,
      startupPolicy,
      hydration,
      child,
      daemon,
      syncReport,
      cookieBridge,
      onboardUi,
      dashboardUi,
      close,
    };
  } catch (err) {
    await cleanupLockAndUi();
    throw err;
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  const rawArgv = process.argv.slice(2);
  if (rawArgv.includes("--onboard")) {
    const exitCode = await runOnboardingCli(rawArgv);
    process.exit(exitCode);
  }
  const opts = parseArgs(rawArgv);
  if (opts.listBrowserProfiles) {
    const discovered = await discoverBrowserProfiles();
    process.stdout.write(`${JSON.stringify(discovered, null, 2)}\n`);
    process.exit(0);
  }
  const session = await launchMyEgo(opts);
  if (session.syncReport) {
    process.stdout.write(
      `MY_EGO_PROFILE_SYNCED ${JSON.stringify(session.syncReport)}\n`,
    );
  }
  if (session.cookieBridge) {
    process.stdout.write(
      `MY_EGO_COOKIE_BRIDGE url=${redactUrlTokens(session.cookieBridge.url)} tokenPresent=true\n`,
    );
  }
  if (session.onboardUi) {
    process.stdout.write(
      `MY_EGO_ONBOARD_UI ${redactUrlTokens(session.onboardUi.url)}\n`,
    );
  }
  if (session.dashboardUi) {
    process.stdout.write(
      `MY_EGO_DASHBOARD_UI ${redactUrlTokens(session.dashboardUi.url)}\n`,
    );
  }
  if (session.attached) {
    process.stdout.write(
      `MY_EGO_ATTACHED browserPipe=${session.browserPipe} runnerPipe=${session.runnerPipe}\n`,
    );
  } else {
    process.stdout.write(
      `MY_EGO_LAUNCHED exe=${session.browserExe} profile=${session.userDataDir} browserPipe=${session.browserPipe} runnerPipe=${session.runnerPipe}\n`,
    );
  }

  const shutdown = () => {
    session.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  session.child?.once("exit", () => {
    session.close().finally(() => process.exit(0));
  });
}
