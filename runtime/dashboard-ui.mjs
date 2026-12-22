/**
 * Human-AI Control Panel (`runtime/dashboard-ui.mjs`) for `my-ego`.
 *
 * Security invariants:
 * - Strictly binds to `127.0.0.1` (default port `0`).
 * - Protected by a per-run 256-bit random Bearer/handoff token (`timingSafeEqual`).
 * - Strict `Host`, `Origin`, and `Sec-Fetch-Site` validation.
 * - Persists sensitive-domain auto-guard config strictly under `my-ego`'s
 *   UserData directory (never inside real Chrome/Edge/Brave directories).
 */

import { renderDashboardHtml } from "./control-view.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import process from "node:process";

import { createEgoShim } from "./ego-shim.mjs";
import { resolveBrowserEndpoint } from "./protocol.mjs";
import {
  isProcessAlive,
  readDaemonState,
  resolveRuntimeStateDir,
} from "./launch-my-ego.mjs";
import {
  assertSafeTargetUserDataDir,
  handoffUiUrl,
  readJsonBody,
  sendHtml,
  sendJson,
  validateLocalhostRequest,
} from "./onboard-ui.mjs";
import { resolveDefaultTargetUserDataDir } from "./profile-sync.mjs";

export const DEFAULT_SENSITIVE_DOMAINS = Object.freeze([
  "bank",
  "banking",
  "paypal.com",
  "stripe.com",
  "checkout",
  "payment",
  "password",
  "1password.com",
  "bitwarden.com",
  "accounts.google.com",
  "login.live.com",
  "wallet",
]);

export const IPC_CAPABILITIES = Object.freeze({
  PAUSE_ALL: "pause_all_v1",
  POLICY_HYDRATION: "policy_hydration_v1",
  NATIVE_AUTO_GUARD: "native_auto_guard_v1",
  HOST_POLICY_STATE: "host_policy_state_v1",
  TASK_ISOLATION_V1: "task_isolation_v1",
});

const SENSITIVE_KEY_PATTERN =
  /^(humanToken|token|secret|authToken|cookie|cookies|authorization|password|passwd|apiKey|accessToken|refreshToken)$/i;

/**
 * Strips sensitive query parameters (such as `?token=...`) from URL strings so
 * control credentials never leak into public JSON outputs or logs.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactUrlTokens(value) {
  if (typeof value !== "string" || !value) return value;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || !trimmed.includes("?")) {
    return value;
  }
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        parsed.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? parsed.toString() : value;
  } catch {
    return value.replace(
      /([?&](?:humanToken|token|secret|authToken|accessToken|refreshToken)=)[^&#]*/gi,
      "$1[REDACTED]",
    );
  }
}

/**
 * Recursively clones a JSON-like payload while stripping secret keys
 * (`humanToken`, `token`, `secret`, `authToken`, `cookie`, `cookies`,
 * `authorization`, `password`) and tokenized query parameters.
 * Adds `hasHumanToken: true` when a non-empty `humanToken` was removed.
 * @template T
 * @param {T} input
 * @param {WeakSet<object>} [seen]
 * @returns {T}
 */
export function redactSensitiveData(input, seen = new WeakSet()) {
  if (typeof input === "string") {
    return /** @type {T} */ (redactUrlTokens(input));
  }
  if (input === null || typeof input !== "object") {
    return input;
  }
  if (seen.has(input)) {
    return /** @type {T} */ (null);
  }
  seen.add(input);
  if (Array.isArray(input)) {
    return /** @type {T} */ (
      input.map((item) => redactSensitiveData(item, seen))
    );
  }
  const out = {};
  for (const [key, val] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      if (key === "humanToken" && val !== undefined && val !== null) {
        out.hasHumanToken = Boolean(typeof val === "string" ? val.trim() : val);
      } else if (key === "token" && val !== undefined && val !== null) {
        out.tokenPresent = Boolean(typeof val === "string" ? val.trim() : val);
      }
      continue;
    }
    out[key] = redactSensitiveData(val, seen);
  }
  return /** @type {T} */ (out);
}

function sanitizeErrorText(err) {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  return String(redactUrlTokens(raw)).replace(
    /(Bearer\s+)[A-Za-z0-9._-]+/gi,
    "$1[REDACTED]",
  );
}

export function resolveDashboardConfigPath(
  userDataDir = resolveDefaultTargetUserDataDir(),
  localAppData = undefined,
) {
  const safeDir = assertSafeTargetUserDataDir(userDataDir, localAppData);
  return path.join(safeDir, "my-ego-dashboard-config.json");
}

export function normalizeSensitiveDomains(list) {
  if (!Array.isArray(list)) {
    throw new TypeError("sensitiveDomains must be an array of strings");
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function buildDefaultDashboardConfig(configPath) {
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
    configStatus: "default",
    configError: null,
    configPath,
  };
}

function buildCorruptDashboardConfig(configPath, err) {
  return {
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
    configStatus: "corrupt",
    configError: sanitizeErrorText(err),
    configPath,
  };
}

/**
 * Loads persisted dashboard & startup policy configuration from `userDataDir`.
 * - Missing file (`ENOENT`): returns clean defaults (`paused: false`,
 *   `defaultPolicy: "full"`, `autoGuardEnabled: true`, `configStatus: "default"`).
 * - Corrupt, unreadable, or schema-invalid file: fails closed (`paused: true`,
 *   `pauseReason: "policy_load_failed"`, `defaultPolicy: "guarded"`,
 *   `autoGuardEnabled: true`, `configStatus: "corrupt"`).
 */
export async function loadDashboardConfig(
  userDataDir = resolveDefaultTargetUserDataDir(),
  localAppData = undefined,
) {
  const configPath = resolveDashboardConfigPath(userDataDir, localAppData);
  let raw;
  try {
    raw = await fsp.readFile(configPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return buildDefaultDashboardConfig(configPath);
    }
    return buildCorruptDashboardConfig(configPath, err);
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("Dashboard config must be a JSON object");
    }
    if (
      parsed.defaultPolicy !== undefined &&
      parsed.defaultPolicy !== "full" &&
      parsed.defaultPolicy !== "guarded"
    ) {
      throw new TypeError('Invalid defaultPolicy; expected "full" or "guarded"');
    }
    if (parsed.paused !== undefined && typeof parsed.paused !== "boolean") {
      throw new TypeError("Invalid paused field; expected boolean");
    }
    if (
      parsed.pauseReason !== undefined &&
      parsed.pauseReason !== null &&
      typeof parsed.pauseReason !== "string"
    ) {
      throw new TypeError("Invalid pauseReason field; expected string");
    }
    if (
      parsed.pauseGeneration !== undefined &&
      (!Number.isInteger(parsed.pauseGeneration) || parsed.pauseGeneration < 0)
    ) {
      throw new TypeError(
        "Invalid pauseGeneration field; expected non-negative integer",
      );
    }
    if (
      parsed.autoGuardEnabled !== undefined &&
      typeof parsed.autoGuardEnabled !== "boolean"
    ) {
      throw new TypeError("Invalid autoGuardEnabled field; expected boolean");
    }
    if (
      parsed.requireEphemeral !== undefined &&
      typeof parsed.requireEphemeral !== "boolean"
    ) {
      throw new TypeError("Invalid requireEphemeral field; expected boolean");
    }
    if (
      parsed.sensitiveDomains !== undefined &&
      !Array.isArray(parsed.sensitiveDomains)
    ) {
      throw new TypeError("Invalid sensitiveDomains field; expected array");
    }

    return {
      version: 2,
      paused: typeof parsed.paused === "boolean" ? parsed.paused : false,
      pauseReason:
        typeof parsed.pauseReason === "string" ? parsed.pauseReason : "",
      pauseGeneration:
        typeof parsed.pauseGeneration === "number" ? parsed.pauseGeneration : 0,
      pausedAt: typeof parsed.pausedAt === "string" ? parsed.pausedAt : null,
      resumedAt: typeof parsed.resumedAt === "string" ? parsed.resumedAt : null,
      defaultPolicy: parsed.defaultPolicy === "guarded" ? "guarded" : "full",
      autoGuardEnabled:
        typeof parsed.autoGuardEnabled === "boolean"
          ? parsed.autoGuardEnabled
          : true,
      requireEphemeral:
        typeof parsed.requireEphemeral === "boolean"
          ? parsed.requireEphemeral
          : false,
      sensitiveDomains:
        parsed.sensitiveDomains !== undefined
          ? normalizeSensitiveDomains(parsed.sensitiveDomains)
          : [...DEFAULT_SENSITIVE_DOMAINS],
      updatedAt:
        typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      configStatus: "loaded",
      configError: null,
      configPath,
    };
  } catch (err) {
    return buildCorruptDashboardConfig(configPath, err);
  }
}

