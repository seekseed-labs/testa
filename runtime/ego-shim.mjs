/**
 * Node.js `globalThis.ego` shim backed by the `my-ego` Named Pipe / Unix socket IPC.
 *
 * Implements all 18 documented properties on `globalThis.ego` so the unmodified
 * `ego-browser` SDK (`dist/out/index.js`) can operate against an out-of-process
 * Chromium browser host (or the local mock browser server).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import net from "node:net";
import { createFramePointerGuard, prepareFramePointer } from "./frame-pointer.mjs";
import { pageFind as findInPage } from "./page-find.mjs";
import {
  encodeFrame,
  encodeTaggedFrame,
  FAST_TAG_CDP,
  FrameDecoder,
  IPC_EVENTS,
  isUnknownMethodError,
} from "./protocol.mjs";

const DEFAULT_PIPE_NAME =
  process.platform === "win32" ? "\\\\.\\pipe\\my-ego-ipc" : "/tmp/my-ego-ipc.sock";

/**
 * Resolves the default IPC endpoint for the current environment.
 * @returns {string}
 */
export function resolveDefaultEndpoint() {
  return process.env.MY_EGO_PIPE || DEFAULT_PIPE_NAME;
}

/**
 * Builds a `TypeError` tagged with `error_code = "EGO_INVALID_ARGUMENT"` to
 * match native C++ V8 binding validation semantics.
 * @param {string} message
 * @returns {TypeError & { error_code: string }}
 */
function invalidArgError(message) {
  const err = new TypeError(message);
  err.error_code = "EGO_INVALID_ARGUMENT";
  return err;
}

/**
 * Builds a `TypeError` tagged with `error_code = "EGO_CDP_CHANNEL_UNAVAILABLE"`
 * matching native C++ V8 binding semantics when `sendCDPMessage` is called
 * on a disconnected channel.
 * @param {string} [message]
 * @returns {TypeError & { error_code: string }}
 */
function unavailableCdpError(message = "CDP channel is unavailable") {
  const err = new TypeError(message);
  err.error_code = "EGO_CDP_CHANNEL_UNAVAILABLE";
  return err;
}

/**
 * Builds a generic `Error` tagged with `.error_code`.
 * @param {string} message
 * @param {string} code
 * @returns {Error & { error_code: string }}
 */
function taggedError(message, code) {
  const err = new Error(message);
  err.error_code = code;
  return err;
}

function assertExactArgs(args, min, max, fnName) {
  if (args.length < min || args.length > max) {
    const range = min === max ? `${min}` : `${min}..${max}`;
    throw invalidArgError(
      `${fnName}() expected ${range} argument(s), got ${args.length}`,
    );
  }
}

function assertNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidArgError(`${name} must be a non-empty string`);
  }
}

function assertOptionalString(value, name) {
  if (value !== undefined && typeof value !== "string") {
    throw invalidArgError(`${name} must be a string when provided`);
  }
}

function assertPlainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidArgError(`${name} must be a plain object`);
  }
}

function assertOptionalBoolean(value, name) {
  if (value !== undefined && typeof value !== "boolean") {
    throw invalidArgError(`${name} must be a boolean when provided`);
  }
}

function assertOptionalPositiveSafeInt(value, name) {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw invalidArgError(`${name} must be a positive safe integer`);
  }
}

function assertOptionalStringArray(value, name) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw invalidArgError(`${name} must be an array of strings when provided`);
  }
}

const shimDeltaBindings = new WeakMap();
const COMPACT_DIFF_HEADER_RE = /^\[diff \+\d+ -\d+\](?:\r?\n|$)/;

function isUnsupportedDeltaOptionError(err) {
  if (!err || typeof err !== "object") return false;
  const msg = String(err.message || err.error || "");
  return (
    err.error_code === "EGO_INVALID_ARGUMENT" &&
    /\b(?:pageDelta|resetBaseline)\b/i.test(msg) &&
    /unknown|unsupported|unrecognized|not supported/i.test(msg)
  );
}

function stripDeletedDiffLine(line) {
  if (typeof line !== "string" || !line.startsWith("- ")) return line;
  const body = line.slice(2).trimEnd();
  if (!body.endsWith("]")) return line;
  const targetEnd = body.length - 1;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (escaped) { escaped = false; continue; }
    if (quoted && ch === "\\") { escaped = true; continue; }
    if (ch === '"') { quoted = !quoted; continue; }
    if (
      !quoted &&
      body.startsWith("[ref=", i) &&
      (i === 0 || /\s/.test(body[i - 1])) &&
      /^\[ref=\d+(?:,|\])/.test(body.slice(i))
    ) {
      let depth = 0;
      let mq = false;
      let me = false;
      let closeIdx = -1;
      for (let j = i; j < body.length; j += 1) {
        const c = body[j];
        if (me) { me = false; continue; }
        if (mq && c === "\\") { me = true; continue; }
        if (c === '"') { mq = !mq; continue; }
        if (mq) continue;
        if (c === "[") depth += 1;
        else if (c === "]" && --depth === 0) { closeIdx = j; break; }
      }
      if (closeIdx === targetEnd) {
        let cut = i;
        while (cut > 0 && (body[cut - 1] === " " || body[cut - 1] === "\t")) cut -= 1;
        return `- ${body.slice(0, cut)}`;
      }
    }
  }
  return line;
}

function stripDeletedLineRefMetadata(content) {
  if (typeof content !== "string" || !COMPACT_DIFF_HEADER_RE.test(content)) {
    return content;
  }
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].startsWith("- ")) lines[i] = stripDeletedDiffLine(lines[i]);
  }
  return lines.join(newline);
}

/**
 * Connects to the `my-ego` IPC server and returns
 * `{ ego, close, endpoint, resetTaskSpaceSelection, getCapabilities, hasCapability, getLastHostPolicyState }`.
 *
 * Note: `ego-browser`'s top-level module initializes `installEgoSdk(globalThis)`
 * during `import()`, so assign `globalThis.ego = ego` BEFORE importing
 * `ego-browser/dist/out/index.js`.
 *
 * @param {string} [endpoint]
 * @param {{ onPolicyError?: (info: { errorCode: string, error: string, method: string }) => void,
 *   onPauseState?: (state: {paused:boolean,pauseGeneration:number}) => void,
 *   onDisconnect?: () => void }} [options]
 * @returns {Promise<{
 *   ego: Record<string, unknown>,
 *   close: () => Promise<void>,
 *   endpoint: string,
 *   resetTaskSpaceSelection: () => void,
 *   getCapabilities: () => string[],
 *   hasCapability: (capability: string) => boolean,
 *   getLastHostPolicyState: () => Record<string, unknown> | null,
 * }>}
 */
