/**
 * Persistent isolated execution worker (`runtime/daemon-worker.mjs`).
 *
 * Pre-connects to Chromium (`--browser-pipe`) and pre-loads the `ego-browser`
 * SDK once, then executes scripts sent over Node IPC from `daemon.mjs`.
 * If an automation script triggers `process.kill(process.pid, "SIGKILL")` or a
 * fatal runtime crash, only this worker terminates while `daemon.mjs` and the
 * Chromium browser instance remain alive and immediately spawn a replacement.
 */

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import util from "node:util";

import { resolveDefaultSdkPath } from "./daemon.mjs";
import {
  createEgoShim,
  installRoundHelpersOn,
  resolveDefaultEndpoint,
} from "./ego-shim.mjs";
import { isUnknownMethodError, redactSensitiveText } from "./protocol.mjs";

// Defense-in-depth: agent execution workers must never hold the human token.
delete process.env.MY_EGO_HUMAN_TOKEN;

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const STREAM_TRUNCATION_MARKER = "\n[truncated >4 MiB]\n";
const STREAM_TRUNCATION_MARKER_BYTES = Buffer.byteLength(
  STREAM_TRUNCATION_MARKER,
  "utf8",
);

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

function createUtf8StreamAccumulator(maxBytes = MAX_STREAM_BYTES) {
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

function parseArgs(argv) {
  let browserPipe = resolveDefaultEndpoint();
  let sdkPath = resolveDefaultSdkPath();
  let agentId = process.env.MY_EGO_AGENT_ID || "default";
  let agentLabel = process.env.MY_EGO_AGENT_LABEL || "";

  const requireVal = (flag, idx) => {
    if (idx >= argv.length) {
      throw new Error(`Missing value for worker flag: ${flag}`);
    }
    return argv[idx];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--browser-pipe" || arg === "-b") {
      browserPipe = requireVal(arg, ++i);
    } else if (arg === "--sdk") {
      sdkPath = requireVal(arg, ++i);
    } else if (arg === "--agent-id") {
      agentId = requireVal(arg, ++i) || "default";
    } else if (arg === "--agent-label") {
      agentLabel = requireVal(arg, ++i) || "";
    } else {
      throw new Error(`Unknown worker flag: ${arg}`);
    }
  }
  return { browserPipe, sdkPath, agentId, agentLabel };
}

async function connectBrowserWithRetry(
  endpoint,
  timeoutMs = 15000,
  shouldStop = () => false,
  shimOptions = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !shouldStop()) {
    try {
      return await createEgoShim(endpoint, shimOptions);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      throw err;
    }
  }
  if (shouldStop()) {
    throw new Error("Worker shutdown requested during startup");
  }
  throw new Error(`Timed out connecting to browser pipe ${endpoint}`);
}

function sendSafe(payload) {
  if (process.connected) {
    try {
      process.send(payload);
    } catch {
      // Supervisor IPC channel closed during shutdown.
    }
  }
}

const { browserPipe, sdkPath, agentId, agentLabel } = parseArgs(
  process.argv.slice(2),
);
let earlyShutdownRequested = false;
process.once("disconnect", () => {
  earlyShutdownRequested = true;
  process.exit(0);
});
process.on("message", (msg) => {
  if (msg && typeof msg === "object" && msg.type === "shutdown") {
    earlyShutdownRequested = true;
    process.exit(0);
  }
});

const shim = await connectBrowserWithRetry(
  browserPipe,
  15000,
  () => earlyShutdownRequested,
  {
    onPolicyError({ errorCode, error, method }) {
      sendSafe({
        type: "host_policy_error",
        errorCode,
        error: redactSensitiveText(error),
        method,
      });
    },
  },
);
if (earlyShutdownRequested) {
  await shim.close().catch(() => {});
  process.exit(0);
}
const resolvedAgentId =
  typeof agentId === "string" && agentId.trim() ? agentId.trim() : "default";
let currentAgentLabel =
  typeof agentLabel === "string" ? agentLabel.trim() : "";

async function sendAgentHello(labelToUse) {
  if (typeof shim.ego.hello !== "function") {
    return;
  }
  const helloRes = await shim.ego
    .hello({
      agentId: resolvedAgentId,
      ...(labelToUse ? { agentLabel: labelToUse } : {}),
      role: "agent",
    })
    .catch(() => null);
  if (
    helloRes &&
    typeof helloRes === "object" &&
    typeof helloRes.error === "string" &&
    !isUnknownMethodError(helloRes)
  ) {
    const code = helloRes.error_code || "ERR";
    if (
      code === "EGO_AGENT_PAUSED" ||
      (code === "EGO_POLICY_BLOCKED" &&
        /host_policy_hydration_pending/i.test(helloRes.error))
    ) {
      sendSafe({
        type: "host_policy_error",
        errorCode: code,
        error: redactSensitiveText(helloRes.error),
        method: "hello",
      });
    }
    throw new Error(
      `Worker hello rejected (${code}): ${redactSensitiveText(helloRes.error)}`,
    );
  }
}