async function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${rand}`,
  );
  await fsp.writeFile(tmpPath, data, "utf8");
  try {
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function saveDashboardConfig(
  userDataDir = resolveDefaultTargetUserDataDir(),
  patch = {},
  localAppData = undefined,
) {
  const current = await loadDashboardConfig(userDataDir, localAppData);
  const nextDefaultPolicy =
    patch.defaultPolicy !== undefined
      ? patch.defaultPolicy === "guarded"
        ? "guarded"
        : patch.defaultPolicy === "full"
          ? "full"
          : (() => {
              const err = new Error('defaultPolicy must be "full" or "guarded"');
              err.statusCode = 400;
              throw err;
            })()
      : current.defaultPolicy;

  let nextPaused = current.paused;
  if (patch.paused !== undefined) {
    if (typeof patch.paused !== "boolean") {
      const err = new Error("paused must be a boolean");
      err.statusCode = 400;
      throw err;
    }
    nextPaused = patch.paused;
  }

  let nextPauseReason = current.pauseReason;
  if (patch.pauseReason !== undefined) {
    nextPauseReason =
      patch.pauseReason === null ? "" : String(patch.pauseReason);
  }

  let nextPauseGeneration = current.pauseGeneration;
  if (patch.pauseGeneration !== undefined) {
    if (
      !Number.isInteger(patch.pauseGeneration) ||
      patch.pauseGeneration < 0
    ) {
      const err = new Error("pauseGeneration must be a non-negative integer");
      err.statusCode = 400;
      throw err;
    }
    nextPauseGeneration = patch.pauseGeneration;
  }

  let nextAutoGuard = current.autoGuardEnabled;
  if (patch.autoGuardEnabled !== undefined) {
    if (typeof patch.autoGuardEnabled !== "boolean") {
      const err = new Error("autoGuardEnabled must be a boolean");
      err.statusCode = 400;
      throw err;
    }
    nextAutoGuard = patch.autoGuardEnabled;
  }

  let nextRequireEphemeral = current.requireEphemeral;
  if (patch.requireEphemeral !== undefined) {
    if (typeof patch.requireEphemeral !== "boolean") {
      const err = new Error("requireEphemeral must be a boolean");
      err.statusCode = 400;
      throw err;
    }
    nextRequireEphemeral = patch.requireEphemeral;
  }

  const nextDomains =
    patch.sensitiveDomains !== undefined
      ? normalizeSensitiveDomains(patch.sensitiveDomains)
      : current.sensitiveDomains;

  const nextPausedAt =
    patch.pausedAt !== undefined ? patch.pausedAt : current.pausedAt;
  const nextResumedAt =
    patch.resumedAt !== undefined ? patch.resumedAt : current.resumedAt;

  const nextConfig = {
    version: 2,
    paused: nextPaused,
    pauseReason: nextPauseReason,
    pauseGeneration: nextPauseGeneration,
    pausedAt: nextPausedAt,
    resumedAt: nextResumedAt,
    defaultPolicy: nextDefaultPolicy,
    autoGuardEnabled: nextAutoGuard,
    requireEphemeral: nextRequireEphemeral,
    sensitiveDomains: nextDomains,
    updatedAt: new Date().toISOString(),
  };

  await writeFileAtomic(
    current.configPath,
    `${JSON.stringify(nextConfig, null, 2)}\n`,
  );

  return {
    ...nextConfig,
    configStatus: "loaded",
    configError: null,
    configPath: current.configPath,
  };
}

/**
 * Checks whether a URL or page title matches any configured sensitive-domain
 * keyword/hostname.
 */
export function findSensitiveDomainMatch(textOrUrl, sensitiveDomains) {
  if (typeof textOrUrl !== "string" || !textOrUrl.trim()) return null;
  if (!Array.isArray(sensitiveDomains) || sensitiveDomains.length === 0) {
    return null;
  }
  const lower = textOrUrl.toLowerCase();
  let hostname = "";
  try {
    hostname = new URL(textOrUrl).hostname.toLowerCase();
  } catch {
    hostname = "";
  }

  for (const rawPattern of sensitiveDomains) {
    const pattern = String(rawPattern).trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.includes(".")) {
      if (
        hostname === pattern ||
        hostname.endsWith(`.${pattern}`) ||
        lower.includes(pattern)
      ) {
        return pattern;
      }
    } else if (lower.includes(pattern)) {
      return pattern;
    }
  }
  return null;
}

function normalizeOwnerRole(ownership) {
  return ownership === "agent" ? "agent" : "human";
}

function isBrowserOfflineError(err) {
  if (!err || typeof err !== "object") return false;
  const code = err.errorCode || err.error_code || err.code;
  if (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EGO_BROWSER_UNAVAILABLE"
  ) {
    return true;
  }
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("enoent") ||
    msg.includes("econnrefused") ||
    msg.includes("browser ipc channel is unavailable")
  );
}

async function readJsonFileIfPresent(filePath) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the control-plane `humanToken` from explicit options, environment
 * (`MY_EGO_HUMAN_TOKEN`), `my-ego-runner.state.json`, or `daemon-*.json`.
 */
export async function resolveHumanToken({
  humanToken,
  runnerPipe,
  browserPipe,
  stateDir,
  targetUserDataDir,
} = {}) {
  if (typeof humanToken === "string" && humanToken.trim()) {
    return humanToken.trim();
  }
  if (process.env.MY_EGO_HUMAN_TOKEN?.trim()) {
    return process.env.MY_EGO_HUMAN_TOKEN.trim();
  }

  const effectiveRunnerPipe =
    runnerPipe || process.env.MY_EGO_RUNNER_PIPE || undefined;
  const daemonState = await readDaemonState(effectiveRunnerPipe, stateDir).catch(
    () => null,
  );
  if (
    daemonState?.humanToken &&
    (!browserPipe ||
      !daemonState.browserPipe ||
      daemonState.browserPipe === browserPipe)
  ) {
    return String(daemonState.humanToken);
  }

  const runtimeStateDir = resolveRuntimeStateDir(stateDir);
  const candidateStateFiles = [
    path.join(runtimeStateDir, "my-ego-runner.state.json"),
  ];
  if (targetUserDataDir) {
    const resolvedTarget = path.resolve(targetUserDataDir);
    candidateStateFiles.push(
      path.join(resolvedTarget, "my-ego-runner.state.json"),
      path.join(path.dirname(resolvedTarget), "my-ego-runner.state.json"),
    );
  }
  for (const stateFile of candidateStateFiles) {
    const parsed = await readJsonFileIfPresent(stateFile);
    if (
      parsed?.humanToken &&
      (!browserPipe || !parsed.browserPipe || parsed.browserPipe === browserPipe)
    ) {
      return String(parsed.humanToken);
    }
  }

  try {
    const entries = await fsp.readdir(runtimeStateDir, { withFileTypes: true });
    let fallbackToken = null;
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith("daemon-") ||
        !entry.name.endsWith(".json")
      ) {
        continue;
      }
      const parsed = await readJsonFileIfPresent(
        path.join(runtimeStateDir, entry.name),
      );
      if (!parsed?.humanToken) continue;
      const alive =
        typeof parsed.pid === "number" ? isProcessAlive(parsed.pid) : true;
      if (browserPipe && parsed.browserPipe === browserPipe) {
        if (alive) return String(parsed.humanToken);
        fallbackToken = fallbackToken || String(parsed.humanToken);
      } else if (!browserPipe && alive && !fallbackToken) {
        fallbackToken = String(parsed.humanToken);
      }
    }
    if (fallbackToken) return fallbackToken;
  } catch {
    // State dir may not exist yet.
  }

  return null;
}

function authHasCapability(shim, authInfo, capability) {
  if (Array.isArray(authInfo?.capabilities) && authInfo.capabilities.includes(capability)) {
    return true;
  }
  if (typeof shim?.hasCapability === "function" && shim.hasCapability(capability)) {
    return true;
  }
  return false;
}

function buildSavedPolicySummary(cfg) {
  return {
    configStatus: cfg.configStatus || "loaded",
    configError: cfg.configError || null,
    paused: Boolean(cfg.paused),
    pauseReason: cfg.pauseReason || "",
    pauseGeneration:
      typeof cfg.pauseGeneration === "number" ? cfg.pauseGeneration : 0,
    pausedAt: cfg.pausedAt || null,
    resumedAt: cfg.resumedAt || null,
    defaultPolicy: cfg.defaultPolicy === "guarded" ? "guarded" : "full",
    autoGuardEnabled:
      typeof cfg.autoGuardEnabled === "boolean" ? cfg.autoGuardEnabled : true,
    requireEphemeral:
      typeof cfg.requireEphemeral === "boolean" ? cfg.requireEphemeral : false,
    sensitiveDomains: Array.isArray(cfg.sensitiveDomains)
      ? [...cfg.sensitiveDomains]
      : [...DEFAULT_SENSITIVE_DOMAINS],
    sensitiveDomainsCount: Array.isArray(cfg.sensitiveDomains)
      ? cfg.sensitiveDomains.length
      : DEFAULT_SENSITIVE_DOMAINS.length,
    updatedAt: cfg.updatedAt || null,
    configPath: cfg.configPath || null,
  };
}

function buildPolicyDriftAndHints({
  live,
  saved,
  connectionError = null,
  connectionErrorCode = null,
}) {
  const driftWarnings = [];
  const recoveryHints = [];
  const drift = {
    paused: false,
    defaultPolicy: false,
    autoGuardEnabled: false,
    requireEphemeral: false,
    any: false,
  };

  if (saved.configStatus === "corrupt") {
    driftWarnings.push(
      `Saved policy config is corrupt (${saved.configError || "invalid"}); fell back to fail-closed (paused=true, defaultPolicy=guarded, requireEphemeral=true).`,
    );
    recoveryHints.push(
      "Review and save policy settings (my-ego policy set guarded or Dashboard Save), then explicitly run Resume Agents when ready.",
    );
  }

  if (!live.connected) {
    if (connectionErrorCode === "EGO_POLICY_BLOCKED") {
      recoveryHints.push(
        "Human control-plane token was rejected. Verify MY_EGO_HUMAN_TOKEN or restart my-ego to refresh daemon auth state.",
      );
    } else {
      recoveryHints.push(
        "Start my-ego (`my-ego start`) to inspect live host state and apply changes immediately; saved settings will hydrate on startup.",
      );
    }
    if (connectionError) {
      recoveryHints.push(`Connection detail: ${connectionError}`);
    }
    return { drift, driftWarnings, recoveryHints };
  }

  if (live.hydrationRequired && !live.hydrated) {
    driftWarnings.push(
      "Host policy hydration is pending; agent actions remain blocked (fail-closed).",
    );
    recoveryHints.push(
      "Restart my-ego through the launcher so policy state hydrates before admitting agents.",
    );
  }

  if (live.nativePauseSupported) {
    if (live.paused === true) {
      recoveryHints.push(
        `Agents are paused (${live.pauseReason || "human_paused"}). Previously revoked spaces remain revoked. Run Resume Agents (\`my-ego resume\`) to allow new tasks.`,
      );
    }
    if (typeof live.paused === "boolean" && live.paused !== saved.paused) {
      drift.paused = true;
      driftWarnings.push(
        `Pause state differs: live=${live.paused ? "paused" : "running"} vs saved=${saved.paused ? "paused" : "running"}.`,
      );
    }
  } else {
    recoveryHints.push(
      "Connected host does not advertise pause_all_v1. Pause All only revokes current spaces and sets defaultPolicy=guarded (it cannot block new agent tasks natively).",
    );
  }

  if (
    (live.defaultPolicy === "full" || live.defaultPolicy === "guarded") &&
    live.defaultPolicy !== saved.defaultPolicy
  ) {
    drift.defaultPolicy = true;
    driftWarnings.push(
      `Default policy differs: live=${live.defaultPolicy} vs saved=${saved.defaultPolicy}.`,
    );
    recoveryHints.push(
      "Use `my-ego policy set <full|guarded>` or save in Dashboard to align live and saved default policy.",
    );
  }

  if (live.nativeAutoGuardSupported) {
    if (
      typeof live.autoGuardEnabled === "boolean" &&
      live.autoGuardEnabled !== saved.autoGuardEnabled
    ) {
      drift.autoGuardEnabled = true;
      driftWarnings.push(
        `Auto-guard differs: live=${live.autoGuardEnabled ? "on" : "off"} vs saved=${saved.autoGuardEnabled ? "on" : "off"}.`,
      );
    }
  } else {
    recoveryHints.push(
      "Connected host does not advertise native_auto_guard_v1; sensitive-domain auto-guard runs only while Dashboard polls.",
    );
  }

  if (live.taskIsolationSupported) {
    if (
      typeof live.requireEphemeral === "boolean" &&
      live.requireEphemeral !== saved.requireEphemeral
    ) {
      drift.requireEphemeral = true;
      driftWarnings.push(
        `New-task isolation differs: live=${live.requireEphemeral ? "ephemeral" : "shared"} vs saved=${saved.requireEphemeral ? "ephemeral" : "shared"}.`,
      );
    }
    if (
      live.requireEphemeral === true &&
      typeof live.sharedAgentSpaceCount === "number" &&
      live.sharedAgentSpaceCount > 0
    ) {
      driftWarnings.push(
        `${live.sharedAgentSpaceCount} active shared agent task(s) remain running; requireEphemeral applies only to new tasks.`,
      );
    }
  } else {
    if (saved.requireEphemeral === true) {
      drift.requireEphemeral = true;
      driftWarnings.push(
        "Saved requireEphemeral=true is not active because this host lacks task_isolation_v1.",
      );
    }
    recoveryHints.push(
      "Connected host does not advertise task_isolation_v1; enforced temporary isolation is unavailable.",
    );
  }

  drift.any =
    drift.paused ||
    drift.defaultPolicy ||
    drift.autoGuardEnabled ||
    drift.requireEphemeral;
  return { drift, driftWarnings, recoveryHints };
}