export async function createEgoShim(endpoint = resolveDefaultEndpoint(), options = {}) {
  const onPauseState = typeof options?.onPauseState === "function" ? options.onPauseState : null;
  const onPolicyError =
    options && typeof options.onPolicyError === "function"
      ? options.onPolicyError
      : null;
  const socket = await new Promise((resolve, reject) => {
    const conn = net.createConnection(endpoint);
    const onError = (err) => {
      conn.removeListener("connect", onConnect);
      reject(err);
    };
    const onConnect = () => {
      conn.removeListener("error", onError);
      resolve(conn);
    };
    conn.once("error", onError);
    conn.once("connect", onConnect);
  });

  const decoder = new FrameDecoder();
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let selectedTaskSpaceId = null;
  const pageDeltaStore = new AsyncLocalStorage();
  let nativePageDeltaSupported = true;
  /** @type {Set<string>} */
  let hostCapabilities = new Set();
  /** @type {Record<string, unknown> | null} */
  let lastHostPolicyState = null;

  function updateFromHostResponse(res) {
    if (!res || typeof res !== "object" || typeof res.error === "string") {
      return;
    }
    if (Array.isArray(res.capabilities)) {
      hostCapabilities = new Set(
        res.capabilities.filter((item) => typeof item === "string" && item.length > 0),
      );
    }
    const policyKeys = [
      "paused",
      "pauseReason",
      "pauseGeneration",
      "hydrated",
      "hydrationRequired",
      "defaultPolicy",
      "defaultPolicyLockedByHuman",
      "autoGuardEnabled",
      "requireEphemeral",
      "ephemeralSupported",
      "sharedAgentSpaceCount",
      "sensitiveDomainsCount",
      "activeAgentSpaceCount",
      "revokedByPauseCount",
      "sensitiveDomains",
    ];
    let hasPolicyField = false;
    const patch = {};
    for (const key of policyKeys) {
      if (Object.prototype.hasOwnProperty.call(res, key) && res[key] !== undefined) {
        patch[key] = res[key];
        hasPolicyField = true;
      }
    }
    if (hasPolicyField) {
      lastHostPolicyState = {
        ...(lastHostPolicyState || {}),
        ...patch,
      };
    }
  }

  function maybeNotifyPolicyError(method, value) {
    if (!onPolicyError || !value || typeof value !== "object") {
      return;
    }
    const code = typeof value.error_code === "string" ? value.error_code : "";
    const msg = typeof value.error === "string" ? value.error : "";
    if (!msg) return;
    const isPauseOrHydrationBlock =
      code === "EGO_AGENT_PAUSED" ||
      (code === "EGO_POLICY_BLOCKED" && /host_policy_hydration_pending/i.test(msg));
    if (isPauseOrHydrationBlock) {
      try {
        onPolicyError({ errorCode: code, error: msg, method });
      } catch {
        // Isolate observer callback failures.
      }
    }
  }

  /** @type {((raw: string) => void) | null} */
  let cdpMessageHandler = null;
  /** @type {((message: string, errorCode: string) => void) | null} */
  let cdpErrorHandler = null;

  let nextInternalCdpId = 1;
  const INTERNAL_CDP_ID_BASE = 0x70000000;
  /** @type {Map<number, (msg: any) => void>} */
  const internalCdpHandlers = new Map();
  /** @type {Map<string, Promise<void>>} */
  const sessionSendQueues = new Map();
  /** @type {Set<string>} */
  const activeEnterSessions = new Set();
  const framePointer = createFramePointerGuard();

  function failAllPending(reason, code = "EGO_BROWSER_UNAVAILABLE") {
    framePointer.clear();
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.resolve({
        error: reason,
        error_code: code,
      });
    }
    for (const [internalId, resolveInternal] of internalCdpHandlers.entries()) {
      internalCdpHandlers.delete(internalId);
      resolveInternal({ error: { message: reason, code } });
    }
  }

  function tryHandleInternalCdpMessage(raw) {
    const attachment = raw.includes('"Target.attachedToTarget"') || raw.includes('"Target.detachedFromTarget"');
    if (internalCdpHandlers.size === 0 && !framePointer.pending && !attachment) {
      return false;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (framePointer.pending || attachment) framePointer.reply(parsed);
    if (
      parsed &&
      typeof parsed.id === "number" &&
      internalCdpHandlers.has(parsed.id)
    ) {
      const resolveInternal = internalCdpHandlers.get(parsed.id);
      internalCdpHandlers.delete(parsed.id);
      resolveInternal(parsed);
      return true;
    }
    return false;
  }

  function dispatchEvent(frame) {
    const payload =
      frame.payload && typeof frame.payload === "object" ? frame.payload : {};
    if (frame.event === IPC_EVENTS.PAUSE_STATE_CHANGED) {
      // Observe pause and resume in wire order, even in a single read.
      const { paused, pauseGeneration } = payload;
      if (onPauseState && typeof paused === "boolean" &&
          Number.isSafeInteger(pauseGeneration) && pauseGeneration >= 0) {
        try { onPauseState({ paused, pauseGeneration }); } catch { socket.destroy(); }
      }
      return;
    }
    if (frame.event === IPC_EVENTS.CDP_MESSAGE) {
      const raw = typeof payload.message === "string" ? payload.message : "";
      if (tryHandleInternalCdpMessage(raw)) {
        return;
      }
      const handler = cdpMessageHandler;
      if (typeof handler === "function") {
        queueMicrotask(() => {
          try {
            handler(raw);
          } catch {
            // Mirror native callback isolation: handler exceptions do not crash IPC.
          }
        });
      }
      return;
    }

    if (frame.event === IPC_EVENTS.CDP_ERROR) {
      const errorText =
        typeof payload.error === "string" && payload.error.length > 0
          ? payload.error
          : payload.error_code
            ? String(payload.error_code)
            : "CDP send error";
      const errorCode =
        typeof payload.error_code === "string" && payload.error_code.length > 0
          ? payload.error_code
          : "EGO_CDP_SEND_FAILED";
      const handler = cdpErrorHandler;
      if (typeof handler === "function") {
        queueMicrotask(() => {
          try {
            handler(errorText, errorCode);
          } catch {
            // Isolate callback errors.
          }
        });
      }
    }
  }

  socket.on("data", (chunk) => {
    let rawFrames;
    try {
      rawFrames = decoder.pushRaw(chunk);
    } catch (err) {
      closed = true;
      failAllPending(
        err instanceof Error ? err.message : String(err),
        "EGO_INVALID_RESULT_PAYLOAD",
      );
      socket.destroy();
      return;
    }

    for (const rawBuf of rawFrames) {
      if (rawBuf.byteLength > 0 && rawBuf[0] === FAST_TAG_CDP) {
        const raw = rawBuf.toString("utf8", 1);
        if (tryHandleInternalCdpMessage(raw)) {
          continue;
        }
        const handler = cdpMessageHandler;
        if (typeof handler === "function") {
          try {
            handler(raw);
          } catch {
            // Isolate callback error.
          }
        }
        continue;
      }

      let frame;
      try {
        frame = JSON.parse(rawBuf.toString("utf8"));
      } catch (err) {
        closed = true;
        failAllPending(
          err instanceof Error ? err.message : String(err),
          "EGO_INVALID_RESULT_PAYLOAD",
        );
        socket.destroy();
        return;
      }

      if (typeof frame.event === "string") {
        dispatchEvent(frame);
        continue;
      }

      if (Object.prototype.hasOwnProperty.call(frame, "id")) {
        const entry = pending.get(frame.id);
        if (!entry) continue;
        pending.delete(frame.id);

        if (typeof frame.error === "string" && frame.error.length > 0) {
          entry.resolve({
            error: frame.error,
            error_code:
              typeof frame.error_code === "string" && frame.error_code.length > 0
                ? frame.error_code
                : "EGO_OPERATION_FAILED",
          });
        } else {
          entry.resolve(frame.result);
        }
      }
    }
  });

  socket.on("error", (err) => {
    closed = true;
    failAllPending(err.message || "IPC socket error", "EGO_BROWSER_UNAVAILABLE");
  });

  socket.on("close", () => {
    closed = true;
    failAllPending("IPC connection closed", "EGO_BROWSER_UNAVAILABLE");
    try { options?.onDisconnect?.(); } catch { /* callback isolation */ }
  });

  function sendRawFrame(obj) {
    if (closed || socket.destroyed) {
      return false;
    }
    const frame = encodeFrame(obj);
    socket.write(frame);
    return true;
  }

  /**
   * Sends a JSON-RPC request frame. Always resolves `{ error, error_code }` on failure
   * unless `rejectOnError` is true (used by `snapshot()`).
   */
  function callRpc(
    method,
    params = {},
    { rejectOnError = false, includeSelectedSpace = true } = {},
  ) {
    if (closed || socket.destroyed) {
      const errObj = {
        error: "Browser IPC channel is unavailable",
        error_code: "EGO_BROWSER_UNAVAILABLE",
      };
      return rejectOnError
        ? Promise.reject(taggedError(errObj.error, errObj.error_code))
        : Promise.resolve(errObj);
    }

    const id = nextId++;
    const payloadParams =
      includeSelectedSpace &&
      selectedTaskSpaceId !== null &&
      params.taskSpaceId === undefined
        ? { ...params, taskSpaceId: selectedTaskSpaceId }
        : params;

    return new Promise((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => {
          maybeNotifyPolicyError(method, value);
          updateFromHostResponse(value);
          if (
            rejectOnError &&
            value !== null &&
            typeof value === "object" &&
            typeof value.error === "string"
          ) {
            reject(
              taggedError(
                value.error,
                value.error_code || "EGO_SNAPSHOT_FAILED",
              ),
            );
            return;
          }
          resolve(value);
        },
      });

      const ok = sendRawFrame({ id, method, params: payloadParams });
      if (!ok) {
        pending.delete(id);
        const errObj = {
          error: "Browser IPC channel is unavailable",
          error_code: "EGO_BROWSER_UNAVAILABLE",
        };
        if (rejectOnError) {
          reject(taggedError(errObj.error, errObj.error_code));
        } else {
          resolve(errObj);
        }
      }
    });
  }

  const ego = {
    hello(...args) {
      assertExactArgs(args, 0, 1, "hello");
      const [options] = args;
      const params = {};
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalString(options.agentId, "options.agentId");
        assertOptionalString(options.agentLabel, "options.agentLabel");
        assertOptionalString(options.humanToken, "options.humanToken");
        if (
          options.role !== undefined &&
          options.role !== "agent" &&
          options.role !== "human"
        ) {
          throw invalidArgError('options.role must be "agent" or "human"');
        }
        if (options.agentId !== undefined && options.agentId.trim().length > 0) {
          params.agentId = options.agentId.trim();
        }
        if (
          options.agentLabel !== undefined &&
          options.agentLabel.trim().length > 0
        ) {
          params.agentLabel = options.agentLabel.trim();
        }
        if (options.role !== undefined) {
          params.role = options.role;
        }
        if (params.role === "human" && onPauseState) params.watchPause = true;
        if (options.humanToken !== undefined && options.humanToken.length > 0) {
          params.humanToken = options.humanToken;
        }
      }
      return callRpc("hello", params, { includeSelectedSpace: false });
    },

    getBrowserVersion(...args) {
      assertExactArgs(args, 0, 0, "getBrowserVersion");
      return callRpc("getBrowserVersion", {}, { includeSelectedSpace: false });
    },

    listProfiles(...args) {
      assertExactArgs(args, 0, 0, "listProfiles");
      return callRpc("listProfiles", {}, { includeSelectedSpace: false });
    },

    listTaskSpaces(...args) {
      assertExactArgs(args, 0, 0, "listTaskSpaces");
      return callRpc("listTaskSpaces", {}, { includeSelectedSpace: false });
    },

    createTaskSpace(...args) {
      assertExactArgs(args, 1, 2, "createTaskSpace");
      const [name, profileOrOptions] = args;
      assertNonEmptyString(name, "name");
      const params = { name };
      if (profileOrOptions !== undefined) {
        if (typeof profileOrOptions === "string") {
          const normalizedProfileId = profileOrOptions.trim();
          if (normalizedProfileId.length > 0) {
            params.profileId = normalizedProfileId;
          }
        } else if (
          profileOrOptions !== null &&
          typeof profileOrOptions === "object" &&
          !Array.isArray(profileOrOptions)
        ) {
          assertOptionalString(profileOrOptions.profileId, "options.profileId");
          if (
            typeof profileOrOptions.profileId === "string" &&
            profileOrOptions.profileId.trim().length > 0
          ) {
            params.profileId = profileOrOptions.profileId.trim();
          }
          if (profileOrOptions.isolation !== undefined) {
            if (
              profileOrOptions.isolation !== "shared" &&
              profileOrOptions.isolation !== "ephemeral"
            ) {
              throw invalidArgError(
                'options.isolation must be "shared" or "ephemeral"',
              );
            }
            params.isolation = profileOrOptions.isolation;
          }
          if (profileOrOptions.windowMode !== undefined) {
            if (
              profileOrOptions.windowMode !== "window" &&
              profileOrOptions.windowMode !== "tabGroup"
            ) {
              throw invalidArgError(
                'options.windowMode must be "window" or "tabGroup"',
              );
            }
            params.windowMode = profileOrOptions.windowMode;
          }
        } else {
          throw invalidArgError(
            "profileId must be a string or plain options object when provided",
          );
        }
      }
      return callRpc("createTaskSpace", params, {
        includeSelectedSpace: false,
      }).then((res) => {
        if (res && typeof res === "object" && typeof res.id === "number") {
          selectedTaskSpaceId = res.id;
        }
        return res;
      });
    },

    claimTaskSpace(...args) {
      assertExactArgs(args, 1, 2, "claimTaskSpace");
      const [idOrTaskId, name] = args;
      assertOptionalString(name, "name");
      const params = {};
      if (typeof idOrTaskId === "number") {
        if (!Number.isSafeInteger(idOrTaskId) || idOrTaskId <= 0) {
          throw invalidArgError("taskSpaceId must be a positive safe integer");
        }
        params.id = idOrTaskId;
      } else {
        assertNonEmptyString(idOrTaskId, "taskId");
        params.taskId = idOrTaskId;
      }
      if (name !== undefined && name.length > 0) {
        params.name = name;
      }
      return callRpc("claimTaskSpace", params, {
        includeSelectedSpace: false,
      }).then((res) => {
        if (res && typeof res === "object" && typeof res.id === "number") {
          selectedTaskSpaceId = res.id;
        }
        return res;
      });
    },

    useTaskSpace(...args) {
      assertExactArgs(args, 1, 1, "useTaskSpace");
      const [id] = args;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
        throw invalidArgError("taskSpaceId must be a positive safe integer");
      }
      selectedTaskSpaceId = id;
      if (!closed && !socket.destroyed && socket.writable) {
        const reqId = nextId++;
        pending.set(reqId, {
          resolve(value) {
            if (
              value &&
              typeof value === "object" &&
              typeof value.error === "string"
            ) {
              // Keep backwards compatibility with older hosts / M1 standalone server
              // that do not implement the optional selectTaskSpace RPC.
              if (isUnknownMethodError(value)) {
                return;
              }
              maybeNotifyPolicyError("selectTaskSpace", value);
              if (selectedTaskSpaceId === id) {
                selectedTaskSpaceId = null;
              }
              if (typeof cdpErrorHandler === "function") {
                queueMicrotask(() => {
                  try {
                    cdpErrorHandler(
                      value.error,
                      value.error_code || "EGO_TASK_SPACE_NOT_FOUND",
                    );
                  } catch {
                    // Isolate callback error.
                  }
                });
              }
            }
          },
        });
        const ok = sendRawFrame({
          id: reqId,
          method: "selectTaskSpace",
          params: { taskSpaceId: id, id },
        });
        if (!ok) {
          pending.delete(reqId);
        }
      }
      return id;
    },

    closeTaskSpace(...args) {
      assertExactArgs(args, 0, 0, "closeTaskSpace");
      const targetId = selectedTaskSpaceId;
      return callRpc("closeTaskSpace", { taskSpaceId: targetId }).then((res) => {
        if (typeof res === "string" || (res && !res.error)) {
          if (selectedTaskSpaceId === targetId) {
            selectedTaskSpaceId = null;
          }
        }
        return res;
      });
    },

    completeTaskSpace(...args) {
      assertExactArgs(args, 0, 1, "completeTaskSpace");
      const [summary] = args;
      assertOptionalString(summary, "summary");
      return callRpc("completeTaskSpace", summary !== undefined ? { summary } : {});
    },

    handOffTaskSpace(...args) {
      assertExactArgs(args, 0, 2, "handOffTaskSpace");
      const [reason, detail] = args;
      assertOptionalString(reason, "reason");
      assertOptionalString(detail, "detail");
      const params = {};
      if (reason !== undefined && reason.length > 0) {
        params.reason = reason;
      }
      if (detail !== undefined) {
        params.detail = detail;
      }
      return callRpc("handOffTaskSpace", params);
    },

    takeOverTaskSpace(...args) {
      assertExactArgs(args, 0, 0, "takeOverTaskSpace");
      return callRpc("takeOverTaskSpace", {});
    },

    revokeSpace(...args) {
      assertExactArgs(args, 0, 1, "revokeSpace");
      const [arg0] = args;
      const params = {};
      if (typeof arg0 === "number") {
        assertOptionalPositiveSafeInt(arg0, "taskSpaceId");
        params.taskSpaceId = arg0;
      } else if (arg0 !== undefined) {
        assertPlainObject(arg0, "options");
        assertOptionalPositiveSafeInt(arg0.taskSpaceId, "options.taskSpaceId");
        assertOptionalBoolean(arg0.all, "options.all");
        assertOptionalString(arg0.reason, "options.reason");
        if (arg0.taskSpaceId !== undefined) {
          params.taskSpaceId = arg0.taskSpaceId;
        }
        if (arg0.all !== undefined) {
          params.all = arg0.all;
        }
        if (arg0.reason !== undefined && arg0.reason.length > 0) {
          params.reason = arg0.reason;
        }
      }
      return callRpc("revokeSpace", params, {
        includeSelectedSpace: params.all !== true,
      });
    },

    setDefaultPolicy(...args) {
      assertExactArgs(args, 1, 1, "setDefaultPolicy");
      const [modeOrOptions] = args;
      let policyMode;
      if (typeof modeOrOptions === "string") {
        policyMode = modeOrOptions;
      } else {
        assertPlainObject(modeOrOptions, "options");
        policyMode = modeOrOptions.policyMode;
      }
      if (policyMode !== "full" && policyMode !== "guarded") {
        throw invalidArgError('policyMode must be "full" or "guarded"');
      }
      return callRpc(
        "setDefaultPolicy",
        { policyMode },
        { includeSelectedSpace: false },
      );
    },

    getHostPolicyState(...args) {
      assertExactArgs(args, 0, 0, "getHostPolicyState");
      return callRpc("getHostPolicyState", {}, { includeSelectedSpace: false });
    },

    setPauseState(...args) {
      assertExactArgs(args, 1, 1, "setPauseState");
      const [pausedOrOptions] = args;
      const params = {};
      if (typeof pausedOrOptions === "boolean") {
        params.paused = pausedOrOptions;
      } else {
        assertPlainObject(pausedOrOptions, "options");
        if (typeof pausedOrOptions.paused !== "boolean") {
          throw invalidArgError("options.paused must be a boolean");
        }
        params.paused = pausedOrOptions.paused;
        assertOptionalString(pausedOrOptions.reason, "options.reason");
        if (
          typeof pausedOrOptions.reason === "string" &&
          pausedOrOptions.reason.trim().length > 0
        ) {
          params.reason = pausedOrOptions.reason.trim();
        }
      }
      return callRpc("setPauseState", params, { includeSelectedSpace: false });
    },

    setAutoGuardPolicy(...args) {
      assertExactArgs(args, 1, 1, "setAutoGuardPolicy");
      const [policyOptions] = args;
      assertPlainObject(policyOptions, "options");
      assertOptionalBoolean(
        policyOptions.autoGuardEnabled,
        "options.autoGuardEnabled",
      );
      assertOptionalBoolean(
        policyOptions.requireEphemeral,
        "options.requireEphemeral",
      );
      assertOptionalStringArray(
        policyOptions.sensitiveDomains,
        "options.sensitiveDomains",
      );
      const params = {};
      if (policyOptions.autoGuardEnabled !== undefined) {
        params.autoGuardEnabled = policyOptions.autoGuardEnabled;
      }
      if (policyOptions.requireEphemeral !== undefined) {
        params.requireEphemeral = policyOptions.requireEphemeral;
      }
      if (policyOptions.sensitiveDomains !== undefined) {
        params.sensitiveDomains = policyOptions.sensitiveDomains.map((d) =>
          d.trim().toLowerCase(),
        );
      }
      return callRpc("setAutoGuardPolicy", params, {
        includeSelectedSpace: false,
      });
    },

    hydratePolicyState(...args) {
      assertExactArgs(args, 1, 1, "hydratePolicyState");
      const [policyOptions] = args;
      assertPlainObject(policyOptions, "options");
      assertOptionalBoolean(policyOptions.paused, "options.paused");
      assertOptionalString(policyOptions.pauseReason, "options.pauseReason");
      if (
        policyOptions.defaultPolicy !== undefined &&
        policyOptions.defaultPolicy !== "full" &&
        policyOptions.defaultPolicy !== "guarded"
      ) {
        throw invalidArgError('options.defaultPolicy must be "full" or "guarded"');
      }
      assertOptionalBoolean(
        policyOptions.autoGuardEnabled,
        "options.autoGuardEnabled",
      );
      assertOptionalBoolean(
        policyOptions.requireEphemeral,
        "options.requireEphemeral",
      );
      assertOptionalStringArray(
        policyOptions.sensitiveDomains,
        "options.sensitiveDomains",
      );
      const params = {};
      if (policyOptions.paused !== undefined) {
        params.paused = policyOptions.paused;
      }
      if (
        typeof policyOptions.pauseReason === "string" &&
        policyOptions.pauseReason.trim().length > 0
      ) {
        params.pauseReason = policyOptions.pauseReason.trim();
      }
      if (policyOptions.defaultPolicy !== undefined) {
        params.defaultPolicy = policyOptions.defaultPolicy;
      }
      if (policyOptions.autoGuardEnabled !== undefined) {
        params.autoGuardEnabled = policyOptions.autoGuardEnabled;
      }
      if (policyOptions.requireEphemeral !== undefined) {
        params.requireEphemeral = policyOptions.requireEphemeral;
      }
      if (policyOptions.sensitiveDomains !== undefined) {
        params.sensitiveDomains = policyOptions.sensitiveDomains.map((d) =>
          d.trim().toLowerCase(),
        );
      }
      return callRpc("hydratePolicyState", params, {
        includeSelectedSpace: false,
      });
    },

    openUserWindow(...args) {
      assertExactArgs(args, 0, 1, "openUserWindow");
      const [options] = args;
      const params = {};
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalString(options.url, "options.url");
        assertOptionalString(options.profileId, "options.profileId");
        if (typeof options.url === "string" && options.url.trim().length > 0) {
          params.url = options.url.trim();
        }
        if (
          typeof options.profileId === "string" &&
          options.profileId.trim().length > 0
        ) {
          params.profileId = options.profileId.trim();
        }
      }
      return callRpc("openUserWindow", params, {
        includeSelectedSpace: false,
      });
    },

    setAgentTaskState(...args) {
      assertExactArgs(args, 1, 1, "setAgentTaskState");
      const [stateOrActive] = args;
      if (typeof stateOrActive === "string") {
        return callRpc("setAgentTaskState", {
          state: stateOrActive,
          active: stateOrActive.length > 0,
        });
      }
      if (typeof stateOrActive === "boolean") {
        return callRpc("setAgentTaskState", { active: stateOrActive });
      }
      throw invalidArgError("state must be a string or boolean");
    },

    createTab(...args) {
      assertExactArgs(args, 0, 1, "createTab");
      const [url] = args;
      assertOptionalString(url, "url");
      return callRpc("createTab", url !== undefined ? { url } : {});
    },

    listTabs(...args) {
      assertExactArgs(args, 0, 0, "listTabs");
      return callRpc("listTabs", {});
    },

    snapshot(...args) {
      assertExactArgs(args, 0, 1, "snapshot");
      const [options] = args;
      if (options !== undefined) {
        assertPlainObject(options, "options");
        if (
          options.maxDepth !== undefined &&
          (typeof options.maxDepth !== "number" ||
            !Number.isInteger(options.maxDepth) ||
            options.maxDepth < 0)
        ) {
          throw invalidArgError("options.maxDepth must be a non-negative integer");
        }
        if (
          options.maxChars !== undefined &&
          (typeof options.maxChars !== "number" ||
            !Number.isInteger(options.maxChars) ||
            options.maxChars <= 0)
        ) {
          throw invalidArgError("options.maxChars must be a positive integer");
        }
        assertOptionalBoolean(options.interactiveOnly, "options.interactiveOnly");
        assertOptionalBoolean(options.diff, "options.diff");
        assertOptionalBoolean(options.includeRefs, "options.includeRefs");
        if (options.targetId !== undefined) {
          assertNonEmptyString(options.targetId, "options.targetId");
        }
        assertOptionalPositiveSafeInt(options.taskSpaceId, "options.taskSpaceId");
      }
      const baseParams = options ? { options } : {};
      if (options?.taskSpaceId !== undefined) baseParams.taskSpaceId = options.taskSpaceId;
      const ctx = pageDeltaStore.getStore();
      if (
        ctx?.active !== true ||
        !nativePageDeltaSupported ||
        options?.maxResultLength !== undefined ||
        options?.diff === true ||
        options?.pageDelta !== undefined ||
        options?.resetBaseline !== undefined
      ) {
        return callRpc("snapshot", baseParams, { rejectOnError: true });
      }
      const effectiveSpaceId =
        options?.taskSpaceId !== undefined ? options.taskSpaceId : selectedTaskSpaceId;
      const resolvedTargetId =
        options?.targetId !== undefined
          ? options.targetId
          : typeof ctx.page.targetId === "string" && ctx.page.targetId
            ? ctx.page.targetId
            : null;
      if (
        resolvedTargetId === null ||
        (ctx.initialTargetId !== null && resolvedTargetId !== ctx.initialTargetId) ||
        (options?.targetId !== undefined && ctx.page.targetId && options.targetId !== ctx.page.targetId) ||
        (ctx.activatedTargetId !== null && ctx.activatedTargetId !== resolvedTargetId) ||
        (ctx.spaceId !== null && effectiveSpaceId !== ctx.spaceId)
      ) {
        return callRpc("snapshot", baseParams, { rejectOnError: true });
      }
      ctx.initialTargetId = resolvedTargetId;
      const resetBaseline = ctx.captureCount > 0 || ctx.resetBaseline;
      ctx.captureCount += 1;
      const deltaParams = {
        options: {
          ...(options || {}),
          diff: true,
          includeRefs: true,
          pageDelta: true,
          targetId: resolvedTargetId,
          ...(resetBaseline ? { resetBaseline: true } : {}),
        },
        ...(ctx.spaceId !== null
          ? { taskSpaceId: ctx.spaceId }
          : options?.taskSpaceId !== undefined
            ? { taskSpaceId: options.taskSpaceId }
            : {}),
      };
      return callRpc("snapshot", deltaParams, { rejectOnError: true }).then(
        (res) => {
          if (!res || typeof res !== "object" || res.pageDelta !== true) {
            nativePageDeltaSupported = false;
            if (res && typeof res === "object" && (res.full === false || res.unchanged === true)) {
              ctx.needsFallback = true;
            }
            return res;
          }
          if (
            res.full === false &&
            res.unchanged === false &&
            typeof res.content === "string" &&
            COMPACT_DIFF_HEADER_RE.test(res.content)
          ) {
            return {
              ...res,
              content: stripDeletedLineRefMetadata(res.content),
              ...(Array.isArray(res.changedLines)
                ? { changedLines: res.changedLines.map(stripDeletedDiffLine) }
                : {}),
            };
          }
          return res;
        },
        (err) => {
          if (isUnsupportedDeltaOptionError(err)) {
            nativePageDeltaSupported = false;
            return callRpc("snapshot", baseParams, { rejectOnError: true });
          }
          throw err;
        },
      );
    },

    snapshotDiff(...args) {
      assertExactArgs(args, 0, 1, "snapshotDiff");
      const [options] = args;
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalBoolean(options.includeRefs, "options.includeRefs");
      }
      return ego.snapshot({ ...(options || {}), diff: true });
    },

    setSpacePolicy(...args) {
      assertExactArgs(args, 1, 2, "setSpacePolicy");
      const [modeOrOptions, extraOptions] = args;
      let params;
      if (typeof modeOrOptions === "string") {
        if (extraOptions !== undefined) {
          assertPlainObject(extraOptions, "options");
        }
        params = { ...(extraOptions || {}), policyMode: modeOrOptions };
      } else {
        assertExactArgs(args, 1, 1, "setSpacePolicy");
        assertPlainObject(modeOrOptions, "options");
        params = { ...modeOrOptions };
      }
      if (params.policyMode !== undefined) {
        if (params.policyMode !== "full" && params.policyMode !== "guarded") {
          throw invalidArgError('policyMode must be "full" or "guarded"');
        }
      }
      assertOptionalPositiveSafeInt(params.taskSpaceId, "taskSpaceId");
      assertOptionalBoolean(params.allowRuntimeEvaluate, "allowRuntimeEvaluate");
      assertOptionalBoolean(params.allowCookieReads, "allowCookieReads");
      assertOptionalBoolean(params.allowChromeSettings, "allowChromeSettings");
      assertOptionalBoolean(
        params.allowExternalDownloads,
        "allowExternalDownloads",
      );
      return callRpc("setSpacePolicy", params);
    },

    enableNetworkCapture(...args) {
      assertExactArgs(args, 0, 1, "enableNetworkCapture");
      const [options] = args;
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalPositiveSafeInt(options.taskSpaceId, "taskSpaceId");
        assertOptionalBoolean(options.enabled, "enabled");
        assertOptionalString(options.urlPattern, "urlPattern");
        assertOptionalBoolean(options.includeBody, "includeBody");
        if (options.statusCodes !== undefined) {
          if (
            !Array.isArray(options.statusCodes) ||
            options.statusCodes.some((c) => !Number.isInteger(c))
          ) {
            throw invalidArgError("statusCodes must be an array of integers");
          }
        }
        if (
          options.statusMin !== undefined &&
          !Number.isInteger(options.statusMin)
        ) {
          throw invalidArgError("statusMin must be an integer");
        }
        if (
          options.statusMax !== undefined &&
          !Number.isInteger(options.statusMax)
        ) {
          throw invalidArgError("statusMax must be an integer");
        }
        assertOptionalPositiveSafeInt(options.maxBodyBytes, "maxBodyBytes");
      }
      return callRpc("enableNetworkCapture", options ? { ...options } : {});
    },

    getNetworkCaptures(...args) {
      assertExactArgs(args, 0, 1, "getNetworkCaptures");
      const [options] = args;
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalPositiveSafeInt(options.taskSpaceId, "taskSpaceId");
        assertOptionalString(options.urlPattern, "urlPattern");
        assertOptionalString(options.method, "method");
        assertOptionalString(options.bodyContains, "bodyContains");
        assertOptionalBoolean(options.hasBody, "hasBody");
        assertOptionalBoolean(options.clear, "clear");
        if (options.status !== undefined && !Number.isInteger(options.status)) {
          throw invalidArgError("status must be an integer");
        }
        if (
          options.statusMin !== undefined &&
          !Number.isInteger(options.statusMin)
        ) {
          throw invalidArgError("statusMin must be an integer");
        }
        if (
          options.statusMax !== undefined &&
          !Number.isInteger(options.statusMax)
        ) {
          throw invalidArgError("statusMax must be an integer");
        }
      }
      return callRpc("getNetworkCaptures", options ? { ...options } : {});
    },

    clearNetworkCaptures(...args) {
      assertExactArgs(args, 0, 1, "clearNetworkCaptures");
      const [options] = args;
      if (options !== undefined) {
        assertPlainObject(options, "options");
        assertOptionalPositiveSafeInt(options.taskSpaceId, "taskSpaceId");
      }
      return callRpc("clearNetworkCaptures", options ? { ...options } : {});
    },

    animationHighlightMouseToPosition(...args) {
      assertExactArgs(args, 2, 2, "animationHighlightMouseToPosition");
      const [x, y] = args;
      if (
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        typeof y !== "number" ||
        !Number.isFinite(y)
      ) {
        throw invalidArgError("x and y must be finite numbers");
      }
      return callRpc("animationHighlightMouseToPosition", { x, y });
    },

    sendCDPMessage(...args) {
      assertExactArgs(args, 1, 1, "sendCDPMessage");
      const [message] = args;
      assertNonEmptyString(message, "message");

      if (closed || socket.destroyed || !socket.writable) {
        throw unavailableCdpError();
      }

      const writeRaw = (rawPayload) => {
        if (closed || socket.destroyed || !socket.writable) {
          return;
        }
        socket.write(encodeTaggedFrame(FAST_TAG_CDP, rawPayload));
      };

      const callInternalCdp = (sessionId, method, params, timeoutMs = 150) => {
        if (closed || socket.destroyed || !socket.writable) {
          return Promise.resolve(null);
        }
        const internalId = INTERNAL_CDP_ID_BASE + nextInternalCdpId++;
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            internalCdpHandlers.delete(internalId);
            resolve(null);
          }, timeoutMs);
          internalCdpHandlers.set(internalId, (reply) => {
            clearTimeout(timer);
            resolve(reply);
          });
          const payload = sessionId
            ? { id: internalId, sessionId, method, params }
            : { id: internalId, method, params };
          try {
            writeRaw(JSON.stringify(payload));
          } catch {
            clearTimeout(timer);
            internalCdpHandlers.delete(internalId);
            resolve(null);
          }
        });
      };

      const enqueueSessionTask = (sessionId, fn) => {
        const prev = sessionSendQueues.get(sessionId) || Promise.resolve();
        const next = prev
          .then(fn)
          .catch(() => {})
          .finally(() => {
            if (sessionSendQueues.get(sessionId) === next) {
              sessionSendQueues.delete(sessionId);
            }
          });
        sessionSendQueues.set(sessionId, next);
      };

      const recordActivatedTarget = (msg) => {
        const ctx = pageDeltaStore.getStore();
        if (
          ctx?.active === true &&
          msg?.method === "Target.activateTarget" &&
          typeof msg.params?.targetId === "string" &&
          msg.params.targetId
        ) {
          ctx.activatedTargetId = msg.params.targetId;
        }
      };

      const trackFrame = message.includes('"DOM.getFrameOwner"') ||
        (framePointer.active && /"(?:DOM\.(?:resolveNode|getBoxModel)|Runtime\.releaseObject|Page\.(?:navigate|reload))"/.test(message));
      if (!message.includes('"Input.') && sessionSendQueues.size === 0 && !trackFrame) {
        if (message.includes('"Target.activateTarget"')) {
          try {
            recordActivatedTarget(JSON.parse(message));
          } catch {
            // Preserve raw pass-through behavior.
          }
        }
        try {
          writeRaw(message);
          return;
        } catch (err) {
          throw unavailableCdpError(
            err instanceof Error ? err.message : "CDP channel is unavailable",
          );
        }
      }

      let parsedMsg = null;
      try {
        parsedMsg = JSON.parse(message);
      } catch {
        parsedMsg = null;
      }

      const sessionId =
        parsedMsg && typeof parsedMsg.sessionId === "string"
          ? parsedMsg.sessionId
          : "";

      const space = selectedTaskSpaceId;
      const frameStep = framePointer.request(parsedMsg, space);
      const processParsedMessage = async () => {
        if (!parsedMsg || typeof parsedMsg !== "object") {
          writeRaw(message);
          return;
        }

        if (frameStep) {
          let problem;
          try {
            problem = await prepareFramePointer(frameStep, sessionId, callInternalCdp);
          } catch {
            problem = "frame check failed";
          }
          if (space !== selectedTaskSpaceId) problem = "task selection changed";
          if (problem) {
            if (parsedMsg.id !== undefined && cdpMessageHandler) {
              cdpMessageHandler(JSON.stringify({
                id: parsedMsg.id, sessionId,
                error: { code: -32000, message: "Frame action stopped before press: " + problem },
              }));
            }
            return;
          }
        }

        // Text insertion (including a literal line break) never implies an
        // Enter key gesture. Chromium owns ordinary form and editor behavior.
        if (
          parsedMsg.method === "Input.dispatchKeyEvent" &&
          sessionId &&
          parsedMsg.params?.key === "Enter" &&
          (parsedMsg.params?.modifiers ?? 0) === 0
        ) {
          if (parsedMsg.params.type === "keyDown") {
            const probeReply = await callInternalCdp(
              sessionId,
              "Runtime.evaluate",
              {
                expression: `(() => {
                  const STATE_SYM = Symbol.for("myEgo.enterState");
                  try { globalThis[STATE_SYM]?.cleanup?.(); } catch {}
                  let el = document.activeElement;
                  while (el && el.shadowRoot && el.shadowRoot.activeElement) {
                    el = el.shadowRoot.activeElement;
                  }
                  if (!el) return { kind: "other" };
                  const tag = (el.tagName || "").toUpperCase();
                  const form = el.form;
                  const isSearchTextarea = tag === "TEXTAREA" && form && (
                    (el.getAttribute("enterkeyhint") || "").toLowerCase() === "search" ||
                    (el.getAttribute("role") || "").toLowerCase() === "searchbox" ||
                    (form.getAttribute("role") || "").toLowerCase() === "search" ||
                    (el.id === "sb_form_q" && form.id === "sb_form")
                  );
                  if (!isSearchTextarea || el.disabled || el.readOnly || form.method !== "get" ||
                      !/^https?:$/.test(location.protocol) || new URL(form.action).origin !== location.origin) {
                    return { kind: "other" };
                  }
                  const perfCountBefore =
                    typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
                      ? performance.getEntriesByType("resource").length
                      : 0;
                  const state = {
                    target: el,
                    form,
                    action: form.action,
                    value: el.value,
                    down: null,
                    up: null,
                    defaultPrevented: false,
                    submitted: false,
                    navigating: false,
                    networkInflight: false,
                    perfCountBefore,
                    startUrl: location.href,
                    cleanup: null,
                  };
                  Object.defineProperty(globalThis, STATE_SYM, {
                    value: state,
                    configurable: true,
                    writable: true,
                    enumerable: false,
                  });
                  const onWinKeyDownCapture = (ev) => {
                    if (ev.key === "Enter" && ev.composedPath()[0] === el) state.down = ev;
                    if (ev.key === "Enter" && ev.defaultPrevented) state.defaultPrevented = true;
                  };
                  const onWinKeyUpCapture = (ev) => {
                    if (ev.key === "Enter" && ev.composedPath()[0] === el) state.up = ev;
                  };
                  const onWinKeyDownBubble = (ev) => {
                    if (ev.key === "Enter" && ev.defaultPrevented) state.defaultPrevented = true;
                  };
                  const onElKeyDown = (ev) => {
                    if (ev.key === "Enter" && ev.defaultPrevented) state.defaultPrevented = true;
                  };
                  const onSubmitCapture = () => { state.submitted = true; };
                  const onNavEvent = () => { state.navigating = true; };
                  window.addEventListener("keydown", onWinKeyDownCapture, { capture: true });
                  window.addEventListener("keyup", onWinKeyUpCapture, { capture: true });
                  window.addEventListener("keydown", onWinKeyDownBubble, { capture: false });
                  el.addEventListener("keydown", onElKeyDown, { capture: false });
                  window.addEventListener("submit", onSubmitCapture, { capture: true });
                  if (form) form.addEventListener("submit", onSubmitCapture, { capture: true });
                  window.addEventListener("beforeunload", onNavEvent, { capture: true });
                  window.addEventListener("pagehide", onNavEvent, { capture: true });
                  window.addEventListener("hashchange", onNavEvent, { capture: true });
                  window.addEventListener("popstate", onNavEvent, { capture: true });

                  const origFetch = typeof window.fetch === "function" ? window.fetch : null;
                  const wrappedFetch = origFetch
                    ? function (...fetchArgs) {
                        state.networkInflight = true;
                        return origFetch.apply(this, fetchArgs);
                      }
                    : null;
                  if (wrappedFetch) {
                    try { window.fetch = wrappedFetch; } catch {}
                  }
                  const origXhrSend = typeof XMLHttpRequest !== "undefined" ? XMLHttpRequest.prototype.send : null;
                  const wrappedXhrSend = origXhrSend
                    ? function (...xhrArgs) {
                        state.networkInflight = true;
                        return origXhrSend.apply(this, xhrArgs);
                      }
                    : null;
                  if (wrappedXhrSend) {
                    try { XMLHttpRequest.prototype.send = wrappedXhrSend; } catch {}
                  }
                  const origBeacon = typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
                    ? navigator.sendBeacon
                    : null;
                  const wrappedBeacon = origBeacon
                    ? function (...bArgs) {
                        state.networkInflight = true;
                        return origBeacon.apply(this, bArgs);
                      }
                    : null;
                  if (wrappedBeacon) {
                    try { navigator.sendBeacon = wrappedBeacon; } catch {}
                  }
                  const origPushState = typeof history !== "undefined" && typeof history.pushState === "function"
                    ? history.pushState
                    : null;
                  const wrappedPushState = origPushState
                    ? function (...hArgs) {
                        state.navigating = true;
                        return origPushState.apply(this, hArgs);
                      }
                    : null;
                  if (wrappedPushState) {
                    try { history.pushState = wrappedPushState; } catch {}
                  }
                  const origReplaceState = typeof history !== "undefined" && typeof history.replaceState === "function"
                    ? history.replaceState
                    : null;
                  const wrappedReplaceState = origReplaceState
                    ? function (...hArgs) {
                        state.navigating = true;
                        return origReplaceState.apply(this, hArgs);
                      }
                    : null;
                  if (wrappedReplaceState) {
                    try { history.replaceState = wrappedReplaceState; } catch {}
                  }

                  const expiry = setTimeout(() => {
                    if (globalThis[STATE_SYM] === state) {
                      state.cleanup();
                      delete globalThis[STATE_SYM];
                    }
                  }, 5000);
                  state.cleanup = () => {
                    clearTimeout(expiry);
                    window.removeEventListener("keydown", onWinKeyDownCapture, { capture: true });
                    window.removeEventListener("keyup", onWinKeyUpCapture, { capture: true });
                    window.removeEventListener("keydown", onWinKeyDownBubble, { capture: false });
                    el.removeEventListener("keydown", onElKeyDown, { capture: false });
                    window.removeEventListener("submit", onSubmitCapture, { capture: true });
                    if (form) form.removeEventListener("submit", onSubmitCapture, { capture: true });
                    window.removeEventListener("beforeunload", onNavEvent, { capture: true });
                    window.removeEventListener("pagehide", onNavEvent, { capture: true });
                    window.removeEventListener("hashchange", onNavEvent, { capture: true });
                    window.removeEventListener("popstate", onNavEvent, { capture: true });
                    if (wrappedFetch && window.fetch === wrappedFetch) {
                      try { window.fetch = origFetch; } catch {}
                    }
                    if (wrappedXhrSend && XMLHttpRequest.prototype.send === wrappedXhrSend) {
                      try { XMLHttpRequest.prototype.send = origXhrSend; } catch {}
                    }
                    if (wrappedBeacon && navigator.sendBeacon === wrappedBeacon) {
                      try { navigator.sendBeacon = origBeacon; } catch {}
                    }
                    if (wrappedPushState && history.pushState === wrappedPushState) {
                      try { history.pushState = origPushState; } catch {}
                    }
                    if (wrappedReplaceState && history.replaceState === wrappedReplaceState) {
                      try { history.replaceState = origReplaceState; } catch {}
                    }
                  };
                  return { kind: "search_textarea" };
                })()`,
                returnByValue: true,
                awaitPromise: false,
              },
            );
            const kind = probeReply?.result?.result?.value?.kind;
            if (kind === "search_textarea") {
              activeEnterSessions.add(sessionId);
              const cleanParams = { ...parsedMsg.params };
              delete cleanParams.text;
              delete cleanParams.unmodifiedText;
              cleanParams.type = "rawKeyDown";
              cleanParams.key = "Enter";
              cleanParams.code = "Enter";
              cleanParams.windowsVirtualKeyCode = 13;
              writeRaw(JSON.stringify({ ...parsedMsg, params: cleanParams }));
              return;
            }
            activeEnterSessions.delete(sessionId);
            writeRaw(message);
            return;
          }

          if (parsedMsg.params.type === "keyUp" && activeEnterSessions.has(sessionId)) {
            activeEnterSessions.delete(sessionId);
            const keyUpReply = await callInternalCdp(
              sessionId,
              "Input.dispatchKeyEvent",
              parsedMsg.params,
              1000,
            );
            await callInternalCdp(sessionId, "Runtime.evaluate", {
              expression: `(() => {
                const STATE_SYM = Symbol.for("myEgo.enterState");
                const state = globalThis[STATE_SYM];
                try { delete globalThis[STATE_SYM]; } catch {}
                if (!state) return { fallback: false };
                try { state.cleanup?.(); } catch {}
                const el = state.target;
                if (!state.down || !state.up || state.down.defaultPrevented || state.up.defaultPrevented ||
                    state.down.isComposing || state.down.repeat || !el?.isConnected || el.disabled || el.readOnly ||
                    el.value !== state.value || el.form !== state.form || state.form.method !== "get" ||
                    state.form.action !== state.action || typeof state.form.requestSubmit !== "function") {
                  return { fallback: false, suppressed: true };
                }
                const perfCountNow =
                  typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
                    ? performance.getEntriesByType("resource").length
                    : 0;
                const inflightSuppressed =
                  state.navigating ||
                  state.networkInflight ||
                  location.href !== state.startUrl ||
                  perfCountNow > state.perfCountBefore;
                if (state.form && !state.defaultPrevented && !state.submitted && !inflightSuppressed) {
                  state.form.requestSubmit();
                  return { fallback: true };
                }
                return { fallback: false, suppressed: inflightSuppressed || state.defaultPrevented || state.submitted };
              })()`,
              returnByValue: true,
              awaitPromise: false,
            });
            if (parsedMsg.id !== undefined && typeof cdpMessageHandler === "function") {
              const finalReply = keyUpReply?.error
                ? { id: parsedMsg.id, sessionId, error: keyUpReply.error }
                : { id: parsedMsg.id, sessionId, result: keyUpReply?.result ?? {} };
              queueMicrotask(() => {
                try {
                  cdpMessageHandler(JSON.stringify(finalReply));
                } catch {
                  // Isolate callback error.
                }
              });
            }
            return;
          }
        }

        recordActivatedTarget(parsedMsg);
        writeRaw(message);
      };

      const needsAsyncProcessing =
        parsedMsg &&
        (frameStep || (parsedMsg.method === "Input.dispatchKeyEvent" &&
          sessionId &&
          parsedMsg.params?.key === "Enter" &&
          (parsedMsg.params?.modifiers ?? 0) === 0 &&
          (parsedMsg.params?.type === "keyDown" ||
            (parsedMsg.params?.type === "keyUp" && activeEnterSessions.has(sessionId)))) ||
          (sessionId && sessionSendQueues.has(sessionId)));

      try {
        if (needsAsyncProcessing && sessionId) {
          enqueueSessionTask(sessionId, processParsedMessage);
        } else {
          recordActivatedTarget(parsedMsg);
          writeRaw(message);
        }
      } catch (err) {
        throw unavailableCdpError(
          err instanceof Error ? err.message : "CDP channel is unavailable",
        );
      }
    },

    get onCDPMessage() {
      return cdpMessageHandler;
    },
    set onCDPMessage(fn) {
      cdpMessageHandler = typeof fn === "function" ? fn : null;
    },

    get onSendCDPMessageError() {
      return cdpErrorHandler;
    },
    set onSendCDPMessageError(fn) {
      cdpErrorHandler = typeof fn === "function" ? fn : null;
    },
  };

  function resetTaskSpaceSelection() {
    framePointer.clear();
    selectedTaskSpaceId = null;
    if (!closed && !socket.destroyed && socket.writable) {
      const reqId = nextId++;
      pending.set(reqId, { resolve() {} });
      const ok = sendRawFrame({
        id: reqId,
        method: "selectTaskSpace",
        params: { taskSpaceId: null },
      });
      if (!ok) {
        pending.delete(reqId);
      }
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      if (socket.destroyed) {
        resolve();
        return;
      }
      socket.once("close", resolve);
      socket.end();
    });
  }

  const shimHandle = {
    ego,
    close,
    endpoint,
    resetTaskSpaceSelection,
    getCapabilities() {
      return Array.from(hostCapabilities);
    },
    hasCapability(cap) {
      return typeof cap === "string" && hostCapabilities.has(cap);
    },
    getLastHostPolicyState() {
      return lastHostPolicyState ? { ...lastHostPolicyState } : null;
    },
  };
  shimDeltaBindings.set(shimHandle, {
    run: (ctx, fn) => pageDeltaStore.run(ctx, fn),
    isSupported: () => nativePageDeltaSupported,
  });
  return shimHandle;
}

