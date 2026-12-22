/**
 * Wire Protocol v1 framing codec for `my-ego` Named Pipe / Unix Domain Socket IPC.
 *
 * Frame layout:
 *   [4-byte uint32 little-endian payload length][UTF-8 JSON payload]
 *
 * Constants MUST stay 1:1 with `src/ego_native/ipc_protocol.h` and `docs/ipc-protocol.md`.
 */

export const PROTOCOL_VERSION = 1;
export const FRAME_HEADER_BYTES = 4;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB

// The standalone IPC sample and the full browser intentionally have distinct
// endpoints. All human control surfaces must use the same browser as the CLI.
export const DEFAULT_BROWSER_PIPE = process.platform === "win32"
  ? "\\\\.\\pipe\\my-ego-browser"
  : "/tmp/my-ego-browser.sock";

export function resolveBrowserEndpoint() {
  return process.env.MY_EGO_PIPE || DEFAULT_BROWSER_PIPE;
}

export const FAST_TAG_CDP = 0x01;
export const FAST_TAG_CDP_ERROR = 0x02;

export const IPC_EVENTS = Object.freeze({
  CDP_MESSAGE: "cdp_message",
  CDP_ERROR: "cdp_error",
  PAUSE_STATE_CHANGED: "pause_state_changed",
});

export const IPC_CAPABILITIES = Object.freeze({
  PAUSE_ALL_V1: "pause_all_v1",
  PAUSE_EVENTS_V1: "pause_events_v1",
  POLICY_HYDRATION_V1: "policy_hydration_v1",
  NATIVE_AUTO_GUARD_V1: "native_auto_guard_v1",
  HOST_POLICY_STATE_V1: "host_policy_state_v1",
  TASK_ISOLATION_V1: "task_isolation_v1",
});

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

export const IPC_METHODS = Object.freeze([
  "hello",
  "getBrowserVersion",
  "listProfiles",
  "listTaskSpaces",
  "createTaskSpace",
  "claimTaskSpace",
  "selectTaskSpace",
  "closeTaskSpace",
  "completeTaskSpace",
  "handOffTaskSpace",
  "takeOverTaskSpace",
  "revokeSpace",
  "setAgentTaskState",
  "createTab",
  "listTabs",
  "snapshot",
  "animationHighlightMouseToPosition",
  "sendCDPMessage",
  "setSpacePolicy",
  "setDefaultPolicy",
  "openUserWindow",
  "enableNetworkCapture",
  "getNetworkCaptures",
  "clearNetworkCaptures",
  "getHostPolicyState",
  "setPauseState",
  "setAutoGuardPolicy",
  "hydratePolicyState",
]);

export const EGO_ERROR_CODES = Object.freeze([
  "EGO_AGENT_PAUSED",
  "EGO_BROWSER_UNAVAILABLE",
  "EGO_CDP_CHANNEL_UNAVAILABLE",
  "EGO_CDP_SEND_FAILED",
  "EGO_INVALID_ARGUMENT",
  "EGO_INVALID_RESULT_PAYLOAD",
  "EGO_OPERATION_FAILED",
  "EGO_POLICY_BLOCKED",
  "EGO_PROFILE_NOT_FOUND",
  "EGO_RESULT_CONVERSION_FAILED",
  "EGO_SNAPSHOT_FAILED",
  "EGO_TASK_HOST_DISCONNECTED",
  "EGO_TASK_SPACE_INACTIVE",
  "EGO_TASK_SPACE_NAME_IN_USE",
  "EGO_TASK_SPACE_NOT_FOUND",
  "EGO_TASK_SPACE_NOT_SELECTED",
  "EGO_TASK_SPACE_UNAVAILABLE",
  "EGO_TASK_SPACE_USER_IN_CONTROL",
  "EGO_WEB_CONTENTS_UNAVAILABLE",
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "humantoken",
  "authtoken",
  "access_token",
  "refresh_token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "apikey",
  "api_key",
  "key",
]);