/**
 * Authenticates a connected `ego` shim as `role: "human"` via `hello(...)`.
 */
export async function authenticateHumanShim(
  shim,
  humanToken,
  agentLabel = "my-ego-dashboard",
) {
  if (!shim?.ego || typeof shim.ego.hello !== "function") {
    return {
      supported: false,
      role: null,
      protocolVersion: null,
      capabilities: [],
      paused: null,
      pauseReason: null,
      pauseGeneration: null,
      hydrated: null,
      hydrationRequired: null,
      autoGuardEnabled: null,
      requireEphemeral: null,
      ephemeralSupported: null,
      defaultPolicy: null,
    };
  }
  const params = {
    role: "human",
    agentLabel,
    ...(typeof humanToken === "string" && humanToken.trim()
      ? { humanToken: humanToken.trim() }
      : {}),
  };
  const res = await shim.ego.hello(params);
  if (res && typeof res === "object" && typeof res.error === "string") {
    if (/unknown method/i.test(res.error)) {
      return {
        supported: false,
        role: null,
        protocolVersion: null,
        capabilities: [],
        paused: null,
        pauseReason: null,
        pauseGeneration: null,
        hydrated: null,
        hydrationRequired: null,
        autoGuardEnabled: null,
        requireEphemeral: null,
        ephemeralSupported: null,
        defaultPolicy: null,
      };
    }
    const err = new Error(res.error);
    err.errorCode = res.error_code || "EGO_POLICY_BLOCKED";
    err.statusCode = 403;
    throw err;
  }
  if (res && res.ok === false) {
    const err = new Error(res.error || "Human authentication failed");
    err.errorCode = res.error_code || "EGO_POLICY_BLOCKED";
    err.statusCode = 403;
    throw err;
  }
  if (res && typeof res.role === "string" && res.role !== "human") {
    const err = new Error(
      `Human authentication rejected (assigned role "${res.role}"; check humanToken)`,
    );
    err.errorCode = "EGO_POLICY_BLOCKED";
    err.statusCode = 403;
    throw err;
  }
  const capabilities = Array.isArray(res?.capabilities)
    ? res.capabilities.filter((c) => typeof c === "string")
    : [];
  return {
    supported: true,
    principalId: res?.principalId || null,
    role: res?.role || "human",
    protocolVersion:
      typeof res?.protocolVersion === "number" ? res.protocolVersion : null,
    capabilities,
    paused: typeof res?.paused === "boolean" ? res.paused : null,
    pauseReason: typeof res?.pauseReason === "string" ? res.pauseReason : null,
    pauseGeneration:
      typeof res?.pauseGeneration === "number" ? res.pauseGeneration : null,
    hydrated: typeof res?.hydrated === "boolean" ? res.hydrated : null,
    hydrationRequired:
      typeof res?.hydrationRequired === "boolean"
        ? res.hydrationRequired
        : null,
    autoGuardEnabled:
      typeof res?.autoGuardEnabled === "boolean"
        ? res.autoGuardEnabled
        : null,
    requireEphemeral:
      typeof res?.requireEphemeral === "boolean"
        ? res.requireEphemeral
        : null,
    ephemeralSupported:
      typeof res?.ephemeralSupported === "boolean"
        ? res.ephemeralSupported
        : null,
    defaultPolicy:
      res?.defaultPolicy === "guarded" || res?.defaultPolicy === "full"
        ? res.defaultPolicy
        : null,
  };
}

async function withBrowserShim(createShimFn, fn, authOpts = {}) {
  const shim = await createShimFn();
  try {
    const token =
      authOpts.humanToken !== undefined
        ? authOpts.humanToken
        : await resolveHumanToken(authOpts);
    const authInfo = await authenticateHumanShim(
      shim,
      token,
      authOpts.agentLabel || "my-ego-dashboard",
    );
    return await fn(shim, authInfo);
  } finally {
    await shim.close().catch(() => {});
  }
}

/**
 * Queries live TaskSpaces from the `my-ego` browser pipe, enriching agent
 * spaces with active tab URL/title, captureNetwork status/count, and
 * sensitive-domain auto-guard evaluation.
 */
export async function fetchDashboardTaskSpaces({
  createShimFn,
  config,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  onAuthInfo,
}) {
  return withBrowserShim(
    createShimFn,
    async (shim, authInfo) => {
      if (typeof onAuthInfo === "function") {
        onAuthInfo(authInfo);
      }
      const listRes = await shim.ego.listTaskSpaces();
    if (listRes?.error) {
      throw new Error(listRes.error);
    }
    const rawSpaces = Array.isArray(listRes?.taskSpaces)
      ? listRes.taskSpaces
      : [];

    const enriched = [];
    const nativeAutoGuardSupported = authHasCapability(
      shim,
      authInfo,
      IPC_CAPABILITIES.NATIVE_AUTO_GUARD,
    );
    for (const space of rawSpaces) {
      const ownerRole = normalizeOwnerRole(space.ownership);
      let activeTitle =
        Array.isArray(space.recentTabTitles) && space.recentTabTitles.length > 0
          ? space.recentTabTitles[space.recentTabTitles.length - 1]
          : space.name || `TaskSpace ${space.id}`;
      let activeUrl = "";
      let captureNetwork = { enabled: false, entryCount: 0, totalBytes: 0 };
      let policyMode = space.policyMode === "guarded" ? "guarded" : "full";
      const revoked = Boolean(space.revoked || space.revokedByPause);
      const revokedByPause = Boolean(space.revokedByPause);
      const policyLockedByHuman = Boolean(space.policyLockedByHuman);

      if (space.ownership === "agent") {
        try {
          shim.ego.useTaskSpace(space.id);
          const tabsRes = await shim.ego.listTabs();
          const tabs = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs : [];
          const activeTab = tabs.find((t) => t.active) || tabs[0] || null;
          if (activeTab) {
            if (activeTab.title) activeTitle = activeTab.title;
            if (activeTab.url) activeUrl = activeTab.url;
          }
        } catch {
          // Keep summary metadata if tab inspection fails transiently.
        }

        if (typeof shim.ego.getNetworkCaptures === "function") {
          try {
            const capRes = await shim.ego.getNetworkCaptures({
              taskSpaceId: space.id,
            });
            if (capRes && !capRes.error) {
              captureNetwork = {
                enabled: Boolean(capRes.enabled),
                entryCount:
                  typeof capRes.entryCount === "number" ? capRes.entryCount : 0,
                totalBytes:
                  typeof capRes.totalBytes === "number" ? capRes.totalBytes : 0,
              };
            }
          } catch {
            // Optional on older hosts.
          }
        }
      }

      const nativeSensitiveMatch =
        typeof space.sensitiveMatch === "string" && space.sensitiveMatch.trim()
          ? space.sensitiveMatch.trim()
          : null;
      const matchedRule =
        nativeSensitiveMatch ||
        findSensitiveDomainMatch(activeUrl, config.sensitiveDomains) ||
        findSensitiveDomainMatch(activeTitle, config.sensitiveDomains);

      let autoGuarded = Boolean(space.autoGuarded);
      // Only mutate policy from Dashboard polling on legacy hosts that lack
      // native background sensitive-domain enforcement (`native_auto_guard_v1`).
      if (
        !nativeAutoGuardSupported &&
        matchedRule &&
        config.autoGuardEnabled &&
        space.ownership === "agent" &&
        policyMode !== "guarded" &&
        typeof shim.ego.setSpacePolicy === "function"
      ) {
        try {
          const polRes = await shim.ego.setSpacePolicy({
            taskSpaceId: space.id,
            policyMode: "guarded",
          });
          if (polRes && !polRes.error) {
            policyMode = "guarded";
            autoGuarded = true;
          }
        } catch {
          // Ignore if space transitioned mid-refresh.
        }
      }

      const taskState = revokedByPause
        ? "revoked_by_pause"
        : revoked
          ? "revoked"
          : space.ownership !== "agent"
            ? "human"
            : policyMode === "guarded"
              ? "guarded"
              : "active";

      const isolation =
        space.isolation === "ephemeral" || space.isolation === "shared"
          ? space.isolation
          : typeof space.ephemeral === "boolean"
            ? space.ephemeral
              ? "ephemeral"
              : "shared"
            : null;
      const ephemeral =
        isolation === "ephemeral"
          ? true
          : isolation === "shared"
            ? false
            : null;

      enriched.push({
        id: space.id,
        taskId: space.taskId,
        name: space.name,
        profileId: space.profileId,
        profileName: space.profileName || space.profileId || "Default",
        ownership: space.ownership,
        ownerRole,
        state: space.state,
        taskState,
        isolation,
        ephemeral,
        policyMode,
        policyLockedByHuman,
        revoked,
        revokedByPause,
        title: activeTitle,
        url: redactUrlTokens(activeUrl),
        tabCount: space.tabCount ?? 0,
        captureNetwork,
        sensitiveMatch: matchedRule,
        autoGuarded,
        autoGuardEnforcement: nativeAutoGuardSupported
          ? "native"
          : "dashboard_polling",
        userControlReason: space.userControlReason || null,
      });
    }

    return enriched;
  },
  {
    humanToken,
    browserPipe,
    runnerPipe,
    stateDir,
    targetUserDataDir,
  },
  );
}

