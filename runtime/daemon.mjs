/**
 * Warm persistent Node Runner Supervisor (`runtime/daemon.mjs`) for `my-ego`.
 *
 * Maintains a pre-warmed child worker (`runtime/daemon-worker.mjs`) connected
 * to Chromium's `--ego-pipe` with the unmodified `ego-browser` SDK already
 * imported, while listening on a Win32 Named Pipe (`--runner-pipe=...`)
 * speaking Wire Protocol v1 for `out/my-ego.exe`.
 *
 * Isolating execution inside a standby child worker ensures that even an
 * intentional hard-stop (`process.kill(process.pid, "SIGKILL")`) returns a
 * non-zero exit status to the CLI caller without taking down either this
 * Named Pipe supervisor or the Chromium browser process.
 */

import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { createEgoShim, resolveDefaultEndpoint } from "./ego-shim.mjs";
import { resolveSdkStateDir } from "./local-paths.mjs";
import {
  encodeFrame,
  FrameDecoder,
  IPC_CAPABILITIES,
  isUnknownMethodError,
  MAX_FRAME_BYTES,
  redactSensitiveText,
} from "./protocol.mjs";

const MY_EGO_ROOT = path.resolve(import.meta.dirname, "..");
const VENDOR_SDK_PATH = path.join(
  MY_EGO_ROOT,
  "vendor",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);
const DEV_SDK_PATH = path.resolve(
  import.meta.dirname,
  "../../ego-lite/package/ego-browser/dist/out/index.js",
);
const WORKER_PATH = path.resolve(import.meta.dirname, "daemon-worker.mjs");
const WORKSPACE_ROOT = path.resolve(import.meta.dirname, "../..");
const ALLOWED_SDK_ROOTS = [
  MY_EGO_ROOT,
  path.join(WORKSPACE_ROOT, "ego-lite"),
  path.join(WORKSPACE_ROOT, "my-ego"),
];

/**
 * Resolves the default `ego-browser` SDK entrypoint independent of CWD.
 * Priority: `MY_EGO_SDK_PATH` -> `<my-ego>/vendor/ego-browser/dist/out/index.js`
 * -> `<workspace>/ego-lite/package/ego-browser/dist/out/index.js`.
 * @returns {string}
 */
export function resolveDefaultSdkPath() {
  if (process.env.MY_EGO_SDK_PATH?.trim()) {
    return path.resolve(process.env.MY_EGO_SDK_PATH.trim());
  }
  if (fs.existsSync(VENDOR_SDK_PATH)) {
    return VENDOR_SDK_PATH;
  }
  if (fs.existsSync(DEV_SDK_PATH)) {
    return DEV_SDK_PATH;
  }
  return VENDOR_SDK_PATH;
}
const MAX_QUEUE_DEPTH = 32;
const MAX_ROUND_OUTPUT_BYTES = 4 * 1024 * 1024;
const STREAM_TRUNCATION_MARKER = "\n[truncated >4 MiB]\n";
const STREAM_TRUNCATION_MARKER_BYTES = Buffer.byteLength(
  STREAM_TRUNCATION_MARKER,
  "utf8",
);
const DEFAULT_ROUND_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_WORKERS = 4;