const SENSITIVE_OBJECT_KEYS = new Set([
  "humantoken",
  "human_token",
  "token",
  "authtoken",
  "auth_token",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "cookies",
  "apikey",
  "api_key",
]);

/**
 * Normalizes a list of sensitive domain/keyword rules (trim, lowercase, dedupe).
 * @param {unknown} list
 * @returns {string[]}
 */
export function normalizeSensitiveDomainsList(list) {
  if (!Array.isArray(list)) {
    throw new TypeError("sensitiveDomains must be an array of strings");
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") {
      throw new TypeError("sensitiveDomains entries must be strings");
    }
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Detects whether an IPC error payload or message indicates an older host
 * that does not implement the requested method.
 * @param {unknown} resOrMessage
 * @returns {boolean}
 */
export function isUnknownMethodError(resOrMessage) {
  const msg =
    typeof resOrMessage === "string"
      ? resOrMessage
      : resOrMessage && typeof resOrMessage === "object"
        ? String(resOrMessage.error || resOrMessage.message || "")
        : "";
  return /unknown method|unsupported method|method not found|not implemented/i.test(
    msg,
  );
}

/**
 * Redacts sensitive query parameters (e.g. `?token=...`) from URL strings.
 * Safe for non-URL inputs.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function redactUrlTokens(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return typeof rawUrl === "string" ? rawUrl : "";
  }
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "REDACTED");
        mutated = true;
      }
    }
    return mutated ? parsed.toString() : rawUrl;
  } catch {
    return rawUrl.replace(
      /([?&](?:token|humanToken|human_token|authToken|auth_token|access_token|refresh_token|secret|password|authorization|cookie|apiKey|api_key|key)=)[^&#\s]+/gi,
      "$1REDACTED",
    );
  }
}

/**
 * Redacts credentials, tokens, Bearer headers, and tokenized URLs inside
 * free-form text (logs, stderr tails, error messages).
 * @param {unknown} text
 * @returns {string}
 */
export function redactSensitiveText(text) {
  if (text === null || text === undefined) return "";
  let out = String(text);
  out = out.replace(
    /(--ego-human-token[=\s]+)("[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(--human-token[=\s]+)("[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /\b(humanToken|human_token|authToken|auth_token|access_token|refresh_token|token|secret|password)=([^&\s"',;)]+)/gi,
    "$1=[REDACTED]",
  );
  out = redactUrlTokens(out);
  return out;
}

/**
 * Deeply clones JSON-like data while stripping sensitive secret fields and
 * redacting tokenized URLs. Preserves boolean presence flags (`hasHumanToken`,
 * `tokenPresent`) when corresponding fields were present.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactSensitiveData(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, seen));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    const lowerKey = key.toLowerCase();
    if (SENSITIVE_OBJECT_KEYS.has(lowerKey)) {
      if (lowerKey === "humantoken" || lowerKey === "human_token") {
        if (out.hasHumanToken === undefined) {
          out.hasHumanToken = Boolean(typeof val === "string" ? val.trim() : val);
        }
      } else if (lowerKey === "token") {
        if (out.tokenPresent === undefined) {
          out.tokenPresent = Boolean(typeof val === "string" ? val.trim() : val);
        }
      }
      continue;
    }
    if (typeof val === "string") {
      out[key] = redactUrlTokens(val);
    } else {
      out[key] = redactSensitiveData(val, seen);
    }
  }
  return out;
}

/**
 * Encodes a JSON-serializable message object into a length-prefixed Buffer.
 * @param {unknown} message
 * @returns {Buffer}
 */
export function encodeFrame(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new TypeError("IPC frame payload must be a JSON object");
  }
  const json = JSON.stringify(message);
  const payload = Buffer.from(json, "utf8");
  if (payload.byteLength === 0 || payload.byteLength > MAX_FRAME_BYTES) {
    throw new RangeError(
      `IPC frame size ${payload.byteLength} out of bounds (1..${MAX_FRAME_BYTES})`,
    );
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Encodes a binary-tagged payload into a single length-prefixed Buffer
 * (`[4-byte LE (1 + utf8Len)][1-byte tag][UTF-8 payload]`) with zero intermediate copy.
 * @param {number} tag
 * @param {string} utf8Payload
 * @returns {Buffer}
 */
export function encodeTaggedFrame(tag, utf8Payload) {
  const payloadLen = Buffer.byteLength(utf8Payload, "utf8");
  const bodyLen = 1 + payloadLen;
  if (payloadLen === 0 || bodyLen > MAX_FRAME_BYTES) {
    throw new RangeError(
      `IPC frame size ${bodyLen} out of bounds (1..${MAX_FRAME_BYTES})`,
    );
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + bodyLen);
  frame.writeUInt32LE(bodyLen, 0);
  frame[FRAME_HEADER_BYTES] = tag & 0xff;
  frame.write(utf8Payload, FRAME_HEADER_BYTES + 1, "utf8");
  return frame;
}

/**
 * Stateful streaming decoder for length-prefixed UTF-8 JSON frames.
 * Handles arbitrary chunk fragmentation and multi-frame coalescing.
 */
export class FrameDecoder {
  #chunks = [];
  #bufferedBytes = 0;
  #expectedLength = null;
  #maxFrameBytes;

  /**
   * @param {{ maxFrameBytes?: number }} [options]
   */
  constructor(options = {}) {
    this.#maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  }

  /** @returns {number} */
  get bufferedBytes() {
    return this.#bufferedBytes;
  }

  /**
   * Pushes a raw socket chunk and returns complete unparsed payload Buffers.
   * @param {Buffer | Uint8Array} chunk
   * @returns {Buffer[]}
   */
  pushRaw(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.byteLength > 0) {
      this.#chunks.push(buf);
      this.#bufferedBytes += buf.byteLength;
    }

    const payloads = [];
    while (true) {
      if (this.#expectedLength === null) {
        if (this.#bufferedBytes < FRAME_HEADER_BYTES) {
          break;
        }
        const header = this.#consume(FRAME_HEADER_BYTES);
        const len = header.readUInt32LE(0);
        if (len === 0 || len > this.#maxFrameBytes) {
          this.reset();
          throw new RangeError(
            `Invalid IPC frame length ${len} (max ${this.#maxFrameBytes})`,
          );
        }
        this.#expectedLength = len;
      }

      if (this.#bufferedBytes < this.#expectedLength) {
        break;
      }

      payloads.push(this.#consume(this.#expectedLength));
      this.#expectedLength = null;
    }

    return payloads;
  }

  /**
   * Pushes a raw socket chunk and returns all complete decoded JSON objects.
   * @param {Buffer | Uint8Array} chunk
   * @returns {Record<string, unknown>[]}
   */
  push(chunk) {
    const payloads = this.pushRaw(chunk);
    const messages = [];
    for (const payload of payloads) {
      let parsed;
      try {
        parsed = JSON.parse(payload.toString("utf8"));
      } catch (err) {
        throw new SyntaxError(
          `Invalid UTF-8 JSON in IPC frame: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("Decoded IPC frame must be a JSON object");
      }
      messages.push(parsed);
    }

    return messages;
  }

  reset() {
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#expectedLength = null;
  }

  /**
   * Consumes exactly `count` bytes from the internal chunk queue.
   * @param {number} count
   * @returns {Buffer}
   */
  #consume(count) {
    this.#bufferedBytes -= count;
    const first = this.#chunks[0];
    if (first.byteLength === count) {
      this.#chunks.shift();
      return first;
    }
    if (first.byteLength > count) {
      const slice = first.subarray(0, count);
      this.#chunks[0] = first.subarray(count);
      return slice;
    }

    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const head = this.#chunks[0];
      const needed = count - offset;
      if (head.byteLength <= needed) {
        head.copy(out, offset);
        offset += head.byteLength;
        this.#chunks.shift();
      } else {
        head.copy(out, offset, 0, needed);
        this.#chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    return out;
  }
}