/**
 * Executes a single TaskSpace control action (`takeOver`, `handOff`, `close`,
 * `togglePolicy`, `setPolicy`).
 */
export async function performTaskSpaceAction({
  createShimFn,
  taskSpaceId,
  action,
  policyMode = undefined,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
}) {
  const id = Number(taskSpaceId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    const err = new Error("taskSpaceId must be a positive safe integer");
    err.statusCode = 400;
    throw err;
  }

  return withBrowserShim(
    createShimFn,
    async (shim) => {
      const listRes = await shim.ego.listTaskSpaces();
      const spaces = Array.isArray(listRes?.taskSpaces) ? listRes.taskSpaces : [];
      const target = spaces.find((s) => s.id === id);
      if (!target) {
        const err = new Error(`TaskSpace ${id} not found`);
        err.statusCode = 404;
        throw err;
      }

      shim.ego.useTaskSpace(id);

      let result;
      if (action === "takeOver" || action === "take_over") {
        // Human takes over an agent TaskSpace -> handOffTaskSpace in IPC puts user in control.
        result = await shim.ego.handOffTaskSpace("human_dashboard_takeover");
      } else if (action === "handOff" || action === "hand_off") {
        // Human hands TaskSpace back to agent -> takeOverTaskSpace in IPC puts agent in control.
        result = await shim.ego.takeOverTaskSpace();
      } else if (action === "close") {
        result = await shim.ego.closeTaskSpace();
      } else if (action === "togglePolicy" || action === "setPolicy") {
        const nextMode =
          policyMode === "full" || policyMode === "guarded"
            ? policyMode
            : target.policyMode === "guarded"
              ? "full"
              : "guarded";
        result = await shim.ego.setSpacePolicy({
          taskSpaceId: id,
          policyMode: nextMode,
        });
      } else {
        const err = new Error(`Unsupported action: ${action}`);
        err.statusCode = 400;
        throw err;
      }

      if (result && typeof result === "object" && typeof result.error === "string") {
        const err = new Error(result.error);
        err.errorCode = result.error_code;
        err.statusCode = result.error_code === "EGO_POLICY_BLOCKED" ? 403 : 409;
        throw err;
      }

      return { ok: true, taskSpaceId: id, action, result };
    },
    {
      humanToken,
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
    },
  );
}

/**
 * Queries live host policy state via `getHostPolicyState` (or falls back to
 * `hello` + `listTaskSpaces` on older hosts) and pairs it explicitly with
 * saved config state, drift warnings, and recovery hints. Never leaks tokens.
 */
export async function fetchHostPolicyState({
  createShimFn,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
} = {}) {
  const cfg = targetUserDataDir
    ? await loadDashboardConfig(targetUserDataDir, localAppData)
    : buildDefaultDashboardConfig(null);
  const saved = buildSavedPolicySummary(cfg);

  let live = {
    connected: false,
    protocolVersion: null,
    capabilities: [],
    nativePauseSupported: false,
    nativeAutoGuardSupported: false,
    taskIsolationSupported: false,
    policyHydrationSupported: false,
    hostPolicyStateSupported: false,
    paused: null,
    pauseReason: null,
    pauseGeneration: null,
    hydrated: null,
    hydrationRequired: null,
    defaultPolicy: null,
    defaultPolicyLockedByHuman: null,
    autoGuardEnabled: null,
    requireEphemeral: null,
    ephemeralSupported: null,
    sharedAgentSpaceCount: null,
    sensitiveDomains: null,
    sensitiveDomainsCount: null,
    activeAgentSpaceCount: null,
    revokedByPauseCount: null,
  };
  let connectionError = null;
  let connectionErrorCode = null;

  try {
    await withBrowserShim(
      createShimFn,
      async (shim, authInfo) => {
        const capabilities = Array.isArray(authInfo?.capabilities)
          ? [...authInfo.capabilities]
          : [];
        const nativePauseSupported =
          capabilities.includes(IPC_CAPABILITIES.PAUSE_ALL) &&
          typeof shim.ego.setPauseState === "function";
        const nativeAutoGuardSupported =
          capabilities.includes(IPC_CAPABILITIES.NATIVE_AUTO_GUARD) &&
          typeof shim.ego.setAutoGuardPolicy === "function";
        const taskIsolationSupported =
          capabilities.includes(IPC_CAPABILITIES.TASK_ISOLATION_V1) &&
          typeof shim.ego.setAutoGuardPolicy === "function";
        const policyHydrationSupported =
          capabilities.includes(IPC_CAPABILITIES.POLICY_HYDRATION);
        const hostPolicyStateSupported =
          capabilities.includes(IPC_CAPABILITIES.HOST_POLICY_STATE) &&
          typeof shim.ego.getHostPolicyState === "function";

        live = {
          connected: true,
          protocolVersion: authInfo?.protocolVersion ?? null,
          capabilities,
          nativePauseSupported,
          nativeAutoGuardSupported,
          taskIsolationSupported,
          policyHydrationSupported,
          hostPolicyStateSupported,
          paused: authInfo?.paused ?? null,
          pauseReason: authInfo?.pauseReason ?? null,
          pauseGeneration: authInfo?.pauseGeneration ?? null,
          hydrated: authInfo?.hydrated ?? null,
          hydrationRequired: authInfo?.hydrationRequired ?? null,
          defaultPolicy: authInfo?.defaultPolicy ?? null,
          defaultPolicyLockedByHuman: null,
          autoGuardEnabled: authInfo?.autoGuardEnabled ?? null,
          requireEphemeral: authInfo?.requireEphemeral ?? null,
          ephemeralSupported: authInfo?.ephemeralSupported ?? null,
          sharedAgentSpaceCount: null,
          sensitiveDomains: null,
          sensitiveDomainsCount: null,
          activeAgentSpaceCount: null,
          revokedByPauseCount: null,
        };

        if (hostPolicyStateSupported) {
          const stateRes = await shim.ego.getHostPolicyState({});
          if (
            stateRes &&
            typeof stateRes === "object" &&
            typeof stateRes.error !== "string" &&
            stateRes.ok !== false
          ) {
            live.paused =
              typeof stateRes.paused === "boolean"
                ? stateRes.paused
                : live.paused;
            live.pauseReason =
              typeof stateRes.pauseReason === "string"
                ? stateRes.pauseReason
                : live.pauseReason;
            live.pauseGeneration =
              typeof stateRes.pauseGeneration === "number"
                ? stateRes.pauseGeneration
                : live.pauseGeneration;
            live.hydrated =
              typeof stateRes.hydrated === "boolean"
                ? stateRes.hydrated
                : live.hydrated;
            live.hydrationRequired =
              typeof stateRes.hydrationRequired === "boolean"
                ? stateRes.hydrationRequired
                : live.hydrationRequired;
            live.defaultPolicy =
              stateRes.defaultPolicy === "full" ||
              stateRes.defaultPolicy === "guarded"
                ? stateRes.defaultPolicy
                : live.defaultPolicy;
            live.defaultPolicyLockedByHuman =
              typeof stateRes.defaultPolicyLockedByHuman === "boolean"
                ? stateRes.defaultPolicyLockedByHuman
                : null;
            live.autoGuardEnabled =
              typeof stateRes.autoGuardEnabled === "boolean"
                ? stateRes.autoGuardEnabled
                : live.autoGuardEnabled;
            live.requireEphemeral =
              typeof stateRes.requireEphemeral === "boolean"
                ? stateRes.requireEphemeral
                : live.requireEphemeral;
            live.ephemeralSupported =
              typeof stateRes.ephemeralSupported === "boolean"
                ? stateRes.ephemeralSupported
                : live.ephemeralSupported;
            live.sharedAgentSpaceCount =
              typeof stateRes.sharedAgentSpaceCount === "number"
                ? stateRes.sharedAgentSpaceCount
                : null;
            live.sensitiveDomains = Array.isArray(stateRes.sensitiveDomains)
              ? [...stateRes.sensitiveDomains]
              : null;
            live.sensitiveDomainsCount =
              typeof stateRes.sensitiveDomainsCount === "number"
                ? stateRes.sensitiveDomainsCount
                : Array.isArray(stateRes.sensitiveDomains)
                  ? stateRes.sensitiveDomains.length
                  : null;
            live.activeAgentSpaceCount =
              typeof stateRes.activeAgentSpaceCount === "number"
                ? stateRes.activeAgentSpaceCount
                : null;
            live.revokedByPauseCount =
              typeof stateRes.revokedByPauseCount === "number"
                ? stateRes.revokedByPauseCount
                : null;
          }
        } else if (typeof shim.ego.listTaskSpaces === "function") {
          const listRes = await shim.ego.listTaskSpaces().catch(() => null);
          const spaces = Array.isArray(listRes?.taskSpaces)
            ? listRes.taskSpaces
            : null;
          if (spaces) {
            live.activeAgentSpaceCount = spaces.filter(
              (s) => s.ownership === "agent",
            ).length;
            live.sharedAgentSpaceCount = spaces.filter(
              (s) =>
                s.ownership === "agent" &&
                (s.isolation === "shared" ||
                  (s.isolation === undefined && s.ephemeral === false)),
            ).length;
            live.revokedByPauseCount = spaces.filter((s) =>
              Boolean(s.revokedByPause),
            ).length;
          }
        }
      },
      {
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir,
      },
    );
  } catch (err) {
    connectionError = sanitizeErrorText(err);
    connectionErrorCode = err?.errorCode || err?.error_code || err?.code || null;
  }

  const { drift, driftWarnings, recoveryHints } = buildPolicyDriftAndHints({
    live,
    saved,
    connectionError,
    connectionErrorCode,
  });

  return redactSensitiveData({
    ok: true,
    connected: live.connected,
    browserOffline: !live.connected && connectionErrorCode !== "EGO_POLICY_BLOCKED",
    connectionError,
    connectionErrorCode,
    live,
    saved,
    drift,
    driftWarnings,
    recoveryHints,
  });
}