function resolveSpaceIdArg(spaceOrObj) {
  if (typeof spaceOrObj === "number") {
    return spaceOrObj;
  }
  if (spaceOrObj && typeof spaceOrObj === "object") {
    if (typeof spaceOrObj.spaceId === "number") {
      return spaceOrObj.spaceId;
    }
    if (typeof spaceOrObj.id === "number") {
      return spaceOrObj.id;
    }
  }
  return undefined;
}

function normalizeSpaceRpcArgs(spaceOrOpts, maybeOpts) {
  const spaceId = resolveSpaceIdArg(spaceOrOpts);
  if (spaceId !== undefined) {
    return {
      ...(maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}),
      taskSpaceId: spaceId,
    };
  }
  return spaceOrOpts && typeof spaceOrOpts === "object"
    ? { ...spaceOrOpts }
    : {};
}

function checkControlError(err) {
  const reason = [err?.error_code, err?.code, err?.message].join(" ");
  if (/EGO_(?:AGENT_PAUSED|POLICY_BLOCKED|TASK_SPACE_(?:USER_IN_CONTROL|CANCELLED|INACTIVE|NOT_SELECTED|NOT_FOUND))\b/.test(reason)) {
    throw err;
  }
  return null;
}

async function applyFieldValue(page, selector, val, timeoutMs) {
  let tagKind = null;
  if (typeof page.evaluate === "function") {
    try {
      tagKind = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        return {
          tag: (el.tagName || "").toLowerCase(),
          type: (el.getAttribute("type") || "").toLowerCase(),
        };
      }, selector);
    } catch (err) {
      checkControlError(err);
      // Non-CSS Page selectors may still support fill directly.
      tagKind = null;
    }
  }

  if (tagKind?.tag === "select" && typeof page.selectOption === "function") {
    await page.selectOption(selector, val, { timeout: timeoutMs });
    return;
  }
  if (
    tagKind?.tag === "input" &&
    (tagKind.type === "checkbox" || tagKind.type === "radio") &&
    typeof val === "boolean"
  ) {
    if (val && typeof page.check === "function") {
      await page.check(selector, { timeout: timeoutMs });
      return;
    }
    if (!val && typeof page.uncheck === "function") {
      await page.uncheck(selector, { timeout: timeoutMs });
      return;
    }
  }

  try {
    await page.fill(selector, String(val), { timeout: timeoutMs });
  } catch (err) {
    checkControlError(err);
    if (!tagKind && typeof page.selectOption === "function" &&
        /(?:not fillable|not editable|select element|<select>)/i.test(String(err?.message))) {
      await page.selectOption(selector, val, { timeout: timeoutMs });
      return;
    }
    throw err;
  }
}