function sliceUtf8ToBytes(str, maxBytes) {
  if (maxBytes <= 0 || !str) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.byteLength <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function createUtf8Accumulator(maxBytes = MAX_ROUND_OUTPUT_BYTES) {
  const chunks = [];
  const budget = Math.max(0, maxBytes - STREAM_TRUNCATION_MARKER_BYTES);
  let bytes = 0;
  let truncated = false;

  return {
    append(chunk) {
      if (truncated || chunk === undefined || chunk === null) return;
      const str = String(chunk);
      if (!str) return;
      const chunkBytes = Buffer.byteLength(str, "utf8");
      if (bytes + chunkBytes <= budget) {
        chunks.push(str);
        bytes += chunkBytes;
        return;
      }
      const remaining = budget - bytes;
      if (remaining > 0) {
        const prefix = sliceUtf8ToBytes(str, remaining);
        if (prefix) {
          chunks.push(prefix);
          bytes += Buffer.byteLength(prefix, "utf8");
        }
      }
      chunks.push(STREAM_TRUNCATION_MARKER);
      truncated = true;
    },
    toString() {
      return chunks.join("");
    },
  };
}

function mergeStreamCapped(prefixStr, suffixStr, maxBytes = MAX_ROUND_OUTPUT_BYTES) {
  const acc = createUtf8Accumulator(maxBytes);
  if (prefixStr) acc.append(prefixStr);
  if (suffixStr) acc.append(suffixStr);
  return acc.toString();
}

function encodeBoundedFrame(res) {
  try {
    return encodeFrame(res);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    // Heavy JSON escaping (e.g. quotes/control chars) pushed payload over MAX_FRAME_BYTES.
    const cap = Math.floor((MAX_FRAME_BYTES - 1024) / 4);
    const bounded = {
      stdout: mergeStreamCapped(res.stdout, "", cap),
      stderr: mergeStreamCapped(res.stderr, "", cap),
      exitCode: typeof res.exitCode === "number" ? res.exitCode : 1,
    };
    return encodeFrame(bounded);
  }
}

function isPathWithinRoot(candidate, root) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isAllowedSdkPath(requested, initialSdkPath) {
  if (process.env.MY_EGO_ALLOW_ANY_SDK === "1") {
    return true;
  }
  if (typeof requested !== "string" || !requested.trim()) {
    return true;
  }
  const resolved = path.resolve(requested.trim());
  if (initialSdkPath && resolved === path.resolve(initialSdkPath)) {
    return true;
  }
  return ALLOWED_SDK_ROOTS.some((root) => isPathWithinRoot(resolved, root));
}

const DEFAULT_RUNNER_PIPE =
  process.platform === "win32"
    ? "\\\\.\\pipe\\my-ego-runner"
    : "/tmp/my-ego-runner.sock";

function parseArgs(argv) {
  let browserPipe = resolveDefaultEndpoint();
  let runnerPipe = process.env.MY_EGO_RUNNER_PIPE || DEFAULT_RUNNER_PIPE;
  let sdkPath = resolveDefaultSdkPath();
  let maxWorkers = undefined;

  const requireVal = (flag, idx) => {
    if (idx >= argv.length) {
      throw new Error(`Missing value for flag: ${flag}`);
    }
    return argv[idx];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--browser-pipe" || arg === "-b") {
      browserPipe = requireVal(arg, ++i);
    } else if (arg === "--runner-pipe" || arg === "-r") {
      runnerPipe = requireVal(arg, ++i);
    } else if (arg === "--sdk") {
      sdkPath = requireVal(arg, ++i);
    } else if (arg === "--max-workers") {
      const parsed = Number(requireVal(arg, ++i));
      if (Number.isInteger(parsed) && parsed > 0) {
        maxWorkers = parsed;
      }
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return { browserPipe, runnerPipe, sdkPath, maxWorkers };
}

function forceKillChild(child) {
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

async function terminateWorkerGracefully(w, timeoutMs = 1000) {
  if (!w || w.exited) {
    return;
  }
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(() => {
      forceKillChild(w.child);
      finish();
    }, timeoutMs);
    w.child.once("exit", () => {
      clearTimeout(timer);
      finish();
    });
    if (w.child.connected) {
      try {
        w.child.send({ type: "shutdown" });
      } catch {
        forceKillChild(w.child);
        clearTimeout(timer);
        finish();
      }
    } else {
      forceKillChild(w.child);
      clearTimeout(timer);
      finish();
    }
  });
}

export async function startRunnerDaemon({
  browserPipe = resolveDefaultEndpoint(),
  runnerPipe = process.env.MY_EGO_RUNNER_PIPE || DEFAULT_RUNNER_PIPE,
  sdkPath = resolveDefaultSdkPath(),
  sdkStateDir = resolveSdkStateDir(),
  maxWorkers: optMaxWorkers = undefined,
  idleReclaimMs: optIdleReclaimMs = undefined,
  signal = undefined,
  humanToken = undefined,
  initialPaused = false,
  initialPauseReason = "",
  initialPauseGeneration = 0,
  initialHydrationPending = false,
  hostPolicySupported: optHostPolicySupported = null,
  skipPrewarm = false,
  createMonitorShimFn = createEgoShim,
} = {}) {
  let closing = Boolean(signal?.aborted);
  let nextExecId = 1;
  const supervisorHumanToken =
    typeof humanToken === "string" && humanToken.trim()
      ? humanToken.trim()
      : "";

  // Host pause / hydration gate state (never leaks secrets).
  let hostPaused = Boolean(initialPaused);
  let hostPauseReason =
    typeof initialPauseReason === "string" ? initialPauseReason : "";
  let hostPauseGeneration = Number.isInteger(initialPauseGeneration)
    ? initialPauseGeneration
    : 0;
  let hostHydrationPending = Boolean(initialHydrationPending);
  let hostPolicySupported =
    typeof optHostPolicySupported === "boolean" ? optHostPolicySupported : null;
  let pauseAbortGeneration = 0;
  let abortedByPauseCount = 0;
  let queuedRejectCount = 0;
  let monitorShim = null;
  let monitorConnectPromise = null;
  let monitorAuthed = false;

  const envMaxWorkers = Number(process.env.MY_EGO_MAX_WORKERS);
  const maxWorkers =
    Number.isInteger(optMaxWorkers) && optMaxWorkers > 0
      ? optMaxWorkers
      : Number.isInteger(envMaxWorkers) && envMaxWorkers > 0
        ? envMaxWorkers
        : DEFAULT_MAX_WORKERS;

  const envIdleMs = Number(process.env.MY_EGO_WORKER_IDLE_MS);
  const idleReclaimMs =
    Number.isFinite(optIdleReclaimMs) && optIdleReclaimMs > 0
      ? optIdleReclaimMs
      : Number.isFinite(envIdleMs) && envIdleMs > 0
        ? envIdleMs
        : 0;

  /** @type {Map<string, any>} */
  const agentPool = new Map();
  let pendingSpawns = 0;
  /** @type {Set<() => void>} */
  const slotWaiters = new Set();

  function formatGateRejection(errorCode, reason) {
    const safeReason = redactSensitiveText(reason || "");
    if (errorCode === "EGO_AGENT_PAUSED") {
      if (reason === "queued_before_pause_transition" || reason === "stale_host_gate_response") {
        return "Round cancelled (EGO_AGENT_PAUSED) because the pause state changed. Check the outcome before starting fresh.\n";
      }
      return `Agent execution rejected (${errorCode}): host is paused${safeReason ? ` (${safeReason})` : ""}\n`;
    }
    return `Agent execution rejected (${errorCode || "EGO_POLICY_BLOCKED"}): ${safeReason || "host_policy_hydration_pending"}\n`;
  }

  function retireAllWorkers(abortReason = null) {
    for (const entry of agentPool.values()) {
      const w = entry.worker;
      if (!w || w.exited) continue;
      w.retired = true;
      if (w.inFlight && abortReason && !w.inFlight.abortReason) {
        w.inFlight.abortReason = abortReason;
        abortedByPauseCount += 1;
        forceKillChild(w.child);
      } else if (!w.inFlight) {
        entry.worker = null;
        terminateWorkerGracefully(w, 500).catch(() => {});
      }
    }
  }

  function applyPauseState(paused, reason = "", generation = undefined) {
    const nextPaused = Boolean(paused);
    const nextGen =
      typeof generation === "number" && Number.isInteger(generation)
        ? generation
        : hostPauseGeneration;
    if (nextGen < hostPauseGeneration) return;

    if (nextPaused) {
      const becamePaused = !hostPaused || nextGen > hostPauseGeneration;
      hostPaused = true;
      if (reason) {
        hostPauseReason = String(reason);
      } else if (!hostPauseReason) {
        hostPauseReason = "human_paused";
      }
      if (nextGen > hostPauseGeneration) {
        hostPauseGeneration = nextGen;
      }
      if (becamePaused) {
        pauseAbortGeneration += 1;
        retireAllWorkers(
          formatGateRejection("EGO_AGENT_PAUSED", hostPauseReason).trim(),
        );
        notifySlotFree();
      }
      return;
    }

    const wasPaused = hostPaused;
    hostPaused = false;
    hostPauseReason = "";
    if (nextGen > hostPauseGeneration) {
      // A reconnect or a legacy host can miss the push entirely. A newer
      // generation is evidence of a pause even when already resumed.
      pauseAbortGeneration += 1;
      retireAllWorkers(formatGateRejection(
        "EGO_AGENT_PAUSED", "queued_before_pause_transition",
      ).trim());
      notifySlotFree();
      hostPauseGeneration = nextGen;
    }
    if (wasPaused) {
      // Ensure no pre-pause worker with stale selectedTaskSpaceId survives resume.
      retireAllWorkers(null);
      notifySlotFree();
    }
  }

  function applyHydrationPending(reason = "host_policy_hydration_pending") {
    if (!hostHydrationPending) {
      hostHydrationPending = true;
      pauseAbortGeneration += 1;
      retireAllWorkers(formatGateRejection("EGO_POLICY_BLOCKED", reason).trim());
      notifySlotFree();
    }
  }

  async function ensureMonitorShim() {
    if (!supervisorHumanToken || closing || hostPolicySupported === false) {
      return null;
    }
    if (monitorShim && monitorAuthed) {
      return monitorShim;
    }
    if (monitorConnectPromise) {
      return monitorConnectPromise;
    }
    monitorConnectPromise = (async () => {
      let shim = null;
      try {
        shim = await createMonitorShimFn(browserPipe, {
          onPauseState({paused, pauseGeneration}) {
            if (closing || monitorShim !== shim || !monitorAuthed) return;
            applyPauseState(paused, paused ? "human_paused" : "", pauseGeneration);
          },
          onDisconnect() {
            if (closing || monitorShim !== shim || !monitorAuthed) return;
            monitorShim = null;
            monitorAuthed = false;
            applyHydrationPending("host_policy_monitor_disconnected");
          },
        });
        if (typeof shim.ego.hello !== "function") {
          hostPolicySupported = false;
          await shim.close().catch(() => {});
          return null;
        }
        const helloRes = await shim.ego.hello({
          role: "human",
          agentLabel: "my-ego-daemon-gate",
          humanToken: supervisorHumanToken,
        });
        if (
          helloRes &&
          typeof helloRes === "object" &&
          typeof helloRes.error === "string"
        ) {
          if (isUnknownMethodError(helloRes)) {
            hostPolicySupported = false;
            await shim.close().catch(() => {});
            return null;
          }
          await shim.close().catch(() => {});
          const err = new Error(
            redactSensitiveText(helloRes.error || "Daemon gate hello rejected"),
          );
          err.error_code = helloRes.error_code || "EGO_POLICY_BLOCKED";
          throw err;
        }
        const caps = Array.isArray(helloRes?.capabilities)
          ? helloRes.capabilities
          : [];
        if (!caps.includes(IPC_CAPABILITIES.HOST_POLICY_STATE_V1)) {
          if (hostPolicySupported === null) {
            hostPolicySupported = false;
          }
          await shim.close().catch(() => {});
          return null;
        }
        hostPolicySupported = true;
        monitorShim = shim;
        monitorAuthed = true;
        return shim;
      } catch (err) {
        if (shim && shim !== monitorShim) {
          await shim.close().catch(() => {});
        }
        throw err;
      } finally {
        monitorConnectPromise = null;
      }
    })();
    return monitorConnectPromise;
  }

  async function closeMonitorShim() {
    const s = monitorShim;
    monitorShim = null;
    monitorAuthed = false;
    if (s) {
      await s.close().catch(() => {});
    }
  }

  async function refreshHostGateState() {
    if (!supervisorHumanToken || hostPolicySupported === false) {
      if (hostHydrationPending) {
        return {
          allowed: false,
          errorCode: "EGO_POLICY_BLOCKED",
          reason: "host_policy_hydration_pending",
        };
      }
      if (hostPaused) {
        return {
          allowed: false,
          errorCode: "EGO_AGENT_PAUSED",
          reason: hostPauseReason || "human_paused",
        };
      }
      return { allowed: true, legacyHost: hostPolicySupported === false };
    }

    let stateRes;
    try {
      const shim = await ensureMonitorShim();
      if (!shim) {
        if (hostPolicySupported === false) {
          return { allowed: true, legacyHost: true };
        }
        if (hostHydrationPending) {
          return {
            allowed: false,
            errorCode: "EGO_POLICY_BLOCKED",
            reason: "host_policy_hydration_pending",
          };
        }
        if (hostPaused) {
          return {
            allowed: false,
            errorCode: "EGO_AGENT_PAUSED",
            reason: hostPauseReason || "human_paused",
          };
        }
        return { allowed: true };
      }
      if (typeof shim.ego.getHostPolicyState !== "function") {
        hostPolicySupported = false;
        return { allowed: true, legacyHost: true };
      }
      stateRes = await shim.ego.getHostPolicyState();
    } catch (err) {
      await closeMonitorShim();
      const errCode = err && typeof err === "object" ? err.error_code : "";
      if (
        hostPolicySupported === true ||
        hostPaused ||
        hostHydrationPending ||
        errCode === "EGO_POLICY_BLOCKED" ||
        errCode === "EGO_AGENT_PAUSED"
      ) {
        return {
          allowed: false,
          errorCode:
            errCode === "EGO_AGENT_PAUSED" || hostPaused
              ? "EGO_AGENT_PAUSED"
              : "EGO_POLICY_BLOCKED",
          reason: redactSensitiveText(
            err instanceof Error
              ? err.message
              : "Failed to verify host policy state (fail-closed)",
          ),
        };
      }
      return { allowed: true, legacyHost: true };
    }

    if (
      !stateRes ||
      typeof stateRes !== "object" ||
      typeof stateRes.error === "string"
    ) {
      if (isUnknownMethodError(stateRes)) {
        hostPolicySupported = false;
        await closeMonitorShim();
        return { allowed: true, legacyHost: true };
      }
      await closeMonitorShim();
      return {
        allowed: false,
        errorCode: stateRes?.error_code || "EGO_POLICY_BLOCKED",
        reason: redactSensitiveText(
          stateRes?.error || "Failed to read host policy state (fail-closed)",
        ),
      };
    }

    hostPolicySupported = true;
    if (Number.isSafeInteger(stateRes.pauseGeneration) &&
        stateRes.pauseGeneration < hostPauseGeneration) {
      return { allowed: false, errorCode: "EGO_AGENT_PAUSED", reason: "stale_host_gate_response" };
    }
    const isUnhydrated =
      Boolean(stateRes.hydrationRequired) && !Boolean(stateRes.hydrated);
    if (isUnhydrated) {
      applyHydrationPending("host_policy_hydration_pending");
      return {
        allowed: false,
        errorCode: "EGO_POLICY_BLOCKED",
        reason: "host_policy_hydration_pending",
        state: stateRes,
      };
    }
    hostHydrationPending = false;

    if (Boolean(stateRes.paused)) {
      applyPauseState(
        true,
        typeof stateRes.pauseReason === "string"
          ? stateRes.pauseReason
          : "human_paused",
        stateRes.pauseGeneration,
      );
      return {
        allowed: false,
        errorCode: "EGO_AGENT_PAUSED",
        reason: hostPauseReason || "human_paused",
        state: stateRes,
      };
    }

    applyPauseState(false, "", stateRes.pauseGeneration);
    return { allowed: true, state: stateRes };
  }

  function notifySlotFree() {
    for (const wake of [...slotWaiters]) {
      slotWaiters.delete(wake);
      wake();
    }
  }

  function waitForSlotFree(shouldAbort) {
    return new Promise((resolve, reject) => {
      if (closing || shouldAbort()) {
        reject(new Error("Runner round aborted while waiting for worker slot"));
        return;
      }
      const wake = () => {
        clearTimeout(pollTimer);
        slotWaiters.delete(wake);
        resolve();
      };
      // Safety wakeup in case an abort flag flips externally without a slot event.
      const pollTimer = setTimeout(() => {
        slotWaiters.delete(wake);
        resolve();
      }, 100);
      slotWaiters.add(wake);
    });
  }

  function countLiveWorkers() {
    let count = 0;
    for (const entry of agentPool.values()) {
      if (entry.worker && !entry.worker.exited) {
        count += 1;
      }
    }
    return count;
  }

  function getOrCreateAgentEntry(agentId, agentLabel = "") {
    let entry = agentPool.get(agentId);
    if (!entry) {
      entry = {
        agentId,
        agentLabel: agentLabel || "",
        worker: null,
        queue: Promise.resolve(),
        queuedCount: 0,
        inFlight: false,
        lastUsedAt: Date.now(),
        idleTimer: null,
      };
      agentPool.set(agentId, entry);
    } else if (agentLabel) {
      entry.agentLabel = agentLabel;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    return entry;
  }

  function scheduleIdleReclaim(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (!idleReclaimMs || closing || entry.agentId === "default") {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (closing || entry.inFlight || entry.queuedCount > 0) return;
      const w = entry.worker;
      entry.worker = null;
      agentPool.delete(entry.agentId);
      if (w && !w.exited) {
        w.retired = true;
        terminateWorkerGracefully(w, 500)
          .catch(() => {})
          .finally(() => notifySlotFree());
      }
    }, idleReclaimMs);
    entry.idleTimer.unref?.();
  }

  function spawnWorker(entry) {
    const workerArgs = [
      "--browser-pipe",
      browserPipe,
      "--sdk",
      path.resolve(sdkPath),
      "--agent-id",
      entry.agentId,
    ];
    if (entry.agentLabel) {
      workerArgs.push("--agent-label", entry.agentLabel);
    }
    // Never expose the human control token to agent execution workers.
    const workerEnv = { ...process.env, EGO_BROWSER_STATE_DIR: sdkStateDir };
    delete workerEnv.MY_EGO_HUMAN_TOKEN;
    const child = fork(WORKER_PATH, workerArgs, {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: workerEnv,
      windowsHide: true,
    });

    const state = {
      agentId: entry.agentId,
      child,
      exited: false,
      ready: false,
      retired: false,
      inFlight: null,
      startupStderr: "",
      readyPromise: null,
    };

    state.readyPromise = new Promise((resolve, reject) => {
      let settledReady = false;

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        state.inFlight?.stdoutAcc.append(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        if (state.inFlight) {
          state.inFlight.stderrAcc.append(chunk);
        } else if (Buffer.byteLength(state.startupStderr, "utf8") < 65536) {
          state.startupStderr += chunk;
        }
      });

      child.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "host_policy_error") {
          if (state.retired || state.exited || entry.worker !== state) return;
          const code = typeof msg.errorCode === "string" ? msg.errorCode : "";
          const errMsg = typeof msg.error === "string" ? msg.error : "";
          if (code === "EGO_AGENT_PAUSED") {
            applyPauseState(true, errMsg || "human_paused");
          } else if (
            code === "EGO_POLICY_BLOCKED" &&
            /host_policy_hydration_pending/i.test(errMsg)
          ) {
            applyHydrationPending("host_policy_hydration_pending");
          }
          return;
        }
        if (msg.type === "ready" && !settledReady) {
          settledReady = true;
          state.ready = true;
          resolve(state);
          return;
        }
        if (
          msg.type === "result" &&
          state.inFlight &&
          msg.id === state.inFlight.id
        ) {
          const req = state.inFlight;
          if (req.abortReason) return; // The exit handler reports the cancellation.
          state.inFlight = null;
          req.cleanup?.();
          const res = msg.res || {};
          req.resolve({
            stdout: mergeStreamCapped(req.stdoutAcc.toString(), res.stdout || ""),
            stderr: redactSensitiveText(
              mergeStreamCapped(req.stderrAcc.toString(), res.stderr || ""),
            ),
            exitCode: typeof res.exitCode === "number" ? res.exitCode : 0,
          });
        }
      });

      child.on("error", (err) => {
        if (!settledReady) {
          settledReady = true;
          reject(err);
        }
      });

      child.on("exit", (code, signal) => {
        state.exited = true;
        if (!settledReady) {
          settledReady = true;
          reject(
            new Error(
              redactSensitiveText(state.startupStderr.trim()) ||
                `Worker exited during startup (code=${code}, signal=${signal})`,
            ),
          );
        }
        if (state.inFlight) {
          const req = state.inFlight;
          state.inFlight = null;
          req.cleanup?.();
          const reason = req.abortReason
            ? `${redactSensitiveText(req.abortReason)}\n`
            : signal
              ? `Worker terminated by ${signal}\n`
              : `Worker exited with code ${code}\n`;
          req.resolve({
            stdout: req.stdoutAcc.toString(),
            stderr: redactSensitiveText(
              mergeStreamCapped(req.stderrAcc.toString(), reason),
            ),
            exitCode: req.abortReason ? 1 : signal ? 137 : code || 1,
          });
        }
        if (entry.worker === state) {
          entry.worker = null;
          if (
            !closing &&
            !hostPaused &&
            !hostHydrationPending &&
            !state.retired &&
            entry.agentId === "default" &&
            agentPool.size <= 1 &&
            countLiveWorkers() + pendingSpawns < maxWorkers
          ) {
            const replacement = spawnWorker(entry);
            entry.worker = replacement;
            replacement.readyPromise.catch(() => {});
          }
        }
        notifySlotFree();
      });
    });

    return state;
  }

  async function ensureReadyWorker(entry, shouldAbort = () => false) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (closing || shouldAbort()) {
        throw new Error("Runner round aborted before worker became ready");
      }
      if (entry.worker && !entry.worker.exited && !entry.worker.retired) {
        try {
          const w = await entry.worker.readyPromise;
          if (closing || shouldAbort()) {
            throw new Error("Runner round aborted before worker became ready");
          }
          if (!w.exited && !w.retired) {
            return w;
          }
          continue;
        } catch (err) {
          if (attempt >= 2 || closing || shouldAbort()) {
            throw err;
          }
          continue;
        }
      }

      if (countLiveWorkers() + pendingSpawns < maxWorkers) {
        pendingSpawns += 1;
        let w;
        try {
          w = spawnWorker(entry);
          entry.worker = w;
        } finally {
          pendingSpawns -= 1;
        }
        try {
          const readyW = await w.readyPromise;
          if (closing || shouldAbort()) {
            throw new Error("Runner round aborted before worker became ready");
          }
          if (!readyW.exited && !readyW.retired) {
            return readyW;
          }
          continue;
        } catch (err) {
          if (attempt >= 2 || closing || shouldAbort()) {
            throw err;
          }
          continue;
        }
      }

      // Pool at maxWorkers capacity: evict the LRU idle worker cleanly.
      let lruEntry = null;
      for (const candidate of agentPool.values()) {
        if (
          candidate !== entry &&
          candidate.worker &&
          !candidate.worker.exited &&
          !candidate.worker.retired &&
          !candidate.inFlight &&
          candidate.queuedCount === 0
        ) {
          if (!lruEntry || candidate.lastUsedAt < lruEntry.lastUsedAt) {
            lruEntry = candidate;
          }
        }
      }

      if (lruEntry) {
        const victim = lruEntry.worker;
        victim.retired = true;
        lruEntry.worker = null;
        if (lruEntry.idleTimer) {
          clearTimeout(lruEntry.idleTimer);
          lruEntry.idleTimer = null;
        }
        agentPool.delete(lruEntry.agentId);
        pendingSpawns += 1;
        let spawned = false;
        let w;
        try {
          await terminateWorkerGracefully(victim, 500);
          if (closing || shouldAbort()) {
            throw new Error("Runner round aborted before worker became ready");
          }
          w = spawnWorker(entry);
          entry.worker = w;
          spawned = true;
        } finally {
          pendingSpawns -= 1;
        }
        if (spawned) {
          try {
            const readyW = await w.readyPromise;
            if (closing || shouldAbort()) {
              throw new Error("Runner round aborted before worker became ready");
            }
            if (!readyW.exited && !readyW.retired) {
              return readyW;
            }
          } catch (err) {
            if (attempt >= 2 || closing || shouldAbort()) {
              throw err;
            }
          }
        }
        continue;
      }

      // All maxWorkers slots are busy; wait for a slot to become free without consuming attempts.
      attempt -= 1;
      await waitForSlotFree(shouldAbort);
    }
    throw new Error("Runner worker failed to start");
  }

  // Pre-warm the "default" standby worker before opening runnerPipe so first call is warm.
  // Skip pre-warming when starting paused or unhydrated because CanClientAttach rejects agents.
  if (closing) {
    throw new Error("Runner startup aborted");
  }
  const defaultEntry = getOrCreateAgentEntry("default");
  if (!skipPrewarm && !hostPaused && !hostHydrationPending) {
    defaultEntry.worker = spawnWorker(defaultEntry);
    const onAbortStartup = () => {
      closing = true;
      const w = defaultEntry.worker;
      defaultEntry.worker = null;
      if (w && !w.exited) {
        forceKillChild(w.child);
      }
    };
    signal?.addEventListener("abort", onAbortStartup, { once: true });
    try {
      await defaultEntry.worker.readyPromise;
    } catch (err) {
      onAbortStartup();
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbortStartup);
    }
    if (closing) {
      onAbortStartup();
      throw new Error("Runner startup aborted");
    }
  }

  const clients = new Set();
  const resolvedInitialSdk = path.resolve(sdkPath);
  const envRoundTimeout = Number(process.env.MY_EGO_ROUND_TIMEOUT_MS);
  const roundTimeoutMs =
    Number.isFinite(envRoundTimeout) && envRoundTimeout > 0
      ? envRoundTimeout
      : DEFAULT_ROUND_TIMEOUT_MS;

  function enqueueExecution(req, clientSocket) {
    if (!isAllowedSdkPath(req?.sdkPath, resolvedInitialSdk)) {
      return Promise.resolve({
        stdout: "",
        stderr: redactSensitiveText(
          `Rejected untrusted sdkPath outside allowed workspace: ${req.sdkPath}\n`,
        ),
        exitCode: 1,
      });
    }
    const agentId =
      typeof req?.agentId === "string" && req.agentId.trim().length > 0
        ? req.agentId.trim()
        : "default";
    const agentLabel =
      typeof req?.agentLabel === "string" ? req.agentLabel.trim() : "";

    const entry = getOrCreateAgentEntry(agentId, agentLabel);
    if (entry.queuedCount >= MAX_QUEUE_DEPTH) {
      return Promise.resolve({
        stdout: "",
        stderr: `Runner queue overflow for agent "${agentId}" (limit=${MAX_QUEUE_DEPTH})\n`,
        exitCode: 1,
      });
    }
    const enqueueGen = pauseAbortGeneration;
    entry.queuedCount += 1;
    entry.lastUsedAt = Date.now();
    const task = entry.queue.then(() =>
      executeScriptRequest(req, clientSocket, entry, enqueueGen).finally(() => {
        entry.queuedCount -= 1;
        entry.lastUsedAt = Date.now();
        if (entry.queuedCount === 0 && !entry.inFlight) {
          scheduleIdleReclaim(entry);
        }
        notifySlotFree();
      }),
    );
    entry.queue = task.catch(() => {});
    return task;
  }

  async function executeScriptRequest(req, clientSocket, entry, enqueueGen) {
    if (closing || clientSocket?.destroyed) {
      return {
        stdout: "",
        stderr: closing
          ? "Runner daemon is shutting down\n"
          : "Caller disconnected before execution started\n",
        exitCode: 1,
      };
    }

    // Re-check live host gate before admitting queued or new rounds.
    const gate = await refreshHostGateState();
    if (!gate.allowed) {
      queuedRejectCount += 1;
      return {
        stdout: "",
        stderr: formatGateRejection(gate.errorCode, gate.reason),
        exitCode: 1,
      };
    }

    // Fail queued rounds that were enqueued before a pause/hydration-reset event.
    if (enqueueGen !== pauseAbortGeneration) {
      queuedRejectCount += 1;
      return {
        stdout: "",
        stderr: formatGateRejection(
          "EGO_AGENT_PAUSED",
          "queued_before_pause_transition",
        ),
        exitCode: 1,
      };
    }

    if (closing || clientSocket?.destroyed) {
      return {
        stdout: "",
        stderr: closing
          ? "Runner daemon is shutting down\n"
          : "Caller disconnected before execution started\n",
        exitCode: 1,
      };
    }

    const id = nextExecId++;
    return new Promise((resolve) => {
      let settled = false;
      let aborted = false;
      let abortReason = "";
      let activeWorker = null;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        entry.inFlight = false;
        entry.lastUsedAt = Date.now();
        clientSocket?.removeListener("close", onDisconnect);
        clientSocket?.removeListener("error", onDisconnect);
      };

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const triggerAbort = (reason) => {
        if (aborted || settled) return;
        aborted = true;
        abortReason = redactSensitiveText(reason);
        if (activeWorker && activeWorker.inFlight?.id === id) {
          activeWorker.inFlight.abortReason = abortReason;
          forceKillChild(activeWorker.child);
          return;
        }
        if (entry.worker && !entry.worker.exited && entry.worker.inFlight?.id === id) {
          forceKillChild(entry.worker.child);
        }
        finish({
          stdout: "",
          stderr: `${abortReason}\n`,
          exitCode: 1,
        });
      };

      const onDisconnect = () => {
        triggerAbort("Runner client disconnected; aborting round");
      };

      clientSocket?.once("close", onDisconnect);
      clientSocket?.once("error", onDisconnect);
      // Start watchdog BEFORE awaiting worker startup so stalled ready handshakes time out cleanly.
      timer = setTimeout(() => {
        triggerAbort(`Runner script timed out after ${roundTimeoutMs}ms`);
      }, roundTimeoutMs);

      const shouldAbortRound = () =>
        aborted ||
        closing ||
        hostPaused ||
        hostHydrationPending ||
        enqueueGen !== pauseAbortGeneration ||
        Boolean(clientSocket?.destroyed);

      entry.inFlight = true;
      ensureReadyWorker(entry, shouldAbortRound)
        .then((w) => {
          if (shouldAbortRound() || settled) {
            if (!settled) {
              const reason = hostHydrationPending
                ? formatGateRejection(
                    "EGO_POLICY_BLOCKED",
                    "host_policy_hydration_pending",
                  )
                : hostPaused || enqueueGen !== pauseAbortGeneration
                  ? formatGateRejection(
                      "EGO_AGENT_PAUSED",
                      hostPauseReason || "human_paused",
                    )
                  : `${abortReason || "Caller disconnected before execution started"}\n`;
              finish({
                stdout: "",
                stderr: reason,
                exitCode: 1,
              });
            }
            return;
          }
          activeWorker = w;
          w.inFlight = {
            id,
            stdoutAcc: createUtf8Accumulator(),
            stderrAcc: createUtf8Accumulator(),
            abortReason: "",
            cleanup,
            resolve: finish,
          };
          try {
            w.child.send({ type: "exec", id, req });
          } catch (err) {
            if (w.inFlight?.id === id) {
              w.inFlight = null;
              finish({
                stdout: "",
                stderr: `${redactSensitiveText(err instanceof Error ? err.message : String(err))}\n`,
                exitCode: 1,
              });
            }
          }
        })
        .catch((err) => {
          if (!settled) {
            const msg = hostHydrationPending
              ? formatGateRejection(
                  "EGO_POLICY_BLOCKED",
                  "host_policy_hydration_pending",
                ).trim()
              : hostPaused || enqueueGen !== pauseAbortGeneration
                ? formatGateRejection(
                    "EGO_AGENT_PAUSED",
                    hostPauseReason || "queued_before_pause_transition",
                  ).trim()
                : abortReason ||
                  redactSensitiveText(err instanceof Error ? err.message : String(err));
            finish({
              stdout: "",
              stderr: `${msg}\n`,
              exitCode: 1,
            });
          }
        });
    });
  }

  const server = net.createServer((socket) => {
    clients.add(socket);
    const decoder = new FrameDecoder();

    socket.on("data", (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        if (!socket.destroyed) {
          socket.write(
            encodeFrame({
              stdout: "",
              stderr: `${err instanceof Error ? err.message : String(err)}\n`,
              exitCode: 1,
            }),
          );
          socket.end();
        }
        return;
      }

      for (const req of frames) {
        enqueueExecution(req, socket)
          .then((res) => {
            if (!socket.destroyed) {
              socket.write(encodeBoundedFrame(res));
            }
          })
          .catch((err) => {
            if (!socket.destroyed) {
              socket.write(
                encodeBoundedFrame({
                  stdout: "",
                  stderr: `${err instanceof Error ? err.message : String(err)}\n`,
                  exitCode: 1,
                }),
              );
            }
          });
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
    });
    socket.on("error", () => {
      clients.delete(socket);
    });
  });

  try {
    // Subscribe before advertising the pipe. Otherwise an idle pause followed
    // by a resume could look like a transition during the first real request.
    if (supervisorHumanToken && hostPolicySupported === true) {
      const gate = await refreshHostGateState();
      if (!gate.allowed && !hostPaused && !hostHydrationPending) {
        applyHydrationPending("host_policy_monitor_unavailable");
      }
    }
    if (closing || signal?.aborted) throw new Error("Runner startup aborted");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(runnerPipe, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    await close();
    throw err;
  }

  async function close() {
    if (closing) return;
    closing = true;
    notifySlotFree();
    for (const socket of clients) {
      socket.destroy();
    }
    clients.clear();
    await closeMonitorShim();
    await new Promise((resolve) => server.close(() => resolve()));

    const workersToClose = [];
    for (const entry of agentPool.values()) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (entry.worker) {
        entry.worker.retired = true;
        if (!entry.worker.exited) {
          workersToClose.push(terminateWorkerGracefully(entry.worker, 1000));
        }
        entry.worker = null;
      }
    }
    agentPool.clear();
    await Promise.all(workersToClose);
  }

  function getPoolStats() {
    const activeAgentIds = [];
    let liveWorkers = 0;
    let queuedCount = 0;
    for (const [id, entry] of agentPool.entries()) {
      queuedCount += entry.queuedCount || 0;
      if (entry.worker && !entry.worker.exited) {
        liveWorkers += 1;
        activeAgentIds.push(id);
      }
    }
    return {
      maxWorkers,
      liveWorkers,
      activeAgentIds,
      queuedCount,
      hostPaused,
      hostPauseReason,
      hostPauseGeneration,
      hostHydrationPending,
      hostPolicySupported,
      abortedByPauseCount,
      queuedRejectCount,
    };
  }

  return {
    server,
    browserPipe,
    runnerPipe,
    maxWorkers,
    getPoolStats,
    setPausedState: applyPauseState,
    refreshHostGateState,
    close,
  };
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  const opts = parseArgs(process.argv.slice(2));
  const daemon = await startRunnerDaemon(opts);
  process.stdout.write(`MY_EGO_RUNNER_LISTENING ${daemon.runnerPipe}\n`);

  const shutdown = () => {
    daemon.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