/**
 * Pauses all agents at the native host gate (`setPauseState({ paused: true })`)
 * on hosts advertising `pause_all_v1`, without changing `defaultPolicy`
 * (guarded mode and pause remain distinct).
 *
 * On legacy hosts without `pause_all_v1`, falls back to revoking current agent
 * spaces via `revokeSpace({ all: true, reason: "human_paused" })` and setting
 * `defaultPolicy: "guarded"`, while honestly reporting `nativePauseSupported: false`
 * and `pauseGateActive: false`.
 */
export async function pauseAllAgents({
  createShimFn,
  reason = "human_paused",
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
} = {}) {
  const effectiveReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim()
      : "human_paused";

  return withBrowserShim(
    createShimFn,
    async (shim, authInfo) => {
      const hasNativePause =
        authHasCapability(shim, authInfo, IPC_CAPABILITIES.PAUSE_ALL) &&
        typeof shim.ego.setPauseState === "function";

      if (hasNativePause) {
        const res = await shim.ego.setPauseState({
          paused: true,
          reason: effectiveReason,
        });
        const errors = [];
        if (
          !res ||
          typeof res !== "object" ||
          typeof res.error === "string" ||
          res.ok === false
        ) {
          const errCode = res?.error_code || "EGO_OPERATION_FAILED";
          const errMsg = res?.error || "setPauseState failed";
          errors.push({
            action: "setPauseState",
            error: errMsg,
            errorCode: errCode,
          });
          return redactSensitiveData({
            ok: false,
            paused: false,
            pauseGateActive: false,
            nativePauseSupported: true,
            pauseReason: null,
            pauseGeneration: null,
            hydrated: null,
            hydrationRequired: null,
            revokedIds: [],
            pausedCount: 0,
            failed: [],
            defaultPolicy: null,
            defaultPolicyChanged: false,
            errors,
            error: errMsg,
            errorCode: errCode,
            recoveryHints: [
              errCode === "EGO_POLICY_BLOCKED"
                ? "Human authentication rejected. Check MY_EGO_HUMAN_TOKEN or restart my-ego."
                : "Retry `my-ego pause` after inspecting `my-ego status`.",
            ],
          });
        }

        const revokedIds = Array.isArray(res.revokedIds) ? res.revokedIds : [];
        const failed = Array.isArray(res.failed) ? res.failed : [];
        for (const item of failed) {
          errors.push({
            action: "revokeSpace",
            id: item?.taskSpaceId ?? item?.id ?? null,
            error: item?.error || "Space revocation failed",
            errorCode: item?.error_code || "EGO_OPERATION_FAILED",
          });
        }

        const pauseActive = res.paused === true;
        const pauseReason =
          typeof res.pauseReason === "string" && res.pauseReason
            ? res.pauseReason
            : effectiveReason;
        const pauseGeneration =
          typeof res.pauseGeneration === "number" ? res.pauseGeneration : 0;

        if (pauseActive && targetUserDataDir) {
          await saveDashboardConfig(
            targetUserDataDir,
            {
              paused: true,
              pauseReason,
              pauseGeneration,
              pausedAt: new Date().toISOString(),
            },
            localAppData,
          ).catch(() => {});
        }

        const ok = pauseActive && failed.length === 0 && errors.length === 0;
        const recoveryHints = [];
        if (pauseActive) {
          recoveryHints.push(
            "New agent tasks and actions are blocked natively. Old revoked spaces remain revoked even after you click Resume Agents.",
          );
        }
        if (failed.length > 0) {
          recoveryHints.push(
            "Some agent spaces failed to revoke; inspect `my-ego status` and close remaining spaces manually.",
          );
        }

        return redactSensitiveData({
          ok,
          paused: pauseActive,
          pauseGateActive: pauseActive,
          nativePauseSupported: true,
          pauseReason,
          pauseGeneration,
          hydrated: typeof res.hydrated === "boolean" ? res.hydrated : null,
          hydrationRequired:
            typeof res.hydrationRequired === "boolean"
              ? res.hydrationRequired
              : null,
          revokedIds,
          pausedCount: revokedIds.length,
          failed,
          defaultPolicy:
            res.defaultPolicy === "full" || res.defaultPolicy === "guarded"
              ? res.defaultPolicy
              : null,
          defaultPolicyApplied: false,
          defaultPolicyChanged: false,
          errors,
          recoveryHints,
          ...(ok
            ? {}
            : {
                error:
                  errors.map((e) => e.error).filter(Boolean).join("; ") ||
                  "Pause all agents partially failed",
              }),
        });
      }

      // Legacy fallback for hosts lacking `pause_all_v1`.
      const errors = [];
      let revokedIds = [];
      let failed = [];
      let revokeOk = false;

      if (typeof shim.ego.revokeSpace !== "function") {
        errors.push({
          action: "revokeSpace",
          error: "revokeSpace RPC is unavailable on browser shim",
          errorCode: "EGO_OPERATION_FAILED",
        });
      } else {
        const revokeRes = await shim.ego.revokeSpace({
          all: true,
          reason: effectiveReason,
        });
        if (
          !revokeRes ||
          typeof revokeRes !== "object" ||
          typeof revokeRes.error === "string" ||
          revokeRes.ok === false
        ) {
          errors.push({
            action: "revokeSpace",
            error: revokeRes?.error || "revokeSpace failed",
            errorCode: revokeRes?.error_code || "EGO_OPERATION_FAILED",
          });
        } else {
          revokeOk = true;
          revokedIds = Array.isArray(revokeRes.revokedIds)
            ? revokeRes.revokedIds
            : [];
          failed = Array.isArray(revokeRes.failed) ? revokeRes.failed : [];
          for (const item of failed) {
            errors.push({
              action: "revokeSpace",
              id: item?.taskSpaceId ?? item?.id ?? null,
              error: item?.error || "Space revocation failed",
              errorCode: item?.error_code || "EGO_OPERATION_FAILED",
            });
          }
        }
      }

      let defaultPolicyOk = false;
      if (typeof shim.ego.setDefaultPolicy !== "function") {
        errors.push({
          action: "setDefaultPolicy",
          error: "setDefaultPolicy RPC is unavailable on browser shim",
          errorCode: "EGO_OPERATION_FAILED",
        });
      } else {
        const polRes = await shim.ego.setDefaultPolicy({
          policyMode: "guarded",
        });
        if (
          !polRes ||
          typeof polRes !== "object" ||
          typeof polRes.error === "string" ||
          polRes.ok === false
        ) {
          errors.push({
            action: "setDefaultPolicy",
            error: polRes?.error || "setDefaultPolicy failed",
            errorCode: polRes?.error_code || "EGO_OPERATION_FAILED",
          });
        } else {
          defaultPolicyOk = true;
        }
      }

      if (defaultPolicyOk && targetUserDataDir) {
        await saveDashboardConfig(
          targetUserDataDir,
          { defaultPolicy: "guarded" },
          localAppData,
        ).catch(() => {});
      }

      const ok =
        revokeOk &&
        defaultPolicyOk &&
        failed.length === 0 &&
        errors.length === 0;
      const legacyWarning =
        "Host does not support native pause gate (pause_all_v1); fell back to revoking active spaces and setting defaultPolicy=guarded. New agent tasks are NOT blocked by a native pause gate.";
      return redactSensitiveData({
        ok,
        paused: false,
        pauseGateActive: false,
        nativePauseSupported: false,
        revokedIds,
        pausedCount: revokedIds.length,
        failed,
        defaultPolicy: defaultPolicyOk ? "guarded" : null,
        defaultPolicyApplied: defaultPolicyOk,
        defaultPolicyChanged: defaultPolicyOk,
        errors,
        warning: legacyWarning,
        recoveryHints: [
          "Upgrade or rebuild the native browser host to enable pause_all_v1 native blocking.",
        ],
        ...(ok
          ? {}
          : {
              error:
                errors.map((e) => e.error).filter(Boolean).join("; ") ||
                "Pause all agents failed",
            }),
      });
    },
    {
      humanToken,
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
    },
  );
}