/**
 * Builds the `my-ego` round helper functions bound to `shim` (`snapshotDiff`,
 * `smartSubmit`, `enableNetworkCapture`, `getNetworkCaptures`,
 * `clearNetworkCaptures`, `setSpacePolicy`, `imeType`, `getActionReceipt`).
 */
export function createRoundHelpers(shim) {
  async function imeType(page, text, options = {}) {
    if (!page || typeof page.cdp !== "function") {
      throw new TypeError("imeType(page, text) requires a Page with .cdp()");
    }
    if (typeof text !== "string") {
      throw new TypeError("imeType(page, text) text must be a string");
    }
    if (text.length === 0) {
      return;
    }
    const preedit =
      typeof options.preedit === "string" && options.preedit.length > 0
        ? options.preedit
        : text;
    await page.cdp("Input.imeSetComposition", {
      text: preedit,
      selectionStart: preedit.length,
      selectionEnd: preedit.length,
    });
    await page.cdp("Input.insertText", { text });
  }

  async function getActionReceipt(page, options = {}) {
    if (!page || typeof page.cdp !== "function") {
      throw new TypeError("getActionReceipt(page) requires a Page with .cdp()");
    }
    const params = {};
    if (typeof page.targetId === "string" && page.targetId) {
      params.targetId = page.targetId;
    }
    if (options && typeof options.reset === "boolean") {
      params.reset = options.reset;
    }
    return await page.cdp("egoAutomated.getActionReceipt", params);
  }

  async function snapshotDiff(pageOrOpts, maybeOpts = {}) {
    const isPageLike =
      pageOrOpts &&
      typeof pageOrOpts === "object" &&
      (typeof pageOrOpts.cdp === "function" ||
        typeof pageOrOpts.targetId === "string" ||
        typeof pageOrOpts.spaceId === "number");
    if (!isPageLike) {
      return await shim.ego.snapshotDiff(
        pageOrOpts && typeof pageOrOpts === "object" ? pageOrOpts : {},
      );
    }
    const opts = {
      ...(maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}),
    };
    if (
      typeof pageOrOpts.targetId === "string" &&
      pageOrOpts.targetId &&
      opts.targetId === undefined
    ) {
      opts.targetId = pageOrOpts.targetId;
    }
    if (
      typeof pageOrOpts.spaceId === "number" &&
      opts.taskSpaceId === undefined
    ) {
      opts.taskSpaceId = pageOrOpts.spaceId;
    }
    return await shim.ego.snapshotDiff(opts);
  }

  async function enableNetworkCapture(spaceOrOpts, maybeOpts) {
    return await shim.ego.enableNetworkCapture(
      normalizeSpaceRpcArgs(spaceOrOpts, maybeOpts),
    );
  }

  async function getNetworkCaptures(spaceOrOpts, maybeOpts) {
    return await shim.ego.getNetworkCaptures(
      normalizeSpaceRpcArgs(spaceOrOpts, maybeOpts),
    );
  }

  async function clearNetworkCaptures(spaceOrOpts, maybeOpts) {
    return await shim.ego.clearNetworkCaptures(
      normalizeSpaceRpcArgs(spaceOrOpts, maybeOpts),
    );
  }

  async function setSpacePolicy(spaceOrMode, modeOrOpts, maybeOpts) {
    const spaceId = resolveSpaceIdArg(spaceOrMode);
    if (spaceId !== undefined) {
      if (typeof modeOrOpts === "string") {
        return await shim.ego.setSpacePolicy({
          ...(maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}),
          taskSpaceId: spaceId,
          policyMode: modeOrOpts,
        });
      }
      return await shim.ego.setSpacePolicy({
        ...(modeOrOpts && typeof modeOrOpts === "object" ? modeOrOpts : {}),
        taskSpaceId: spaceId,
      });
    }
    if (typeof spaceOrMode === "string") {
      return await shim.ego.setSpacePolicy(spaceOrMode, modeOrOpts);
    }
    return await shim.ego.setSpacePolicy(spaceOrMode);
  }

  async function smartSubmit(page, options = {}) {
    if (!page || typeof page.cdp !== "function") {
      throw new TypeError(
        "smartSubmit(page, options) requires a Page with .cdp()",
      );
    }
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError(
        "smartSubmit(page, options) options must be a plain object",
      );
    }

    const { verify } = options;
    if (verify !== undefined && typeof verify !== "function") {
      throw new TypeError("smartSubmit verify must be a function returning true on confirmation");
    }
    if (options.submitSelector !== undefined &&
        (typeof options.submitSelector !== "string" || !options.submitSelector.trim())) {
      throw new TypeError("smartSubmit submitSelector must be a non-empty selector");
    }
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : 10000;
    const entries = [];
    if (options.fields && typeof options.fields === "object") {
      for (const [sel, val] of Object.entries(options.fields)) {
        entries.push([sel, val]);
      }
    }
    const singleSelector = options.fillSelector || options.selector;
    if (typeof singleSelector === "string" && options.value !== undefined) {
      entries.push([singleSelector, options.value]);
    }

    const submitSelector = options.submitSelector?.trim() || null;
    if (!submitSelector && !entries.length) {
      throw new TypeError("smartSubmit requires an explicit submitSelector or a field for Enter");
    }
    const via = submitSelector ? "click" : "press";
    if (typeof page[via] !== "function") {
      throw new TypeError("smartSubmit requires Page." + via + "()");
    }
    const fieldsFilled = [];
    for (const [sel, val] of entries) {
      await applyFieldValue(page, sel, val, timeoutMs);
      fieldsFilled.push(sel);
    }

    const actionParams =
      typeof page.targetId === "string" && page.targetId
        ? { targetId: page.targetId }
        : {};
    await page.cdp("egoAutomated.beginAction", actionParams).catch(checkControlError);

    if (submitSelector) {
      await page.click(submitSelector, { timeout: timeoutMs });
    } else {
      const lastSel = fieldsFilled[fieldsFilled.length - 1];
      await page.press(lastSel, "Enter", {
        timeout: timeoutMs,
      });
    }

    const settleMs =
      typeof options.settleMs === "number" && options.settleMs >= 0
        ? options.settleMs
        : 150;
    // Once input has been sent, a failed observation is ambiguous. Never
    // submit a second time or translate that ambiguity into a success.
    let receipt = null;
    let verified = null;
    let outcome = "dispatched";
    try {
      if (settleMs > 0 && typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(settleMs);
      }
      receipt = await getActionReceipt(page).catch(checkControlError);
      if (verify) {
        verified = (await verify(page, receipt)) === true;
        outcome = verified ? "confirmed" : "not_confirmed";
      }
    } catch (error) {
      checkControlError(error);
      outcome = "verification_failed";
    }
    return {
      ok: outcome === "dispatched" || outcome === "confirmed",
      // Legacy flag means the SDK sent a gesture. Only verified === true
      // indicates that the caller's explicit success condition was met.
      submitted: true,
      via,
      verified,
      outcome,
      fieldsFilled,
      submitSelector,
      receipt,
    };
  }

  async function revokeSpace(spaceOrOpts, maybeOpts) {
    return await shim.ego.revokeSpace(
      normalizeSpaceRpcArgs(spaceOrOpts, maybeOpts),
    );
  }

  async function setDefaultPolicy(modeOrOpts) {
    return await shim.ego.setDefaultPolicy(modeOrOpts);
  }

  async function getHostPolicyState() {
    return await shim.ego.getHostPolicyState();
  }

  async function openUserWindow(opts) {
    return await shim.ego.openUserWindow(opts);
  }

  /**
   * Captures a low-token semantic diff snapshot through `page.snapshot()` with
   * full actionable Page refs preserved. Defaults `scope` to `"full_page"` so
   * removed refs are deactivated via `registry.replace()`. Pass
   * `{ reset: true }` to force a full baseline reset.
   */
  async function pageDelta(page, options = {}) {
    if (!page || typeof page.snapshot !== "function") {
      throw new TypeError("pageDelta(page, options) requires a Page with .snapshot()");
    }
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("pageDelta(page, options) options must be a plain object");
    }
    if (options.reset !== undefined && typeof options.reset !== "boolean") {
      throw new TypeError("pageDelta(page, options) options.reset must be a boolean");
    }
    const { reset = false, ...sdkOptions } = options;
    const filteredSdkOptions = {
      ...sdkOptions,
      ...(sdkOptions.scope === undefined ? { scope: "full_page" } : {}),
    };
    const binding = shimDeltaBindings.get(shim);
    if (!binding || !binding.isSupported()) {
      return await page.snapshot(filteredSdkOptions);
    }
    const ctx = {
      active: true,
      page,
      initialTargetId:
        typeof page.targetId === "string" && page.targetId ? page.targetId : null,
      spaceId: typeof page.spaceId === "number" ? page.spaceId : null,
      activatedTargetId: null,
      resetBaseline: reset === true,
      captureCount: 0,
      needsFallback: false,
    };
    try {
      const result = await binding.run(ctx, () => page.snapshot(filteredSdkOptions));
      if (ctx.needsFallback) return await page.snapshot(filteredSdkOptions);
      return result;
    } finally {
      ctx.active = false;
    }
  }

  return {
    imeType,
    getActionReceipt,
    snapshotDiff,
    pageDelta,
    pageFind: (page, text, options) => findInPage(page, text, options, pageDelta),
    smartSubmit,
    enableNetworkCapture,
    getNetworkCaptures,
    clearNetworkCaptures,
    setSpacePolicy,
    revokeSpace,
    setDefaultPolicy,
    getHostPolicyState,
    openUserWindow,
  };
}

/**
 * Installs `my-ego` round helpers onto `target` (e.g. `globalThis`).
 */
export function installRoundHelpersOn(target, shim) {
  const helpers = createRoundHelpers(shim);
  for (const [name, fn] of Object.entries(helpers)) {
    Object.defineProperty(target, name, {
      value: fn,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return helpers;
}
