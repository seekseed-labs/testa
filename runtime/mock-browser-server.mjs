/**
 * In-process mock browser IPC server for `my-ego` Named Pipe / UDS testing.
 *
 * Speaks Wire Protocol v1 (`docs/ipc-protocol.md`) and simulates Chromium's
 * `EgoTaskSpaceManager`, `EgoCdpBridge`, `Page`, `Target`, `Network`, and
 * `Runtime.evaluate` (using `node:vm` against a lightweight DOM stub).
 *
 * Compatibility modes:
 * - Default (no `phase6`/`phase7`/`mode` option): preserves the legacy v1 mock
 *   behavior expected by existing integration and dashboard regression tests.
 * - `phase6: true` (or `mode: "phase6"`): simulates an older Phase 6 host
 *   (`hello`, `revokeSpace`, `setSpacePolicy`, `setDefaultPolicy`,
 *   `openUserWindow`, network capture) WITHOUT Phase 7 pause/hydration/auto-guard
 *   capabilities, for feature-negotiation tests.
 * - `phase7: true` (or `mode: "phase7"`): simulates the Phase 7 native host
 *   contract (`pause_all_v1`, `policy_hydration_v1`, `native_auto_guard_v1`,
 *   `host_policy_state_v1`), including pause-all gate, revocation persistence
 *   across explicit human resume, fail-closed startup hydration, guarded vs
 *   paused separation, and native sensitive-domain enforcement across
 *   foreground and background tabs.
 */

import crypto from "node:crypto";
import net from "node:net";
import vm from "node:vm";
import {
  encodeFrame,
  encodeTaggedFrame,
  FAST_TAG_CDP,
  FrameDecoder,
  IPC_EVENTS,
} from "./protocol.mjs";

export const PHASE7_CAPABILITIES = Object.freeze([
  "pause_all_v1",
  "pause_events_v1",
  "policy_hydration_v1",
  "native_auto_guard_v1",
  "host_policy_state_v1",
  "task_isolation_v1",
]);

export const DEFAULT_NATIVE_SENSITIVE_DOMAINS = Object.freeze([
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

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-auth-token",
  "x-api-key",
  "x-csrf-token",
  "x-xsrf-token",
]);