/**
 * Explicitly resumes agents at the native host gate (`setPauseState({ paused: false })`).
 * Does NOT re-grant previously revoked TaskSpaces and does NOT change `defaultPolicy`.
 */
export async function resumeAllAgents({
  createShimFn,
  reason = "human_resumed",
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
} = {}) {
  const effectiveReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim()
      : "human_resumed";

  return withBrowserShim(
    createShimFn,
    async (shim, authInfo) => {
      const hasNativePause =
        authHasCapability(shim, authInfo, IPC_CAPABILITIES.PAUSE_ALL) &&
        typeof shim.ego.setPauseState === "function";

      if (!hasNativePause) {
        return redactSensitiveData({
          ok: false,
          unsupported: true,
          statusCode: 501,
          nativePauseSupported: false,
          errorCode: "EGO_OPERATION_FAILED",
          error: "Connected host does not support native pause/resume (pause_all_v1).",
          recoveryHints: [
            "No native pause gate exists on this host version; use `my-ego policy set <full|guarded>` to adjust defaultPolicy.",
          ],
        });
      }

      const res = await shim.ego.setPauseState({
        paused: false,
        reason: effectiveReason,
      });
      if (
        !res ||
        typeof res !== "object" ||
        typeof res.error === "string" ||
        res.ok === false
      ) {
        const errCode = res?.error_code || "EGO_OPERATION_FAILED";
        const errMsg = res?.error || "setPauseState(paused:false) failed";
        return redactSensitiveData({
          ok: false,
          statusCode: errCode === "EGO_POLICY_BLOCKED" ? 403 : 502,
          nativePauseSupported: true,
          errorCode: errCode,
          error: errMsg,
          recoveryHints: [
            errCode === "EGO_POLICY_BLOCKED"
              ? "Human authentication rejected. Check MY_EGO_HUMAN_TOKEN or restart my-ego."
              : "Inspect `my-ego status` and retry `my-ego resume`.",
          ],
        });
      }

      const stillPaused = res.paused === true;
      const pauseGeneration =
        typeof res.pauseGeneration === "number" ? res.pauseGeneration : 0;

      if (!stillPaused && targetUserDataDir) {
        await saveDashboardConfig(
          targetUserDataDir,
          {
            paused: false,
            pauseReason: "",
            pauseGeneration,
            resumedAt: new Date().toISOString(),
          },
          localAppData,
        ).catch(() => {});
      }

      const hydrationPending =
        res.hydrationRequired === true && res.hydrated === false;
      const note = hydrationPending
        ? "Pause flag cleared, but host policy hydration is still pending so agents remain blocked."
        : "Agents resumed. Previously revoked TaskSpaces remain revoked and cannot be reclaimed by agents.";

      return redactSensitiveData({
        ok: !stillPaused,
        paused: stillPaused,
        pauseGateActive: stillPaused,
        nativePauseSupported: true,
        pauseReason:
          typeof res.pauseReason === "string" ? res.pauseReason : "",
        pauseGeneration,
        hydrated: typeof res.hydrated === "boolean" ? res.hydrated : null,
        hydrationRequired:
          typeof res.hydrationRequired === "boolean"
            ? res.hydrationRequired
            : null,
        defaultPolicy:
          res.defaultPolicy === "full" || res.defaultPolicy === "guarded"
            ? res.defaultPolicy
            : null,
        note,
        recoveryHints: hydrationPending
          ? ["Restart my-ego through the launcher to finish policy hydration."]
          : [],
      });
    },
    {
      humanToken,
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
    },
  );
}

/**
 * Applies auto-guard enablement and sensitive-domain rules to the native host
 * (`setAutoGuardPolicy`) when supported, and persists them to dashboard config.
 * Honestly reports native vs dashboard-polling vs offline-saved enforcement.
 */
export async function setAutoGuardConfig({
  createShimFn,
  autoGuardEnabled,
  sensitiveDomains,
  requireEphemeral,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
  requireBrowser = false,
} = {}) {
  if (autoGuardEnabled !== undefined && typeof autoGuardEnabled !== "boolean") {
    const err = new Error("autoGuardEnabled must be a boolean");
    err.statusCode = 400;
    throw err;
  }
  if (requireEphemeral !== undefined && typeof requireEphemeral !== "boolean") {
    const err = new Error("requireEphemeral must be a boolean");
    err.statusCode = 400;
    throw err;
  }
  const normalizedDomains =
    sensitiveDomains !== undefined
      ? normalizeSensitiveDomains(sensitiveDomains)
      : undefined;

  let browserApplied = false;
  let browserOffline = false;
  let nativeAutoGuardSupported = null;
  let taskIsolationSupported = null;
  let requireEphemeralApplied = false;
  let autoGuardedIds = [];
  let effectiveAutoGuard = autoGuardEnabled;
  let effectiveDomains = normalizedDomains;
  let effectiveRequireEphemeral = requireEphemeral;

  try {
    await withBrowserShim(
      createShimFn,
      async (shim, authInfo) => {
        const supported =
          authHasCapability(shim, authInfo, IPC_CAPABILITIES.NATIVE_AUTO_GUARD) &&
          typeof shim.ego.setAutoGuardPolicy === "function";
        const isoSupported =
          authHasCapability(shim, authInfo, IPC_CAPABILITIES.TASK_ISOLATION_V1) &&
          typeof shim.ego.setAutoGuardPolicy === "function";
        nativeAutoGuardSupported = supported;
        taskIsolationSupported = isoSupported;
        if (requireEphemeral === true && !isoSupported) {
          const err = new Error(
            "Connected host does not support task_isolation_v1; cannot enable requireEphemeral.",
          );
          err.errorCode = "EGO_OPERATION_FAILED";
          err.statusCode = 501;
          throw err;
        }
        const sendAutoGuard =
          supported &&
          (autoGuardEnabled !== undefined || normalizedDomains !== undefined);
        const sendRequireEphemeral =
          isoSupported && requireEphemeral !== undefined;
        if (!sendAutoGuard && !sendRequireEphemeral) {
          return;
        }
        const params = {
          ...(sendAutoGuard && autoGuardEnabled !== undefined
            ? { autoGuardEnabled }
            : {}),
          ...(sendAutoGuard && normalizedDomains !== undefined
            ? { sensitiveDomains: normalizedDomains }
            : {}),
          ...(sendRequireEphemeral ? { requireEphemeral } : {}),
        };
        const res = await shim.ego.setAutoGuardPolicy(params);
        if (
          !res ||
          typeof res !== "object" ||
          typeof res.error === "string" ||
          res.ok === false
        ) {
          const err = new Error(res?.error || "setAutoGuardPolicy failed");
          err.errorCode = res?.error_code || "EGO_OPERATION_FAILED";
          err.statusCode =
            res?.error_code === "EGO_POLICY_BLOCKED"
              ? 403
              : res?.error_code === "EGO_INVALID_ARGUMENT"
                ? 400
                : 502;
          throw err;
        }
        if (requireEphemeral === true && res.requireEphemeral !== true) {
          const err = new Error(
            "Host did not confirm requireEphemeral=true; refusing to report active.",
          );
          err.errorCode = "EGO_OPERATION_FAILED";
          err.statusCode = 502;
          throw err;
        }
        if (sendAutoGuard && typeof res.autoGuardEnabled === "boolean") {
          effectiveAutoGuard = res.autoGuardEnabled;
        }
        if (sendAutoGuard && Array.isArray(res.sensitiveDomains)) {
          effectiveDomains = normalizeSensitiveDomains(res.sensitiveDomains);
        }
        if (sendRequireEphemeral && typeof res.requireEphemeral === "boolean") {
          effectiveRequireEphemeral = res.requireEphemeral;
          requireEphemeralApplied = true;
        }
        if (Array.isArray(res.autoGuardedIds)) {
          autoGuardedIds = res.autoGuardedIds;
        }
        browserApplied = sendAutoGuard || requireEphemeralApplied;
      },
      {
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir,
      },
    );
  } catch (err) {
    if (!requireBrowser && isBrowserOfflineError(err)) {
      browserOffline = true;
    } else {
      throw err;
    }
  }

  let saved = {};
  if (targetUserDataDir) {
    saved = await saveDashboardConfig(
      targetUserDataDir,
      {
        ...(effectiveAutoGuard !== undefined
          ? { autoGuardEnabled: effectiveAutoGuard }
          : {}),
        ...(effectiveDomains !== undefined
          ? { sensitiveDomains: effectiveDomains }
          : {}),
        ...(requireEphemeral !== undefined
          ? { requireEphemeral: effectiveRequireEphemeral }
          : {}),
      },
      localAppData,
    );
  }

  const enforcementMode = browserApplied
    ? "native"
    : browserOffline
      ? "offline_saved"
      : "dashboard_polling";

  return redactSensitiveData({
    ok: true,
    ...saved,
    browserApplied,
    browserOffline,
    nativeAutoGuardSupported,
    taskIsolationSupported,
    requireEphemeralApplied,
    autoGuardedIds,
    enforcementMode,
    recoveryHints:
      enforcementMode === "offline_saved"
        ? ["Saved locally; will hydrate natively on next browser start."]
        : enforcementMode === "dashboard_polling"
          ? [
              "Connected host lacks native_auto_guard_v1; auto-guard only runs while Dashboard polls.",
            ]
          : [],
  });
}

/**
 * Sets the default policy for newly created agent TaskSpaces via real
 * `setDefaultPolicy({ policyMode })` RPC and persists it to dashboard config.
 */