await sendAgentHello(currentAgentLabel);
if (earlyShutdownRequested) {
  await shim.close().catch(() => {});
  process.exit(0);
}
globalThis.ego = shim.ego;

let activeLogSink = (...args) => {
  process.stdout.write(`${util.format(...args)}\n`);
};

let loadedSdkPath = path.resolve(sdkPath);
let sdk = await import(pathToFileURL(loadedSdkPath).href);
sdk.installEgoSdk(globalThis, {
  cliLog: (...args) => activeLogSink(...args),
});

function installRoundHelpers() {
  installRoundHelpersOn(globalThis, shim);
}

installRoundHelpers();

async function ensureSdkLoaded(requestedSdkPath) {
  if (typeof requestedSdkPath !== "string" || !requestedSdkPath.trim()) {
    return;
  }
  const resolved = path.resolve(requestedSdkPath.trim());
  if (resolved === loadedSdkPath) {
    return;
  }
  if (typeof sdk.disposeEgoSdk === "function") {
    await sdk.disposeEgoSdk(globalThis).catch(() => {});
  }
  sdk = await import(pathToFileURL(resolved).href);
  sdk.installEgoSdk(globalThis, {
    cliLog: (...args) => activeLogSink(...args),
  });
  loadedSdkPath = resolved;
}

async function executeScriptRequest(req) {
  let code = typeof req.code === "string" ? req.code : null;
  if (code === null && typeof req.scriptPath === "string" && req.scriptPath) {
    code = await fs.readFile(path.resolve(req.scriptPath), "utf8");
  }
  if (code === null) {
    return {
      stdout: "",
      stderr: "Missing 'code' or 'scriptPath' in runner request\n",
      exitCode: 1,
    };
  }

  await ensureSdkLoaded(req.sdkPath);
  if (
    typeof req.agentLabel === "string" &&
    req.agentLabel.trim() &&
    req.agentLabel.trim() !== currentAgentLabel
  ) {
    currentAgentLabel = req.agentLabel.trim();
    await sendAgentHello(currentAgentLabel).catch(() => {});
  }
  shim.resetTaskSpaceSelection();
  installRoundHelpers();

  if (typeof sdk.runMain === "function") {
    const outAcc = createUtf8StreamAccumulator();
    const errAcc = createUtf8StreamAccumulator();
    const outStream = {
      write(chunk) {
        outAcc.append(chunk);
        return true;
      },
    };
    const errStream = {
      write(chunk) {
        errAcc.append(chunk);
        return true;
      },
    };

    process.exitCode = 0;
    try {
      const rc = await sdk.runMain({
        argv: [],
        stdinText: code,
        stdout: outStream,
        stderr: errStream,
      });
      const exitCode =
        typeof rc === "number" && rc !== 0
          ? rc
          : typeof process.exitCode === "number" && process.exitCode !== 0
            ? process.exitCode
            : 0;
      return {
        stdout: outAcc.toString(),
        stderr: redactSensitiveText(errAcc.toString()),
        exitCode,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      errAcc.append(`${msg}\n`);
      return {
        stdout: outAcc.toString(),
        stderr: redactSensitiveText(errAcc.toString()),
        exitCode: 1,
      };
    } finally {
      process.exitCode = 0;
    }
  }

  const outAcc = createUtf8StreamAccumulator();
  const errAcc = createUtf8StreamAccumulator();
  const prevLogSink = activeLogSink;
  activeLogSink = (...args) => {
    const formatted = util.format(...args);
    if (
      formatted.startsWith("[warn] ") ||
      formatted.startsWith("[error] ")
    ) {
      errAcc.append(`${formatted}\n`);
    } else {
      outAcc.append(`${formatted}\n`);
    }
  };

  process.exitCode = 0;
  try {
    const fn = new Function(
      "ego",
      "sdk",
      `return (async () => {\n${code}\n})();`,
    );
    await fn(globalThis.ego, sdk);
    const exitCode =
      typeof process.exitCode === "number" && process.exitCode !== 0
        ? process.exitCode
        : 0;
    return {
      stdout: outAcc.toString(),
      stderr: redactSensitiveText(errAcc.toString()),
      exitCode,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    errAcc.append(`${msg}\n`);
    return {
      stdout: outAcc.toString(),
      stderr: redactSensitiveText(errAcc.toString()),
      exitCode: 1,
    };
  } finally {
    process.exitCode = 0;
    activeLogSink = prevLogSink;
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  earlyShutdownRequested = true;
  if (typeof sdk?.disposeEgoSdk === "function") {
    await sdk.disposeEgoSdk(globalThis).catch(() => {});
  }
  await shim.close().catch(() => {});
  process.exit(0);
}

process.removeAllListeners("disconnect");
process.removeAllListeners("message");
process.once("disconnect", () => {
  void shutdown();
});
process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "shutdown") {
    await shutdown();
    return;
  }
  if (msg.type === "exec") {
    const res = await executeScriptRequest(msg.req || {});
    sendSafe({ type: "result", id: msg.id, res });
  }
});

sendSafe({ type: "ready" });