function normalizeSensitiveDomainList(input) {
  if (!Array.isArray(input)) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (typeof item !== "string") {
      return null;
    }
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function matchSensitiveDomain(text, domains) {
  if (!text || typeof text !== "string" || !Array.isArray(domains) || domains.length === 0) {
    return null;
  }
  const lower = text.toLowerCase();
  let host = "";
  try {
    host = new URL(text).hostname.toLowerCase();
  } catch {
    host = "";
  }
  for (const rawRule of domains) {
    const rule = typeof rawRule === "string" ? rawRule.trim().toLowerCase() : "";
    if (!rule) continue;
    if (rule.includes(".")) {
      if (host && (host === rule || host.endsWith(`.${rule}`))) {
        return rule;
      }
      if (!host && (lower === rule || lower.includes(rule))) {
        return rule;
      }
    } else if (lower.includes(rule)) {
      return rule;
    }
  }
  return null;
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(k.toLowerCase())) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function normalizeDefaultPolicy(value) {
  if (value === undefined) return "full";
  if (value === "full" || value === "guarded") return value;
  return "guarded";
}

function isPauseAllowedAgentMethod(method) {
  return (
    method === "hello" ||
    method === "getBrowserVersion" ||
    method === "listProfiles" ||
    method === "listTaskSpaces" ||
    method === "getHostPolicyState"
  );
}

function isHumanControlMethod(method) {
  return (
    method === "setDefaultPolicy" ||
    method === "setPauseState" ||
    method === "setAutoGuardPolicy" ||
    method === "hydratePolicyState"
  );
}

function isGuardedRestrictedUrl(url) {
  if (typeof url !== "string") return false;
  const lower = url.trim().toLowerCase();
  return (
    lower.startsWith("file://") ||
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("chrome-untrusted://") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("view-source:chrome://")
  );
}

/**
 * Starts a mock browser IPC server on `endpoint` (Windows Named Pipe or UDS path).
 * @param {string} endpoint
 * @param {{
 *   version?: string,
 *   mode?: "legacy" | "phase6" | "phase7",
 *   phase6?: boolean,
 *   phase7?: boolean,
 *   humanToken?: string,
 *   requireHydration?: boolean,
 *   startPaused?: boolean,
 *   pauseReason?: string,
 *   defaultPolicy?: "full" | "guarded",
 *   autoGuardEnabled?: boolean,
 *   sensitiveDomains?: string[],
 *   capabilities?: string[],
 *   failMethods?: Record<string, { error: string, error_code?: string }>,
 * }} [options]
 */
export async function startMockBrowserServer(endpoint, options = {}) {
  const mode =
    options.mode ?? (options.phase7 ? "phase7" : options.phase6 ? "phase6" : "legacy");
  const isPhase6OrNewer = mode === "phase6" || mode === "phase7";
  const isPhase7 = mode === "phase7";

  const browserVersion = options.version ?? (isPhase7 ? "0.4.0-myego-mock" : "0.1.0-myego");
  const expectedHumanToken =
    typeof options.humanToken === "string" && options.humanToken.length > 0
      ? options.humanToken
      : null;
  const ephemeralSupported = isPhase7 ? options.ephemeralSupported !== false : true;
  const capabilities = Array.isArray(options.capabilities)
    ? [...options.capabilities]
    : isPhase7
      ? PHASE7_CAPABILITIES.filter(
          (cap) => cap !== "task_isolation_v1" || ephemeralSupported,
        )
      : [];
  const failMethods = options.failMethods ?? {};

  const profiles = [
    { id: "Default", name: "Personal", isDefault: true },
    { id: "Work", name: "Work", isDefault: false },
  ];

  let nextSpaceId = 1;
  let nextTabSeq = 1;
  let nextSessionSeq = 1;
  let nextWindowSeq = 100;

  // Phase 7 native host policy & pause state (strictly separated).
  let hydrationRequired = isPhase7 ? Boolean(options.requireHydration) : false;
  let hydrationPending = hydrationRequired;
  let agentsPaused = isPhase7 ? Boolean(options.startPaused) : false;
  let pauseReason = agentsPaused
    ? typeof options.pauseReason === "string" && options.pauseReason.length > 0
      ? options.pauseReason
      : "human_paused"
    : "";
  let pauseGeneration = agentsPaused ? 1 : 0;
  let defaultPolicy = normalizeDefaultPolicy(options.defaultPolicy);
  let defaultPolicyLockedByHuman = isPhase7 && options.defaultPolicy !== undefined;
  let autoGuardEnabled =
    typeof options.autoGuardEnabled === "boolean"
      ? options.autoGuardEnabled
      : true;
  let requireEphemeral = isPhase7 ? Boolean(options.requireEphemeral) : false;
  let sensitiveDomains = Array.isArray(options.sensitiveDomains)
    ? (normalizeSensitiveDomainList(options.sensitiveDomains) ?? [
        ...DEFAULT_NATIVE_SENSITIVE_DOMAINS,
      ])
    : [...DEFAULT_NATIVE_SENSITIVE_DOMAINS];

  /** @type {Map<number, any>} */
  const taskSpaces = new Map();
  /** @type {Map<string, { taskSpaceId: number, targetId: string, clientSocket?: net.Socket }>} */
  const sessions = new Map();
  /** @type {Set<net.Socket>} */
  const clients = new Set();
  /** @type {Map<net.Socket, { role: "agent" | "human", principalId: string, label: string, selectedSpaceId: number | null, watchPause?: boolean }>} */
  const clientIdentities = new Map();

  /** @type {Array<{ method: string, params?: any, role?: string }>} */
  const recordedRpcCalls = [];
  /** @type {Array<{ id: any, method: string, params: any, sessionId?: string, role?: string }>} */
  const recordedCdpCalls = [];

  function getClientIdentity(socket) {
    let ident = clientIdentities.get(socket);
    if (!ident) {
      ident = {
        role: "agent",
        principalId: "default",
        label: "",
        selectedSpaceId: null,
      };
      clientIdentities.set(socket, ident);
    }
    return ident;
  }

  function createTabInSpace(space, initialUrl = "about:blank") {
    const targetId = `tab-${nextTabSeq++}`;
    const isBlank = !initialUrl || initialUrl === "about:blank";
    const tab = {
      targetId,
      url: isBlank ? "https://example.test/" : initialUrl,
      title: isBlank ? "Example Mock Page" : `Mock: ${initialUrl}`,
      active: true,
      index: space.tabs.length,
      sessionId: null,
      readyState: "complete",
    };
    for (const existing of space.tabs) {
      existing.active = false;
    }
    space.tabs.push(tab);
    return tab;
  }

  function detachSessionsForSpace(spaceId) {
    for (const [sid, meta] of sessions.entries()) {
      if (meta.taskSpaceId === spaceId) {
        sessions.delete(sid);
      }
    }
    const space = taskSpaces.get(spaceId);
    if (space) {
      for (const tab of space.tabs) {
        tab.sessionId = null;
      }
    }
  }

  function findSensitiveMatchInSpace(space, extraText = "") {
    if (extraText) {
      const hit = matchSensitiveDomain(extraText, sensitiveDomains);
      if (hit) return hit;
    }
    for (const tab of space.tabs) {
      const hitUrl = matchSensitiveDomain(tab.url, sensitiveDomains);
      if (hitUrl) return hitUrl;
      const hitTitle = matchSensitiveDomain(tab.title, sensitiveDomains);
      if (hitTitle) return hitTitle;
    }
    return null;
  }

  function applyAutoGuardToSpace(space, extraText = "") {
    if (!isPhase7 || !autoGuardEnabled || !space || space.ownership !== "agent") {
      return false;
    }
    const matched = findSensitiveMatchInSpace(space, extraText);
    if (!matched) {
      return false;
    }
    const alreadyGuarded = space.policyMode === "guarded" && space.autoGuarded;
    space.policyMode = "guarded";
    space.policyLockedByHuman = true;
    space.autoGuarded = true;
    space.sensitiveMatch = matched;
    if (Array.isArray(space.networkCapture?.entries)) {
      for (const entry of space.networkCapture.entries) {
        entry.headers = sanitizeHeaders(entry.headers);
      }
    }
    return !alreadyGuarded;
  }

  function sweepAutoGuardAllSpaces() {
    if (!isPhase7 || !autoGuardEnabled) {
      return [];
    }
    const guardedIds = [];
    for (const space of taskSpaces.values()) {
      if (applyAutoGuardToSpace(space)) {
        guardedIds.push(space.id);
      }
    }
    return guardedIds;
  }

  function revokeActiveAgentSpaces(reason) {
    const revokeReason =
      typeof reason === "string" && reason.startsWith("human_")
        ? reason === "human_paused"
          ? "human_paused_revoked"
          : reason
        : "human_paused_revoked";
    const revokedIds = [];
    for (const space of taskSpaces.values()) {
      if (space.ownership === "agent") {
        space.ownership = "agentDelegatedToUser";
        space.state = "user_in_control";
        space.userControlReason = revokeReason;
        space.handOffReason = revokeReason;
        space.agentActive = false;
        space.revoked = true;
        space.revokedByPause = true;
        detachSessionsForSpace(space.id);
        revokedIds.push(space.id);
      }
    }
    return revokedIds;
  }

  function buildHostPolicyState(role = "agent") {
    let activeAgentSpaceCount = 0;
    let sharedAgentSpaceCount = 0;
    let revokedByPauseCount = 0;
    for (const space of taskSpaces.values()) {
      if (space.ownership === "agent") {
        activeAgentSpaceCount += 1;
        if (!space.ephemeral) sharedAgentSpaceCount += 1;
      }
      if (space.revokedByPause) revokedByPauseCount += 1;
    }
    const state = {
      ok: true,
      paused: agentsPaused,
      pauseReason,
      pauseGeneration,
      hydrated: !hydrationPending,
      hydrationRequired,
      defaultPolicy,
      defaultPolicyLockedByHuman,
      autoGuardEnabled,
      requireEphemeral,
      ephemeralSupported,
      sensitiveDomainsCount: sensitiveDomains.length,
      activeAgentSpaceCount,
      sharedAgentSpaceCount,
      revokedByPauseCount,
    };
    if (role === "human") {
      state.sensitiveDomains = [...sensitiveDomains];
    }
    return state;
  }

  function formatTaskSpaceSummary(space) {
    if (!isPhase6OrNewer) {
      return {
        id: space.id,
        taskId: space.taskId,
        name: space.name,
        profileId: space.profileId,
        ownership: space.state === "user_in_control" ? "user" : "agent",
        createdBy: "agent",
        state: space.state,
        tabCount: space.tabs.length,
      };
    }
    const summary = {
      id: space.id,
      taskId: space.taskId,
      name: space.name,
      profileId: space.profileId,
      profileName: space.profileName || space.profileId,
      ownership: space.ownership,
      createdBy: space.createdBy || "agent",
      state: space.state,
      policyMode: space.policyMode,
      policyLockedByHuman: Boolean(space.policyLockedByHuman),
      ephemeral: Boolean(space.ephemeral),
      isolation: space.ephemeral ? "ephemeral" : "shared",
      userControlReason: space.userControlReason || "",
      recentTabTitles: space.tabs.map((t) => t.title).slice(-5),
      tabCount: space.tabs.length,
    };
    if (isPhase7) {
      summary.revoked = Boolean(space.revoked);
      summary.revokedByPause = Boolean(space.revokedByPause);
      summary.autoGuarded = Boolean(space.autoGuarded);
      if (space.sensitiveMatch) {
        summary.sensitiveMatch = space.sensitiveMatch;
      }
    }
    return summary;
  }

  function checkAgentGate(ident, method, space = null) {
    if (!isPhase7 || ident.role === "human") {
      return null;
    }
    if (isPauseAllowedAgentMethod(method) || isHumanControlMethod(method)) {
      return null;
    }
    if (hydrationPending) {
      return {
        error: "host_policy_hydration_pending",
        error_code: "EGO_POLICY_BLOCKED",
      };
    }
    if (agentsPaused) {
      if (method === "revokeSpace" && space && space.ownerPrincipal === ident.principalId) {
        return null;
      }
      return {
        error: pauseReason || "human_paused",
        error_code: "EGO_AGENT_PAUSED",
      };
    }
    return null;
  }

  function checkRevokedByPause(ident, space) {
    if (!isPhase7 || ident.role === "human" || !space) {
      return null;
    }
    if (space.revokedByPause) {
      return {
        error: space.handOffReason || "human_paused_revoked",
        error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
      };
    }
    return null;
  }

  function checkGuardedCdp(ident, space, msg) {
    if (!isPhase7 || ident.role === "human" || !space) {
      return null;
    }
    if (space.policyMode !== "guarded") {
      return null;
    }
    const method = msg.method;
    if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
      return "Guarded policy blocks Runtime.evaluate";
    }
    if (
      method === "Network.getCookies" ||
      method === "Network.getAllCookies" ||
      method === "Storage.getCookies"
    ) {
      return "Guarded policy blocks cookie reads";
    }
    if (method === "Page.navigate" || method === "Target.createTarget") {
      const targetUrl = msg.params?.url;
      if (isGuardedRestrictedUrl(targetUrl)) {
        return "Guarded policy blocks restricted URL";
      }
    }
    return null;
  }

  function findTabByTargetId(space, targetId) {
    return space.tabs.find((t) => t.targetId === targetId) || null;
  }

  function evaluateInTab(tab, expression) {
    const docState = {
      title: tab.title,
      readyState: tab.readyState,
      URL: tab.url,
      documentElement: {
        scrollHeight: 1600,
        scrollWidth: 1280,
        clientHeight: 720,
        clientWidth: 1280,
      },
      body: {
        innerText: `Welcome to ${tab.title}`,
        scrollHeight: 1600,
      },
    };
    const winState = {
      innerHeight: 720,
      innerWidth: 1280,
      scrollY: 0,
      scrollX: 0,
      location: { href: tab.url, origin: "https://example.test" },
      document: docState,
    };
    const sandbox = {
      ...winState,
      window: winState,
      globalThis: winState,
      Math,
      JSON,
      Number,
      String,
      Boolean,
      Array,
      Object,
    };
    const value = vm.runInNewContext(expression, sandbox, { timeout: 1000 });
    return value;
  }

  function sendFrame(socket, payload) {
    if (!socket.destroyed) {
      socket.write(encodeFrame(payload));
    }
  }

  function notifyPauseObservers() {
    if (!capabilities.includes("pause_events_v1")) return;
    for (const [socket, identity] of clientIdentities) {
      if (identity.role === "human" && identity.watchPause) {
        sendFrame(socket, {
          event: IPC_EVENTS.PAUSE_STATE_CHANGED,
          payload: {paused: agentsPaused, pauseGeneration},
        });
      }
    }
  }

  function sendCdpEvent(socket, obj) {
    if (!socket.destroyed) {
      socket.write(encodeTaggedFrame(FAST_TAG_CDP, JSON.stringify(obj)));
    }
  }

  function handleCdp(socket, params) {
    const ident = getClientIdentity(socket);
    let msg;
    try {
      msg = JSON.parse(params.message);
    } catch {
      sendFrame(socket, {
        event: IPC_EVENTS.CDP_ERROR,
        payload: { id: null, error: "Invalid CDP JSON" },
      });
      return;
    }

    recordedCdpCalls.push({
      id: msg.id,
      method: msg.method,
      params: msg.params ?? {},
      sessionId: msg.sessionId,
      role: ident.role,
    });

    const sess = msg.sessionId ? sessions.get(msg.sessionId) : null;
    const space =
      params.taskSpaceId !== undefined
        ? taskSpaces.get(params.taskSpaceId)
        : sess
          ? taskSpaces.get(sess.taskSpaceId)
          : ident.selectedSpaceId !== null
            ? taskSpaces.get(ident.selectedSpaceId)
            : Array.from(taskSpaces.values())[0];

    const respond = (result) => {
      const reply = { id: msg.id, result };
      if (msg.sessionId) {
        reply.sessionId = msg.sessionId;
      }
      sendCdpEvent(socket, reply);
    };

    const respondError = (message, code = -32000, errorCode = undefined) => {
      const reply = { id: msg.id, error: { code, message } };
      if (errorCode) {
        reply.error.data = { error_code: errorCode };
      }
      if (msg.sessionId) {
        reply.sessionId = msg.sessionId;
      }
      sendCdpEvent(socket, reply);
    };

    if (isPhase7) {
      const gate = checkAgentGate(ident, "sendCDPMessage", space);
      if (gate) {
        respondError(gate.error, -32001, gate.error_code);
        return;
      }
      const revoked = checkRevokedByPause(ident, space);
      if (revoked) {
        respondError(revoked.error, -32002, revoked.error_code);
        return;
      }
      if (space && ident.role !== "human" && space.ownership !== "agent") {
        respondError(
          space.userControlReason || "user_in_control",
          -32002,
          "EGO_TASK_SPACE_USER_IN_CONTROL",
        );
        return;
      }
      if (space) {
        const extraUrl =
          msg.method === "Page.navigate" || msg.method === "Target.createTarget"
            ? msg.params?.url
            : "";
        applyAutoGuardToSpace(space, extraUrl);
        const guardedErr = checkGuardedCdp(ident, space, msg);
        if (guardedErr) {
          respondError(guardedErr, -32003, "EGO_POLICY_BLOCKED");
          return;
        }
      }
    }

    switch (msg.method) {
      case "Target.setDiscoverTargets":
      case "Target.setAutoAttach":
      case "Page.enable":
      case "Network.enable":
      case "egoAutomated.enable":
      case "DOM.enable":
      case "Accessibility.enable": {
        respond({});
        return;
      }

      case "Target.getTargets": {
        const targetInfos = (space?.tabs ?? []).map((t) => ({
          targetId: t.targetId,
          type: "page",
          title: t.title,
          url: t.url,
          attached: Boolean(t.sessionId),
          canAccessOpener: false,
          browserContextId: space ? `ctx-${space.profileId}` : "ctx-default",
        }));
        respond({ targetInfos });
        return;
      }

      case "Target.createTarget": {
        if (!space) {
          respondError("No active task space");
          return;
        }
        const tab = createTabInSpace(space, msg.params?.url);
        applyAutoGuardToSpace(space);
        respond({ targetId: tab.targetId });
        return;
      }

      case "Target.attachToTarget": {
        const targetId = msg.params?.targetId;
        const tab = space ? findTabByTargetId(space, targetId) : null;
        if (!tab) {
          respondError(`Target not found: ${targetId}`);
          return;
        }
        if (isPhase7) {
          applyAutoGuardToSpace(space);
        }
        const sessionId = `session-${nextSessionSeq++}`;
        tab.sessionId = sessionId;
        sessions.set(sessionId, {
          taskSpaceId: space.id,
          targetId: tab.targetId,
          clientSocket: socket,
        });

        sendCdpEvent(socket, {
          method: "Target.attachedToTarget",
          params: {
            sessionId,
            targetInfo: {
              targetId: tab.targetId,
              type: "page",
              title: tab.title,
              url: tab.url,
              attached: true,
              browserContextId: `ctx-${space.profileId}`,
            },
            waitingForDebugger: false,
          },
        });
        respond({ sessionId });
        return;
      }

      case "Target.activateTarget": {
        const targetId = msg.params?.targetId;
        if (space) {
          for (const t of space.tabs) {
            t.active = t.targetId === targetId;
          }
        }
        respond({});
        return;
      }

      case "Target.closeTarget": {
        const targetId = msg.params?.targetId;
        if (space) {
          space.tabs = space.tabs.filter((t) => t.targetId !== targetId);
        }
        respond({ success: true });
        return;
      }

      case "Page.getFrameTree": {
        const sessSpace = sess ? taskSpaces.get(sess.taskSpaceId) : space;
        const tab = sess && sessSpace
          ? findTabByTargetId(sessSpace, sess.targetId)
          : sessSpace?.tabs[0];
        if (!tab) {
          respondError("No active page for Page.getFrameTree");
          return;
        }
        respond({
          frameTree: {
            frame: {
              id: tab.targetId,
              loaderId: `loader-${tab.targetId}`,
              url: tab.url,
              securityOrigin: "https://example.test",
              mimeType: "text/html",
            },
            childFrames: [],
          },
        });
        return;
      }

      case "Page.navigate": {
        const sessSpace = sess ? taskSpaces.get(sess.taskSpaceId) : space;
        const tab = sess && sessSpace
          ? findTabByTargetId(sessSpace, sess.targetId)
          : sessSpace?.tabs[0];
        if (tab && typeof msg.params?.url === "string") {
          tab.url = msg.params.url;
          tab.title = `Mock: ${msg.params.url}`;
          if (sessSpace) {
            applyAutoGuardToSpace(sessSpace);
          }
        }
        respond({ frameId: tab?.targetId ?? "tab-1", loaderId: "loader-nav" });
        return;
      }

      case "Runtime.evaluate": {
        const sessSpace = sess ? taskSpaces.get(sess.taskSpaceId) : space;
        const tab = sess && sessSpace
          ? findTabByTargetId(sessSpace, sess.targetId)
          : sessSpace?.tabs[0];
        if (!tab) {
          respondError("Session has no attached tab");
          return;
        }
        const expression = msg.params?.expression ?? "";
        Promise.resolve()
          .then(() => evaluateInTab(tab, expression))
          .then((val) => {
            if (val === undefined) {
              respond({ result: { type: "undefined" } });
            } else {
              respond({
                result: {
                  type: typeof val,
                  value: val,
                },
              });
            }
          })
          .catch((err) => {
            respond({
              result: { type: "object", subtype: "error", description: String(err) },
              exceptionDetails: {
                exceptionId: 1,
                text: err instanceof Error ? err.message : String(err),
                lineNumber: 0,
                columnNumber: 0,
              },
            });
          });
        return;
      }

      default: {
        respond({});
      }
    }
  }

  function handleRpc(socket, method, params = {}) {
    const ident = getClientIdentity(socket);
    recordedRpcCalls.push({ method, params, role: ident.role });

    if (failMethods[method]) {
      return {
        error: failMethods[method].error,
        error_code: failMethods[method].error_code ?? "EGO_OPERATION_FAILED",
      };
    }

    const explicitSpaceId = params.taskSpaceId ?? params.id;
    const space =
      explicitSpaceId !== undefined && explicitSpaceId !== null
        ? taskSpaces.get(explicitSpaceId)
        : ident.selectedSpaceId !== null
          ? taskSpaces.get(ident.selectedSpaceId)
          : null;

    if (isPhase7) {
      const gate = checkAgentGate(ident, method, space);
      if (gate) {
        return gate;
      }
    }

    switch (method) {
      case "hello": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        const rawRole =
          typeof params.role === "string" && params.role.length > 0
            ? params.role
            : "agent";
        if (rawRole !== "agent" && rawRole !== "human") {
          return {
            error: 'role must be "agent" or "human"',
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (rawRole === "human") {
          if (!expectedHumanToken || !timingSafeTokenEqual(params.humanToken, expectedHumanToken)) {
            return {
              error: "Invalid or missing humanToken",
              error_code: "EGO_POLICY_BLOCKED",
            };
          }
          ident.role = "human";
        } else {
          ident.role = "agent";
        }
        ident.watchPause = ident.role === "human" && params.watchPause === true;
        const requestedPrincipal =
          typeof params.agentId === "string" && params.agentId.length > 0
            ? params.agentId
            : typeof params.principalId === "string" && params.principalId.length > 0
              ? params.principalId
              : "";
        ident.principalId =
          requestedPrincipal || (ident.role === "human" ? "human" : "default");
        ident.label =
          typeof params.agentLabel === "string" && params.agentLabel.length > 0
            ? params.agentLabel
            : ident.principalId;
        const result = {
          ok: true,
          principalId: ident.principalId,
          role: ident.role,
          defaultPolicy,
        };
        if (isPhase7) {
          result.protocolVersion = 1;
          result.capabilities = [...capabilities];
          result.paused = agentsPaused;
          result.pauseReason = pauseReason;
          result.pauseGeneration = pauseGeneration;
          result.hydrated = !hydrationPending;
          result.hydrationRequired = hydrationRequired;
          result.autoGuardEnabled = autoGuardEnabled;
          result.requireEphemeral = requireEphemeral;
          result.ephemeralSupported = ephemeralSupported;
        } else if (capabilities.length > 0) {
          result.capabilities = [...capabilities];
        }
        return { result };
      }

      case "getHostPolicyState": {
        if (!isPhase7) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        return { result: buildHostPolicyState(ident.role) };
      }

      case "setPauseState": {
        if (!isPhase7) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (ident.role !== "human") {
          return {
            error: "Human role required for setPauseState",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        if (typeof params.paused !== "boolean") {
          return {
            error: "paused must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        let revokedIds = [];
        if (params.paused) {
          agentsPaused = true;
          pauseGeneration += 1;
          pauseReason =
            typeof params.reason === "string" && params.reason.trim().length > 0
              ? params.reason.trim()
              : "human_paused";
          revokedIds = revokeActiveAgentSpaces(pauseReason);
        } else {
          agentsPaused = false;
          pauseReason = "";
        }
        notifyPauseObservers();
        return {
          result: {
            ok: true,
            paused: agentsPaused,
            pauseReason,
            pauseGeneration,
            revokedIds,
            failed: [],
            defaultPolicy,
            hydrated: !hydrationPending,
            hydrationRequired,
          },
        };
      }

      case "setAutoGuardPolicy": {
        if (!isPhase7) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (ident.role !== "human") {
          return {
            error: "Human role required for setAutoGuardPolicy",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        if (
          params.autoGuardEnabled !== undefined &&
          typeof params.autoGuardEnabled !== "boolean"
        ) {
          return {
            error: "autoGuardEnabled must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          params.requireEphemeral !== undefined &&
          typeof params.requireEphemeral !== "boolean"
        ) {
          return {
            error: "requireEphemeral must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (params.requireEphemeral === true && !ephemeralSupported) {
          return {
            error: "Ephemeral task isolation is unsupported on this host",
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        let nextDomains = sensitiveDomains;
        if (params.sensitiveDomains !== undefined) {
          const normalized = normalizeSensitiveDomainList(params.sensitiveDomains);
          if (!normalized) {
            return {
              error: "sensitiveDomains must be an array of strings",
              error_code: "EGO_INVALID_ARGUMENT",
            };
          }
          nextDomains = normalized;
        }
        if (params.autoGuardEnabled !== undefined) {
          autoGuardEnabled = params.autoGuardEnabled;
        }
        if (params.requireEphemeral !== undefined) {
          requireEphemeral = params.requireEphemeral;
        }
        sensitiveDomains = nextDomains;
        const autoGuardedIds = sweepAutoGuardAllSpaces();
        return {
          result: {
            ok: true,
            autoGuardEnabled,
            requireEphemeral,
            ephemeralSupported,
            sensitiveDomains: [...sensitiveDomains],
            autoGuardedIds,
          },
        };
      }

      case "hydratePolicyState": {
        if (!isPhase7) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (ident.role !== "human") {
          return {
            error: "Human role required for hydratePolicyState",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        // Strict validation before mutating state so invalid args leave host unhydrated (fail-closed).
        if (params.paused !== undefined && typeof params.paused !== "boolean") {
          return {
            error: "paused must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          params.pauseReason !== undefined &&
          typeof params.pauseReason !== "string"
        ) {
          return {
            error: "pauseReason must be a string",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          params.defaultPolicy !== undefined &&
          params.defaultPolicy !== "full" &&
          params.defaultPolicy !== "guarded"
        ) {
          return {
            error: "defaultPolicy must be 'full' or 'guarded'",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          params.autoGuardEnabled !== undefined &&
          typeof params.autoGuardEnabled !== "boolean"
        ) {
          return {
            error: "autoGuardEnabled must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          params.requireEphemeral !== undefined &&
          typeof params.requireEphemeral !== "boolean"
        ) {
          return {
            error: "requireEphemeral must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (params.requireEphemeral === true && !ephemeralSupported) {
          return {
            error: "Ephemeral task isolation is unsupported on this host",
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        let nextDomains = sensitiveDomains;
        if (params.sensitiveDomains !== undefined) {
          const normalized = normalizeSensitiveDomainList(params.sensitiveDomains);
          if (!normalized) {
            return {
              error: "sensitiveDomains must be an array of strings",
              error_code: "EGO_INVALID_ARGUMENT",
            };
          }
          nextDomains = normalized;
        }

        let revokedIds = [];
        if (params.paused === true) {
          agentsPaused = true;
          pauseGeneration = Math.max(pauseGeneration, 0) + 1;
          pauseReason =
            params.pauseReason && params.pauseReason.trim().length > 0
              ? params.pauseReason.trim()
              : pauseReason || "human_paused";
          revokedIds = revokeActiveAgentSpaces(pauseReason);
        } else if (params.paused === false) {
          agentsPaused = false;
          pauseReason = "";
        }
        if (params.defaultPolicy !== undefined) {
          defaultPolicy = params.defaultPolicy;
          defaultPolicyLockedByHuman = true;
        }
        if (params.autoGuardEnabled !== undefined) {
          autoGuardEnabled = params.autoGuardEnabled;
        }
        if (params.requireEphemeral !== undefined) {
          requireEphemeral = params.requireEphemeral;
        }
        sensitiveDomains = nextDomains;
        const autoGuardedIds = sweepAutoGuardAllSpaces();
        hydrationPending = false;
        if (typeof params.paused === "boolean") notifyPauseObservers();
        return {
          result: {
            ...buildHostPolicyState(ident.role),
            revokedIds,
            autoGuardedIds,
          },
        };
      }

      case "revokeSpace": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        const reason =
          typeof params.reason === "string" && params.reason.length > 0
            ? params.reason
            : "human_revoked";
        if (params.all) {
          if (ident.role !== "human") {
            return {
              error: "Human role required to revoke all spaces",
              error_code: "EGO_POLICY_BLOCKED",
            };
          }
          const revokedIds = [];
          for (const s of taskSpaces.values()) {
            if (s.ownership === "agent") {
              s.ownership = "agentDelegatedToUser";
              s.state = "user_in_control";
              s.userControlReason = reason;
              s.handOffReason = reason;
              s.agentActive = false;
              s.revoked = true;
              if (reason.startsWith("human_paused")) {
                s.revokedByPause = true;
              }
              detachSessionsForSpace(s.id);
              revokedIds.push(s.id);
            }
          }
          return { result: { ok: true, revokedIds, failed: [] } };
        }
        if (!space) {
          return {
            error: "Task space not found",
            error_code: "EGO_TASK_SPACE_NOT_FOUND",
          };
        }
        if (ident.role !== "human" && space.ownerPrincipal !== ident.principalId) {
          return {
            error: "Cannot revoke another principal's space",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        space.ownership = "agentDelegatedToUser";
        space.state = "user_in_control";
        space.userControlReason = reason;
        space.handOffReason = reason;
        space.agentActive = false;
        space.revoked = true;
        detachSessionsForSpace(space.id);
        return { result: { ok: true, revokedIds: [space.id], failed: [] } };
      }

      case "setSpacePolicy": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const policyMode = params.policyMode;
        if (policyMode !== "full" && policyMode !== "guarded") {
          return {
            error: "policyMode must be 'full' or 'guarded'",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          ident.role !== "human" &&
          space.policyLockedByHuman &&
          policyMode === "full"
        ) {
          return {
            error: "Space policy is locked by human",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        space.policyMode = policyMode;
        if (ident.role === "human") {
          space.policyLockedByHuman = policyMode === "guarded";
        }
        return {
          result: {
            ok: true,
            taskSpaceId: space.id,
            policyMode: space.policyMode,
            policyLockedByHuman: Boolean(space.policyLockedByHuman),
          },
        };
      }

      case "setDefaultPolicy": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (ident.role !== "human") {
          return {
            error: "Human role required for setDefaultPolicy",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        if (params.policyMode !== "full" && params.policyMode !== "guarded") {
          return {
            error: "policyMode must be 'full' or 'guarded'",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        defaultPolicy = params.policyMode;
        defaultPolicyLockedByHuman = true;
        return { result: { ok: true, defaultPolicy } };
      }

      case "openUserWindow": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (ident.role !== "human") {
          return {
            error: "Human role required for openUserWindow",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        return { result: { ok: true, windowId: nextWindowSeq++ } };
      }

      case "enableNetworkCapture": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        applyAutoGuardToSpace(space);
        space.networkCapture.enabled = params.enabled !== false;
        return {
          result: {
            ok: true,
            enabled: space.networkCapture.enabled,
          },
        };
      }

      case "getNetworkCaptures": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        applyAutoGuardToSpace(space);
        return {
          result: {
            ok: true,
            enabled: space.networkCapture.enabled,
            entryCount: space.networkCapture.entries.length,
            totalBytes: space.networkCapture.entries.reduce(
              (acc, e) => acc + (e.payloadBytes ?? 0),
              0,
            ),
            entries: space.networkCapture.entries.map((e) => ({
              ...e,
              headers: space.policyMode === "guarded" ? sanitizeHeaders(e.headers) : { ...e.headers },
            })),
          },
        };
      }

      case "clearNetworkCaptures": {
        if (!isPhase6OrNewer) {
          return {
            error: `Unknown method: ${method}`,
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        space.networkCapture.entries = [];
        return { result: { ok: true } };
      }

      case "getBrowserVersion":
        return {
          result: {
            currentVersion: browserVersion,
            updateAvailable: false,
          },
        };

      case "listProfiles":
        return {
          result: {
            profiles: profiles.map((p) => ({ ...p })),
          },
        };

      case "listTaskSpaces":
        return {
          result: {
            taskSpaces: Array.from(taskSpaces.values()).map(formatTaskSpaceSummary),
          },
        };

      case "createTaskSpace": {
        const name = params.name;
        const profileId = params.profileId ?? "Default";
        const profile = profiles.find((p) => p.id === profileId || p.name === profileId);
        if (!profile) {
          return {
            error: `Profile not found: ${profileId}`,
            error_code: "EGO_PROFILE_NOT_FOUND",
          };
        }
        for (const existing of taskSpaces.values()) {
          if (existing.name === name) {
            return {
              error: `Task space name already in use: ${name}`,
              error_code: "EGO_TASK_SPACE_NAME_IN_USE",
            };
          }
        }
        const id = nextSpaceId++;
        const requestedPolicy =
          params.policyMode === "guarded" || params.policyMode === "full"
            ? params.policyMode
            : undefined;
        if (params.policyMode !== undefined && !requestedPolicy) {
          return {
            error: 'policyMode must be "full" or "guarded"',
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          isPhase7 &&
          ident.role !== "human" &&
          defaultPolicy === "guarded" &&
          requestedPolicy === "full"
        ) {
          return {
            error: "Default policy is guarded; agent cannot create full space",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        const hasIsolation = Object.prototype.hasOwnProperty.call(
          params,
          "isolation",
        );
        const hasEphemeral = Object.prototype.hasOwnProperty.call(
          params,
          "ephemeral",
        );
        if (
          hasIsolation &&
          params.isolation !== "shared" &&
          params.isolation !== "ephemeral"
        ) {
          return {
            error: 'isolation must be "shared" or "ephemeral"',
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (hasEphemeral && typeof params.ephemeral !== "boolean") {
          return {
            error: "ephemeral must be a boolean",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        if (
          hasIsolation &&
          hasEphemeral &&
          (params.isolation === "ephemeral") !== params.ephemeral
        ) {
          return {
            error: "Conflicting isolation and ephemeral arguments",
            error_code: "EGO_INVALID_ARGUMENT",
          };
        }
        const explicitEphemeral = hasIsolation
          ? params.isolation === "ephemeral"
          : hasEphemeral
            ? params.ephemeral
            : undefined;
        let useEphemeral = explicitEphemeral === true;
        if (isPhase7 && ident.role !== "human" && requireEphemeral) {
          if (explicitEphemeral === false) {
            return {
              error:
                "Host policy requires ephemeral task isolation; shared isolation is blocked",
              error_code: "EGO_POLICY_BLOCKED",
            };
          }
          useEphemeral = true;
        }
        if (isPhase7 && useEphemeral && !ephemeralSupported) {
          return {
            error:
              "Ephemeral OTR profile is unavailable; refusing fallback to shared profile",
            error_code: "EGO_OPERATION_FAILED",
          };
        }
        const effectivePolicy = requestedPolicy ?? defaultPolicy;
        const spaceRecord = {
          id,
          taskId: name,
          name,
          profileId: profile.id,
          profileName: profile.name,
          ownership: "agent",
          createdBy: ident.role,
          ownerPrincipal: ident.principalId,
          state: "agent",
          agentActive: false,
          policyMode: effectivePolicy,
          policyLockedByHuman: defaultPolicyLockedByHuman && effectivePolicy === "guarded",
          ephemeral: useEphemeral,
          revoked: false,
          revokedByPause: false,
          autoGuarded: false,
          sensitiveMatch: null,
          userControlReason: "",
          handOffReason: "",
          networkCapture: { enabled: false, entries: [] },
          tabs: [],
        };
        createTabInSpace(spaceRecord);
        taskSpaces.set(id, spaceRecord);
        if (isPhase6OrNewer) {
          ident.selectedSpaceId = id;
        }
        return {
          result: {
            id,
            taskId: name,
            name,
            ...(isPhase6OrNewer
              ? {
                  policyMode: spaceRecord.policyMode,
                  ephemeral: spaceRecord.ephemeral,
                  isolation: spaceRecord.ephemeral ? "ephemeral" : "shared",
                }
              : {}),
          },
        };
      }

      case "selectTaskSpace": {
        const spaceId = params.taskSpaceId ?? params.id;
        if (spaceId === null || spaceId === undefined) {
          ident.selectedSpaceId = null;
          return { result: { id: null } };
        }
        if (typeof spaceId !== "number" || !taskSpaces.has(spaceId)) {
          return {
            error: `Task space not found: ${spaceId}`,
            error_code: "EGO_TASK_SPACE_NOT_FOUND",
          };
        }
        ident.selectedSpaceId = spaceId;
        return { result: { id: spaceId } };
      }

      case "claimTaskSpace": {
        const found = Array.from(taskSpaces.values()).find(
          (s) => s.taskId === params.taskId || s.name === params.taskId,
        );
        if (!found) {
          return {
            error: `Task space not found: ${params.taskId}`,
            error_code: "EGO_TASK_SPACE_NOT_FOUND",
          };
        }
        if (
          isPhase7 &&
          ident.role !== "human" &&
          found.ownerPrincipal &&
          found.ownerPrincipal !== ident.principalId
        ) {
          return {
            error: "Task space belongs to another principal",
            error_code: "EGO_TASK_SPACE_UNAVAILABLE",
          };
        }
        const revoked = checkRevokedByPause(ident, found);
        if (revoked) return revoked;
        if (isPhase7 && ident.role !== "human" && found.ownership !== "agent") {
          return {
            error: found.userControlReason || "user_in_control",
            error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
          };
        }
        return {
          result: {
            id: found.id,
            taskId: found.taskId,
            name: found.name,
            tabs: found.tabs.map((t) => ({
              targetId: t.targetId,
              url: t.url,
              title: t.title,
              active: t.active,
              index: t.index,
            })),
          },
        };
      }

      case "closeTaskSpace": {
        if (!space) {
          return {
            error: "No task space selected or task space not found",
            error_code: "EGO_TASK_SPACE_NOT_FOUND",
          };
        }
        taskSpaces.delete(space.id);
        detachSessionsForSpace(space.id);
        return { result: "1 task space closed." };
      }

      case "completeTaskSpace": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        space.state = "completed";
        return {
          result: {
            ok: true,
            taskSpaceId: space.id,
            summary: params.summary ?? "",
          },
        };
      }

      case "handOffTaskSpace": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        space.state = "user_in_control";
        space.ownership = "agentDelegatedToUser";
        space.userControlReason = params.reason || "manual_takeover";
        space.handOffReason = params.reason || "manual_takeover";
        return {
          result: {
            ok: true,
            reason: params.reason,
            detail: params.detail ?? "",
          },
        };
      }

      case "takeOverTaskSpace": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        space.state = "agent";
        space.ownership = "agent";
        space.userControlReason = "";
        space.handOffReason = "";
        return { result: { ok: true, taskSpaceId: space.id } };
      }

      case "setAgentTaskState": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        applyAutoGuardToSpace(space);
        space.agentActive = Boolean(params.active);
        return { result: { ok: true, active: space.agentActive } };
      }

      case "createTab": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        if (
          isPhase7 &&
          ident.role !== "human" &&
          space.policyMode === "guarded" &&
          isGuardedRestrictedUrl(params.url)
        ) {
          return {
            error: "Guarded policy blocks restricted URL",
            error_code: "EGO_POLICY_BLOCKED",
          };
        }
        const tab = createTabInSpace(space, params.url);
        applyAutoGuardToSpace(space);
        return {
          result: {
            targetId: tab.targetId,
            url: tab.url,
            title: tab.title,
            active: tab.active,
            index: tab.index,
          },
        };
      }

      case "listTabs": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        applyAutoGuardToSpace(space);
        return {
          result: {
            tabs: space.tabs.map((t) => ({
              targetId: t.targetId,
              url: t.url,
              title: t.title,
              active: t.active,
              index: t.index,
            })),
          },
        };
      }

      case "snapshot": {
        if (!space) {
          return {
            error: "Task space not selected",
            error_code: "EGO_TASK_SPACE_NOT_SELECTED",
          };
        }
        const revoked = checkRevokedByPause(ident, space);
        if (revoked) return revoked;
        applyAutoGuardToSpace(space);
        const activeTab = space.tabs.find((t) => t.active) || space.tabs[0];
        const title = activeTab?.title ?? "Mock Page";
        return {
          result: {
            content:
              `RootWebArea "${title}"\n` +
              `  heading "${title}" [level=1]\n` +
              `  button "Continue" [ref=1, loc=role:button[name="Continue"]]\n` +
              `  link "Learn more" [ref=2, loc=role:link[name="Learn more"]]\n`,
            refs: [
              {
                refId: 1,
                backendNodeId: 101,
                role: "button",
                name: "Continue",
                loc: 'role:button[name="Continue"]',
              },
              {
                refId: 2,
                backendNodeId: 102,
                role: "link",
                name: "Learn more",
                loc: 'role:link[name="Learn more"]',
              },
            ],
          },
        };
      }

      case "animationHighlightMouseToPosition": {
        if (isPhase7) {
          const revoked = checkRevokedByPause(ident, space);
          if (revoked) return revoked;
          if (space) applyAutoGuardToSpace(space);
        }
        return { result: { ok: true } };
      }

      default:
        return {
          error: `Unknown method: ${method}`,
          error_code: "EGO_OPERATION_FAILED",
        };
    }
  }

  const server = net.createServer((socket) => {
    clients.add(socket);
    clientIdentities.set(socket, {
      role: "agent",
      principalId: "default",
      label: "",
      selectedSpaceId: null,
    });
    const decoder = new FrameDecoder();

    socket.on("data", (chunk) => {
      let rawFrames;
      try {
        rawFrames = decoder.pushRaw(chunk);
      } catch (err) {
        sendFrame(socket, {
          id: null,
          error: err instanceof Error ? err.message : String(err),
          error_code: "EGO_INVALID_RESULT_PAYLOAD",
        });
        socket.destroy();
        return;
      }

      for (const rawBuf of rawFrames) {
        if (rawBuf.byteLength > 0 && rawBuf[0] === FAST_TAG_CDP) {
          handleCdp(socket, { message: rawBuf.toString("utf8", 1) });
          continue;
        }
        const frame = JSON.parse(rawBuf.toString("utf8"));
        if (frame.method === "sendCDPMessage") {
          handleCdp(socket, frame.params ?? {});
          continue;
        }
        if (typeof frame.method === "string") {
          const outcome = handleRpc(socket, frame.method, frame.params ?? {});
          if ("id" in frame) {
            sendFrame(socket, { id: frame.id, ...outcome });
          }
        }
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
      clientIdentities.delete(socket);
    });
    socket.on("error", () => {
      clients.delete(socket);
      clientIdentities.delete(socket);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  function setTabMetadata(spaceId, targetId, { url, title } = {}) {
    const space = taskSpaces.get(spaceId);
    if (!space) return false;
    const tab = targetId
      ? findTabByTargetId(space, targetId)
      : space.tabs[0];
    if (!tab) return false;
    if (typeof url === "string") tab.url = url;
    if (typeof title === "string") tab.title = title;
    // Simulates native UpdateSpaceTabsMetadataOnUiThread auto-guard trigger (no dashboard polling).
    applyAutoGuardToSpace(space);
    return true;
  }

  function injectNetworkCapture(spaceId, entry) {
    const space = taskSpaces.get(spaceId);
    if (!space) return false;
    const cloned = {
      ...entry,
      headers: space.policyMode === "guarded" ? sanitizeHeaders(entry.headers) : { ...(entry.headers ?? {}) },
    };
    space.networkCapture.entries.push(cloned);
    return true;
  }

  function getHostSnapshot() {
    return buildHostPolicyState("human");
  }

  async function close() {
    for (const socket of clients) {
      socket.destroy();
    }
    clients.clear();
    clientIdentities.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    endpoint,
    server,
    mode,
    recordedRpcCalls,
    recordedCdpCalls,
    taskSpaces,
    setTabMetadata,
    injectNetworkCapture,
    getHostSnapshot,
    close,
  };
}