export async function setDefaultSpacePolicy({
  createShimFn,
  policyMode,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
  requireBrowser = false,
} = {}) {
  if (policyMode !== "full" && policyMode !== "guarded") {
    const err = new Error('policyMode must be "full" or "guarded"');
    err.statusCode = 400;
    throw err;
  }

  let browserApplied = false;
  let browserOffline = false;
  let effectiveMode = policyMode;

  try {
    await withBrowserShim(
      createShimFn,
      async (shim) => {
        if (typeof shim.ego.setDefaultPolicy !== "function") {
          const err = new Error(
            "setDefaultPolicy RPC is unavailable on browser shim",
          );
          err.errorCode = "EGO_OPERATION_FAILED";
          err.statusCode = 501;
          throw err;
        }
        const res = await shim.ego.setDefaultPolicy({ policyMode });
        if (
          !res ||
          typeof res !== "object" ||
          typeof res.error === "string" ||
          res.ok === false
        ) {
          const err = new Error(res?.error || "setDefaultPolicy failed");
          err.errorCode = res?.error_code || "EGO_OPERATION_FAILED";
          err.statusCode =
            res?.error_code === "EGO_POLICY_BLOCKED" ? 403 : 502;
          throw err;
        }
        if (res.defaultPolicy === "full" || res.defaultPolicy === "guarded") {
          effectiveMode = res.defaultPolicy;
        }
        browserApplied = true;
      },
      {
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir,
      },
    );
  } catch (err) {
    if (!requireBrowser && isBrowserOfflineError(err)) {
      browserOffline = true;
    } else {
      throw err;
    }
  }

  let saved = {
    defaultPolicy: effectiveMode,
  };
  if (targetUserDataDir) {
    saved = await saveDashboardConfig(
      targetUserDataDir,
      { defaultPolicy: effectiveMode },
      localAppData,
    );
  }

  return {
    ok: true,
    ...saved,
    defaultPolicy: effectiveMode,
    browserApplied,
    browserOffline,
  };
}

/**
 * Toggles default policy (`full` <-> `guarded`) via real `setDefaultPolicy`
 * RPC (reading live browser policy when connected).
 */
export async function toggleDefaultSpacePolicy({
  createShimFn,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  localAppData,
  requireBrowser = false,
} = {}) {
  let currentMode = null;
  try {
    await withBrowserShim(
      createShimFn,
      async (_shim, authInfo) => {
        if (authInfo?.defaultPolicy) {
          currentMode = authInfo.defaultPolicy;
        }
      },
      {
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir,
      },
    );
  } catch (err) {
    if (requireBrowser || !isBrowserOfflineError(err)) {
      throw err;
    }
  }

  if (!currentMode && targetUserDataDir) {
    const cfg = await loadDashboardConfig(targetUserDataDir, localAppData);
    currentMode = cfg.defaultPolicy;
  }
  const nextMode = currentMode === "guarded" ? "full" : "guarded";

  return setDefaultSpacePolicy({
    createShimFn,
    policyMode: nextMode,
    humanToken,
    browserPipe,
    runnerPipe,
    stateDir,
    targetUserDataDir,
    localAppData,
    requireBrowser,
  });
}

/**
 * Opens a fresh visible human browser window via `openUserWindow` IPC RPC
 * even when the browser is already running.
 */
export async function openNewUserWindow({
  createShimFn,
  humanToken,
  browserPipe,
  runnerPipe,
  stateDir,
  targetUserDataDir,
  url,
  profileId,
} = {}) {
  return withBrowserShim(
    createShimFn,
    async (shim) => {
      if (typeof shim.ego.openUserWindow !== "function") {
        const err = new Error(
          "openUserWindow RPC is unavailable on browser shim",
        );
        err.errorCode = "EGO_OPERATION_FAILED";
        err.statusCode = 501;
        throw err;
      }
      const params = {
        ...(typeof url === "string" && url.trim() ? { url: url.trim() } : {}),
        ...(typeof profileId === "string" && profileId.trim()
          ? { profileId: profileId.trim() }
          : {}),
      };
      const res = await shim.ego.openUserWindow(params);
      if (
        !res ||
        typeof res !== "object" ||
        typeof res.error === "string" ||
        res.ok === false
      ) {
        const err = new Error(res?.error || "openUserWindow failed");
        err.errorCode = res?.error_code || "EGO_OPERATION_FAILED";
        err.statusCode =
          res?.error_code === "EGO_POLICY_BLOCKED" ? 403 : 502;
        throw err;
      }
      return { ok: true, ...res };
    },
    {
      humanToken,
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
      agentLabel: "my-ego-tray",
    },
  );
}

/**
 * Starts the localhost Human-AI Control Panel HTTP server bound strictly to `127.0.0.1`.
 */
export async function startDashboardUiServer(options = {}) {
  const requestedPort =
    typeof options.port === "number" && options.port >= 0 ? options.port : 0;
  const targetUserDataDir = assertSafeTargetUserDataDir(
    options.targetUserDataDir || resolveDefaultTargetUserDataDir(),
    options.localAppData,
  );
  const browserPipe = options.browserPipe || resolveBrowserEndpoint();
  const createShimFn =
    options.createShimFn || (() => createEgoShim(browserPipe));
  const token = crypto.randomBytes(32).toString("hex");

  let boundPort = 0;
  let closed = false;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    if (closed) {
      sendJson(res, 410, { ok: false, error: "Server closed" });
      return;
    }

    const reqPath = (req.url || "/").split("?")[0];
    const isRootHtml =
      req.method === "GET" && (reqPath === "/" || reqPath === "/index.html");

    const urlObj = validateLocalhostRequest(req, res, {
      token,
      boundPort,
      allowQueryToken: isRootHtml,
    });
    if (!urlObj) return;

    try {
      if (isRootHtml) {
        const configPath = resolveDashboardConfigPath(
          targetUserDataDir,
          options.localAppData,
        );
        sendHtml(
          res,
          200,
          renderDashboardHtml({ token, browserPipe, configPath }),
        );
        return;
      }

      if (req.method === "GET" && urlObj.pathname === "/api/config") {
        const cfg = await loadDashboardConfig(
          targetUserDataDir,
          options.localAppData,
        );
        sendJson(res, 200, { ok: true, ...cfg });
        return;
      }

      if (
        req.method === "POST" &&
        (urlObj.pathname === "/api/config" ||
          urlObj.pathname === "/api/sensitive-domains")
      ) {
        const body = await readJsonBody(req);
        let autoGuardSync = null;
        if (
          body.autoGuardEnabled !== undefined ||
          body.sensitiveDomains !== undefined ||
          body.requireEphemeral !== undefined
        ) {
          autoGuardSync = await setAutoGuardConfig({
            createShimFn,
            autoGuardEnabled: body.autoGuardEnabled,
            sensitiveDomains: body.sensitiveDomains,
            requireEphemeral: body.requireEphemeral,
            humanToken: options.humanToken,
            browserPipe,
            runnerPipe: options.runnerPipe,
            stateDir: options.stateDir,
            targetUserDataDir,
            localAppData: options.localAppData,
          });
        }
        let policySync = null;
        if (body.defaultPolicy !== undefined) {
          policySync = await setDefaultSpacePolicy({
            createShimFn,
            policyMode: body.defaultPolicy,
            humanToken: options.humanToken,
            browserPipe,
            runnerPipe: options.runnerPipe,
            stateDir: options.stateDir,
            targetUserDataDir,
            localAppData: options.localAppData,
          });
        }
        const saved = await saveDashboardConfig(
          targetUserDataDir,
          {
            defaultPolicy: policySync?.defaultPolicy ?? body.defaultPolicy,
            autoGuardEnabled:
              autoGuardSync?.autoGuardEnabled ?? body.autoGuardEnabled,
            sensitiveDomains:
              autoGuardSync?.sensitiveDomains ?? body.sensitiveDomains,
            ...(body.requireEphemeral !== undefined
              ? {
                  requireEphemeral:
                    autoGuardSync?.requireEphemeral ?? body.requireEphemeral,
                }
              : {}),
          },
          options.localAppData,
        );
        sendJson(
          res,
          200,
          redactSensitiveData({
            ok: true,
            ...saved,
            ...(policySync
              ? {
                  browserApplied: policySync.browserApplied,
                  browserOffline: policySync.browserOffline,
                }
              : {}),
            ...(autoGuardSync
              ? {
                  autoGuardApplied: autoGuardSync.browserApplied,
                  nativeAutoGuardSupported:
                    autoGuardSync.nativeAutoGuardSupported,
                  taskIsolationSupported: autoGuardSync.taskIsolationSupported,
                  requireEphemeralApplied:
                    autoGuardSync.requireEphemeralApplied,
                  enforcementMode: autoGuardSync.enforcementMode,
                  autoGuardedIds: autoGuardSync.autoGuardedIds,
                  browserOffline: Boolean(
                    policySync?.browserOffline || autoGuardSync.browserOffline,
                  ),
                }
              : {}),
          }),
        );
        return;
      }

      if (req.method === "GET" && urlObj.pathname === "/api/status") {
        const status = await fetchHostPolicyState({
          createShimFn,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
          localAppData: options.localAppData,
        });
        sendJson(res, 200, status);
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/default-policy") {
        const body = await readJsonBody(req);
        const out = body.toggle
          ? await toggleDefaultSpacePolicy({
              createShimFn,
              humanToken: options.humanToken,
              browserPipe,
              runnerPipe: options.runnerPipe,
              stateDir: options.stateDir,
              targetUserDataDir,
              localAppData: options.localAppData,
            })
          : await setDefaultSpacePolicy({
              createShimFn,
              policyMode: body.policyMode,
              humanToken: options.humanToken,
              browserPipe,
              runnerPipe: options.runnerPipe,
              stateDir: options.stateDir,
              targetUserDataDir,
              localAppData: options.localAppData,
            });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/open-window") {
        const body = await readJsonBody(req);
        const out = await openNewUserWindow({
          createShimFn,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
          url: body.url,
          profileId: body.profileId,
        });
        sendJson(res, 200, out);
        return;
      }

      if (
        req.method === "GET" &&
        (urlObj.pathname === "/api/state" ||
          urlObj.pathname === "/api/task-spaces")
      ) {
        const cfg = await loadDashboardConfig(
          targetUserDataDir,
          options.localAppData,
        );
        const policyStatus = await fetchHostPolicyState({
          createShimFn,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
          localAppData: options.localAppData,
        });
        if (!policyStatus.connected) {
          sendJson(
            res,
            200,
            redactSensitiveData({
              ok: true,
              connected: false,
              connectionError: policyStatus.connectionError,
              connectionErrorCode: policyStatus.connectionErrorCode,
              liveDefaultPolicy: null,
              liveHostState: policyStatus.live,
              savedPolicyState: policyStatus.saved,
              drift: policyStatus.drift,
              driftWarnings: policyStatus.driftWarnings,
              recoveryHints: policyStatus.recoveryHints,
              taskSpaces: [],
              config: cfg,
            }),
          );
          return;
        }
        try {
          let liveDefaultPolicy = policyStatus.live?.defaultPolicy ?? null;
          const taskSpaces = await fetchDashboardTaskSpaces({
            createShimFn,
            config: cfg,
            humanToken: options.humanToken,
            browserPipe,
            runnerPipe: options.runnerPipe,
            stateDir: options.stateDir,
            targetUserDataDir,
            onAuthInfo: (authInfo) => {
              if (authInfo?.defaultPolicy) {
                liveDefaultPolicy = authInfo.defaultPolicy;
              }
            },
          });
          if (policyStatus.live?.sharedAgentSpaceCount === null) {
            policyStatus.live.sharedAgentSpaceCount = taskSpaces.filter(
              (s) => s.ownership === "agent" && s.isolation === "shared",
            ).length;
          }
          sendJson(
            res,
            200,
            redactSensitiveData({
              ok: true,
              connected: true,
              liveDefaultPolicy,
              liveHostState: policyStatus.live,
              savedPolicyState: policyStatus.saved,
              drift: policyStatus.drift,
              driftWarnings: policyStatus.driftWarnings,
              recoveryHints: policyStatus.recoveryHints,
              taskSpaces,
              config: cfg,
            }),
          );
        } catch (err) {
          sendJson(
            res,
            200,
            redactSensitiveData({
              ok: true,
              connected: false,
              connectionError: sanitizeErrorText(err),
              connectionErrorCode:
                err?.errorCode || err?.error_code || err?.code || null,
              liveHostState: policyStatus.live,
              savedPolicyState: policyStatus.saved,
              drift: policyStatus.drift,
              driftWarnings: policyStatus.driftWarnings,
              recoveryHints: policyStatus.recoveryHints,
              taskSpaces: [],
              config: cfg,
            }),
          );
        }
        return;
      }

      if (
        req.method === "POST" &&
        (urlObj.pathname === "/api/task-spaces/action" ||
          urlObj.pathname === "/api/action")
      ) {
        const body = await readJsonBody(req);
        const out = await performTaskSpaceAction({
          createShimFn,
          taskSpaceId: body.taskSpaceId,
          action: body.action,
          policyMode: body.policyMode,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/pause-all") {
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await pauseAllAgents({
          createShimFn,
          reason: body?.reason,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
          localAppData: options.localAppData,
        });
        const status = out.ok
          ? 200
          : out.errors?.some((e) => e.errorCode === "EGO_POLICY_BLOCKED")
            ? 403
            : 502;
        sendJson(res, status, redactSensitiveData(out));
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/resume-all") {
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await resumeAllAgents({
          createShimFn,
          reason: body?.reason,
          humanToken: options.humanToken,
          browserPipe,
          runnerPipe: options.runnerPipe,
          stateDir: options.stateDir,
          targetUserDataDir,
          localAppData: options.localAppData,
        });
        const status = out.ok
          ? 200
          : typeof out.statusCode === "number"
            ? out.statusCode
            : out.errorCode === "EGO_POLICY_BLOCKED"
              ? 403
              : 502;
        sendJson(res, status, redactSensitiveData(out));
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      const code =
        err && typeof err === "object" && typeof err.statusCode === "number"
          ? err.statusCode
          : 500;
      sendJson(res, code, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, "127.0.0.1");
  });

  async function close() {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    host: "127.0.0.1",
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/?token=${token}`,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    token,
    targetUserDataDir,
    browserPipe,
    close,
  };
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  const argv = process.argv.slice(2);
  let port = 0;
  let openBrowser = false;
  let noOpen = false;
  let json = false;
  let dryRun = false;
  let pauseAll = false;
  let resumeAll = false;
  let showStatus = false;
  let toggleDefaultPolicy = false;
  let setDefaultPolicyArg;
  let openNewWindow = false;
  let reasonArg;
  let targetUserDataDir;
  let browserPipe = resolveBrowserEndpoint();
  let runnerPipe = process.env.MY_EGO_RUNNER_PIPE || undefined;
  let stateDir = process.env.MY_EGO_STATE_DIR || undefined;
  let humanToken = process.env.MY_EGO_HUMAN_TOKEN || undefined;
  let windowUrl;
  let windowProfileId;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      port = Number(argv[++i]) || 0;
    } else if (arg === "--open") {
      openBrowser = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--status") {
      showStatus = true;
    } else if (arg === "--pause-all") {
      pauseAll = true;
    } else if (arg === "--resume-all") {
      resumeAll = true;
    } else if (arg === "--reason" && i + 1 < argv.length) {
      reasonArg = argv[++i];
    } else if (arg === "--toggle-default-policy") {
      toggleDefaultPolicy = true;
    } else if (arg === "--set-default-policy" && i + 1 < argv.length) {
      setDefaultPolicyArg = argv[++i];
    } else if (arg === "--open-new-window") {
      openNewWindow = true;
    } else if (arg === "--url" && i + 1 < argv.length) {
      windowUrl = argv[++i];
    } else if (arg === "--profile-id" && i + 1 < argv.length) {
      windowProfileId = argv[++i];
    } else if (arg === "--user-data-dir" && i + 1 < argv.length) {
      targetUserDataDir = argv[++i];
    } else if ((arg === "--browser-pipe" || arg === "-b") && i + 1 < argv.length) {
      browserPipe = argv[++i];
    } else if ((arg === "--runner-pipe" || arg === "-r") && i + 1 < argv.length) {
      runnerPipe = argv[++i];
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      stateDir = argv[++i];
    } else if (arg === "--human-token" && i + 1 < argv.length) {
      humanToken = argv[++i];
    }
  }

  const resolvedDir = targetUserDataDir || resolveDefaultTargetUserDataDir();

  if (showStatus) {
    try {
      const status = await fetchHostPolicyState({
        createShimFn: () => createEgoShim(browserPipe),
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(status))}\n`);
      process.exit(0);
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(1);
    }
  }

  if (openNewWindow) {
    try {
      const out = await openNewUserWindow({
        createShimFn: () => createEgoShim(browserPipe),
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
        url: windowUrl,
        profileId: windowProfileId,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(out))}\n`);
      process.exit(0);
    } catch (err) {
      const offline = isBrowserOfflineError(err);
      process.stdout.write(
        `${JSON.stringify({ ok: false, browserOffline: offline, error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(offline ? 2 : 1);
    }
  }

  if (setDefaultPolicyArg !== undefined) {
    try {
      const saved = await setDefaultSpacePolicy({
        createShimFn: () => createEgoShim(browserPipe),
        policyMode: setDefaultPolicyArg,
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(saved))}\n`);
      process.exit(0);
    } catch (err) {
      const offline = isBrowserOfflineError(err);
      process.stdout.write(
        `${JSON.stringify({ ok: false, browserOffline: offline, error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(offline ? 2 : 1);
    }
  }

  if (toggleDefaultPolicy) {
    try {
      const saved = await toggleDefaultSpacePolicy({
        createShimFn: () => createEgoShim(browserPipe),
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(saved))}\n`);
      process.exit(0);
    } catch (err) {
      const offline = isBrowserOfflineError(err);
      process.stdout.write(
        `${JSON.stringify({ ok: false, browserOffline: offline, error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(offline ? 2 : 1);
    }
  }

  if (pauseAll) {
    try {
      const out = await pauseAllAgents({
        createShimFn: () => createEgoShim(browserPipe),
        reason: reasonArg,
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(out))}\n`);
      process.exit(out.ok ? 0 : 1);
    } catch (err) {
      const offline = isBrowserOfflineError(err);
      process.stdout.write(
        `${JSON.stringify({ ok: false, browserOffline: offline, paused: false, pauseGateActive: false, pausedCount: 0, revokedIds: [], error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(offline ? 2 : 1);
    }
  }

  if (resumeAll) {
    try {
      const out = await resumeAllAgents({
        createShimFn: () => createEgoShim(browserPipe),
        reason: reasonArg,
        humanToken,
        browserPipe,
        runnerPipe,
        stateDir,
        targetUserDataDir: resolvedDir,
      });
      process.stdout.write(`${JSON.stringify(redactSensitiveData(out))}\n`);
      process.exit(out.ok ? 0 : 1);
    } catch (err) {
      const offline = isBrowserOfflineError(err);
      process.stdout.write(
        `${JSON.stringify({ ok: false, browserOffline: offline, error: sanitizeErrorText(err), errorCode: err?.errorCode || err?.code || null })}\n`,
      );
      process.exit(offline ? 2 : 1);
    }
  }

  const ui = await startDashboardUiServer({
    port,
    targetUserDataDir: resolvedDir,
    browserPipe,
    runnerPipe,
    stateDir,
    humanToken,
  });

  await handoffUiUrl({
    label: "MY_EGO_DASHBOARD_UI",
    ui,
    open: openBrowser,
    noOpen,
    json,
    dryRun,
    jsonPayload: {
      ok: true,
      authRequired: true,
      targetUserDataDir: ui.targetUserDataDir,
      browserPipe: ui.browserPipe,
    },
  });

  if (dryRun) {
    await ui.close();
    process.exit(0);
  }

  const shutdown = () => {
    ui.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
