/**
 * Phase 7 isolated control, startup hydration, mock-host, dashboard UI, CLI,
 * and Tray parity regression tests.
 *
 * Strictly uses synthetic temporary directories and in-process mock IPC servers.
 * Never launches real Chromium, modifies real profiles, or opens visible windows.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  loadDashboardConfig,
  startDashboardUiServer,
} from "./dashboard-ui.mjs";
import { isAllowedSdkPath, resolveDefaultSdkPath, startRunnerDaemon } from "./daemon.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import {
  getDaemonLockPaths,
  hydrateHostPolicyState,
  loadStartupPolicyConfig,
  readPublicDaemonState,
} from "./launch-my-ego.mjs";
import {
  PHASE7_CAPABILITIES,
  startMockBrowserServer,
} from "./mock-browser-server.mjs";
import {
  DEFAULT_SENSITIVE_DOMAINS,
  EGO_ERROR_CODES,
  encodeFrame,
  FrameDecoder,
  IPC_CAPABILITIES,
  IPC_METHODS,
  redactSensitiveData,
  redactUrlTokens,
} from "./protocol.mjs";

const execFileAsync = promisify(execFile);

const RUNTIME_DIR = import.meta.dirname;
const CLI_MJS = path.join(RUNTIME_DIR, "my-ego-cli.mjs");
const TRAY_PS1 = path.join(RUNTIME_DIR, "tray-host.ps1");

function makePipeEndpoint(tag = "p7") {
  const rand = crypto.randomBytes(4).toString("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\my-ego-${tag}-${process.pid}-${rand}`;
  }
  return path.join(os.tmpdir(), `my-ego-${tag}-${process.pid}-${rand}.sock`);
}

async function createTempRoot(tag = "my-ego-p7-cp-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), tag));
}

function makeRawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw, json });
        });
      },
    );
    req.once("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function makeIsolatedEnv(root) {
  const stateDir = path.join(root, "state");
  const userDataDir = path.join(root, "UserData");
  const localAppData = path.join(root, "LocalAppData");
  const appData = path.join(root, "AppData");
  return {
    ...process.env,
    EGO_BROWSER_STATE_DIR: stateDir,
    MY_EGO_STATE_DIR: stateDir,
    MY_EGO_USER_DATA_DIR: userDataDir,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
  };
}

test("pause notifications preserve order, exclude reasons, and stop on agent role change", async () => {
  const humanToken = crypto.randomBytes(32).toString("hex");
  const pipe = makePipeEndpoint("event");
  const mock = await startMockBrowserServer(pipe, {phase7:true, humanToken});
  const events = [];
  const observer = await createEgoShim(pipe, {onPauseState: evt => events.push(evt)});
  const ctl = await createEgoShim(pipe);
  try {
    const hello = await observer.ego.hello({role:"human",humanToken});
    assert.ok(hello.capabilities.includes("pause_events_v1"));
    await ctl.ego.hello({role:"human",humanToken});
    await ctl.ego.setPauseState({paused:true, reason:"not for event subscribers"});
    await ctl.ego.setPauseState(false);
    await observer.ego.getHostPolicyState();
    assert.deepEqual(events, [{paused:true,pauseGeneration:1},{paused:false,pauseGeneration:1}]);
    await observer.ego.hello({role:"agent"});
    await ctl.ego.setPauseState(true);
    await observer.ego.getHostPolicyState();
    assert.equal(events.length, 2);
  } finally {
    await observer.close();
    await ctl.close();
    await mock.close();
  }
});

test("phase7 mock host: fail-closed hydration, auth enforcement, pause-all gate, revocation persistence, and guarded separation", async () => {
  const humanToken = crypto.randomBytes(32).toString("hex");
  const endpoint = makePipeEndpoint("p7-host");
  const mock = await startMockBrowserServer(endpoint, {
    phase7: true,
    humanToken,
    requireHydration: true,
    defaultPolicy: "full",
  });

  const agentShim = await createEgoShim(endpoint);
  const humanShim = await createEgoShim(endpoint);
  try {
    // 1. Hello advertises Phase 7 capabilities and unhydrated state.
    const agentHello = await agentShim.ego.hello({ role: "agent", agentLabel: "test-agent" });
    assert.equal(agentHello.ok, true);
    assert.equal(agentHello.hydrated, false);
    assert.equal(agentHello.hydrationRequired, true);
    assert.deepEqual(agentHello.capabilities, [...PHASE7_CAPABILITIES]);

    // 2. Unhydrated host rejects agent mutations with EGO_POLICY_BLOCKED (host_policy_hydration_pending).
    const unhydratedCreate = await agentShim.ego.createTaskSpace("blocked-unhydrated");
    assert.equal(unhydratedCreate.error_code, "EGO_POLICY_BLOCKED");
    assert.match(unhydratedCreate.error, /host_policy_hydration_pending/);

    // 3. Read-only policy state omits sensitiveDomains for agent role.
    const agentPolicyState = await agentShim.ego.getHostPolicyState();
    assert.equal(agentPolicyState.ok, true);
    assert.equal(agentPolicyState.hydrated, false);
    assert.equal(agentPolicyState.sensitiveDomainsCount, DEFAULT_SENSITIVE_DOMAINS.length);
    assert.equal("sensitiveDomains" in agentPolicyState, false);

    // 4. Invalid humanToken rejected; valid token required.
    const badHello = await humanShim.ego.hello({ role: "human", humanToken: "0".repeat(64) });
    assert.equal(badHello.error_code, "EGO_POLICY_BLOCKED");
    const goodHello = await humanShim.ego.hello({ role: "human", humanToken });
    assert.equal(goodHello.ok, true);
    assert.equal(goodHello.role, "human");

    // 5a. Client-side ego-shim strictly rejects invalid hydratePolicyState payload (stays unhydrated).
    assert.throws(
      () =>
        humanShim.ego.hydratePolicyState({
          paused: false,
          defaultPolicy: "invalid-mode",
        }),
      /defaultPolicy/,
    );
    assert.equal(mock.getHostSnapshot().hydrated, false);

    // 5b. Raw wire-level invalid hydratePolicyState payload MUST also be rejected by mock host (atomic fail-closed).
    const rawBadHydrate = await new Promise((resolve, reject) => {
      const sock = net.createConnection(endpoint, () => {
        sock.write(
          encodeFrame({
            id: 1,
            method: "hello",
            params: { role: "human", humanToken },
          }),
        );
        sock.write(
          encodeFrame({
            id: 2,
            method: "hydratePolicyState",
            params: { paused: false, defaultPolicy: "invalid-mode" },
          }),
        );
      });
      const dec = new FrameDecoder();
      sock.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.id === 2) {
            sock.destroy();
            resolve(msg);
          }
        }
      });
      sock.once("error", reject);
    });
    assert.equal(rawBadHydrate.error_code, "EGO_INVALID_ARGUMENT");
    assert.equal(mock.getHostSnapshot().hydrated, false);

    // 6. Valid hydratePolicyState unlocks host and returns sensitiveDomains to human role.
    const okHydrate = await humanShim.ego.hydratePolicyState({
      paused: false,
      defaultPolicy: "full",
      autoGuardEnabled: true,
      sensitiveDomains: [...DEFAULT_SENSITIVE_DOMAINS],
    });
    assert.equal(okHydrate.ok, true);
    assert.equal(okHydrate.hydrated, true);
    assert.ok(Array.isArray(okHydrate.sensitiveDomains));

    // 7. Agent creates a task space and opens a normal tab.
    const created = await agentShim.ego.createTaskSpace("active-task");
    assert.equal(typeof created.id, "number");
    assert.equal(created.policyMode, "full");

    // 8. Agent cannot pause/resume itself.
    const agentPauseTry = await agentShim.ego.setPauseState({ paused: true });
    assert.equal(agentPauseTry.error_code, "EGO_POLICY_BLOCKED");

    // 9. Human pauses all agents -> revokes active space WITHOUT altering defaultPolicy.
    const pausedRes = await humanShim.ego.setPauseState({
      paused: true,
      reason: "human_paused",
    });
    assert.equal(pausedRes.ok, true);
    assert.equal(pausedRes.paused, true);
    assert.equal(pausedRes.pauseGeneration, 1);
    assert.deepEqual(pausedRes.revokedIds, [created.id]);
    assert.equal(pausedRes.defaultPolicy, "full");

    // 10. While paused: new task creation and actions fail with EGO_AGENT_PAUSED.
    const createWhilePaused = await agentShim.ego.createTaskSpace("should-fail");
    assert.equal(createWhilePaused.error_code, "EGO_AGENT_PAUSED");
    agentShim.ego.useTaskSpace(created.id);
    const tabWhilePaused = await agentShim.ego.createTab("https://example.test/blocked");
    assert.equal(tabWhilePaused.error_code, "EGO_AGENT_PAUSED");

    // 11. setDefaultPolicy does NOT clear global pause gate.
    const polWhilePaused = await humanShim.ego.setDefaultPolicy({ policyMode: "guarded" });
    assert.equal(polWhilePaused.ok, true);
    assert.equal(mock.getHostSnapshot().paused, true);

    // 12. Explicit human resume clears global pause gate ONLY; old space stays revoked.
    const resumed = await humanShim.ego.setPauseState({ paused: false });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.defaultPolicy, "guarded");

    const claimOld = await agentShim.ego.claimTaskSpace("active-task");
    assert.equal(claimOld.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
    assert.match(claimOld.error, /human_paused_revoked/);

    agentShim.ego.useTaskSpace(created.id);
    const takeOverOld = await agentShim.ego.takeOverTaskSpace();
    assert.equal(takeOverOld.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");

    // New spaces after resume respect guarded defaultPolicy.
    const afterResume = await agentShim.ego.createTaskSpace("new-after-resume");
    assert.equal(typeof afterResume.id, "number");
    assert.equal(afterResume.policyMode, "guarded");
  } finally {
    await agentShim.close().catch(() => {});
    await humanShim.close().catch(() => {});
    await mock.close();
  }
});

test("phase7 mock host: native sensitive-domain auto-guard enforces background tabs and strips capture headers without polling", async () => {
  const humanToken = crypto.randomBytes(32).toString("hex");
  const endpoint = makePipeEndpoint("p7-autoguard");
  const mock = await startMockBrowserServer(endpoint, {
    phase7: true,
    humanToken,
    defaultPolicy: "full",
    autoGuardEnabled: true,
  });

  const agentShim = await createEgoShim(endpoint);
  try {
    const space = await agentShim.ego.createTaskSpace("bg-watch");
    assert.equal(space.policyMode, "full");
    await agentShim.ego.enableNetworkCapture({ taskSpaceId: space.id, enabled: true });

    // Inject a sensitive header before navigation triggers auto-guard.
    mock.injectNetworkCapture(space.id, {
      requestId: "r1",
      url: "https://example.test/api",
      headers: { Authorization: "Bearer super-secret", Cookie: "sid=123", "Content-Type": "application/json" },
      payloadBytes: 42,
    });

    // Simulate background tab metadata update (NO dashboard polling involved).
    const changed = mock.setTabMetadata(space.id, null, {
      url: "https://www.paypal.com/checkout",
      title: "PayPal Checkout",
    });
    assert.equal(changed, true);

    // Space is immediately locked to guarded natively.
    const listRes = await agentShim.ego.listTaskSpaces();
    const spaceSummary = listRes.taskSpaces.find((s) => s.id === space.id);
    assert.equal(spaceSummary.policyMode, "guarded");
    assert.equal(spaceSummary.autoGuarded, true);
    assert.equal(spaceSummary.policyLockedByHuman, true);
    assert.equal(spaceSummary.sensitiveMatch, "paypal.com");

    // Agent cannot relax guarded policy locked by native auto-guard.
    const relaxTry = await agentShim.ego.setSpacePolicy({
      taskSpaceId: space.id,
      policyMode: "full",
    });
    assert.equal(relaxTry.error_code, "EGO_POLICY_BLOCKED");

    // Buffered network capture headers are stripped of secrets.
    const caps = await agentShim.ego.getNetworkCaptures({ taskSpaceId: space.id });
    assert.equal(caps.entries.length, 1);
    assert.equal(caps.entries[0].headers.Authorization, undefined);
    assert.equal(caps.entries[0].headers.Cookie, undefined);
    assert.equal(caps.entries[0].headers["Content-Type"], "application/json");

    // Guarded CDP blocks Runtime.evaluate natively.
    const evalErr = await new Promise((resolve) => {
      agentShim.ego.onCDPMessage = (raw) => {
        const msg = JSON.parse(raw);
        if (msg.id === 99) resolve(msg);
      };
      agentShim.ego.sendCDPMessage(
        JSON.stringify({ id: 99, method: "Runtime.evaluate", params: { expression: "1+1" } }),
      );
    });
    assert.ok(evalErr.error);
    assert.equal(evalErr.error.data?.error_code, "EGO_POLICY_BLOCKED");
  } finally {
    await agentShim.close().catch(() => {});
    await mock.close();
  }
});

test("phase7 startup hydration & older-host negotiation: corrupt config fails closed and Phase 6 host rejects paused startup", async () => {
  const root = await createTempRoot("my-ego-p7-hydrate-");
  const userDataDir = path.join(root, "UserData");
  const humanToken = crypto.randomBytes(32).toString("hex");
  const p7Pipe = makePipeEndpoint("p7-hyd");
  const p6Pipe = makePipeEndpoint("p6-neg");

  try {
    await fsp.mkdir(userDataDir, { recursive: true });
    // Corrupt JSON MUST fail closed.
    await fsp.writeFile(
      path.join(userDataDir, "my-ego-dashboard-config.json"),
      "{not-valid-json",
      "utf8",
    );
    const corrupt = await loadStartupPolicyConfig(userDataDir);
    assert.equal(corrupt.configStatus, "corrupt");
    assert.equal(corrupt.paused, true);
    assert.equal(corrupt.pauseReason, "policy_load_failed");
    assert.equal(corrupt.defaultPolicy, "guarded");
    assert.equal(corrupt.autoGuardEnabled, true);

    // Phase 7 mock hydrates corrupt state as paused + guarded.
    const p7Mock = await startMockBrowserServer(p7Pipe, {
      phase7: true,
      humanToken,
      requireHydration: true,
    });
    try {
      const hyd = await hydrateHostPolicyState({
        browserPipe: p7Pipe,
        humanToken,
        policyConfig: corrupt,
      });
      assert.equal(hyd.ok, true);
      assert.equal(hyd.hydrated, true);
      assert.equal(p7Mock.getHostSnapshot().paused, true);
      assert.equal(p7Mock.getHostSnapshot().defaultPolicy, "guarded");
    } finally {
      await p7Mock.close();
    }

    // Older Phase 6 mock lacks policy_hydration_v1:
    // - unpaused default negotiates cleanly
    // - paused/corrupt config FAILS CLOSED
    const p6Mock = await startMockBrowserServer(p6Pipe, {
      phase6: true,
      humanToken,
    });
    try {
      const unpaused = await hydrateHostPolicyState({
        browserPipe: p6Pipe,
        humanToken,
        policyConfig: { paused: false, defaultPolicy: "full", autoGuardEnabled: true, configStatus: "default" },
      });
      assert.equal(unpaused.ok, true);
      assert.equal(unpaused.supported, false);
      assert.equal(unpaused.legacyHost, true);

      await assert.rejects(
        () =>
          hydrateHostPolicyState({
            browserPipe: p6Pipe,
            humanToken,
            policyConfig: corrupt,
          }),
        /policy_hydration_v1/,
      );
    } finally {
      await p6Mock.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 dashboard-ui: live vs saved status, native pause/resume, 0 polling setSpacePolicy, drift warnings, and legacy 501", async () => {
  const root = await createTempRoot("my-ego-p7-dash-");
  const stateDir = path.join(root, "run");
  const userDataDir = path.join(root, "UserData");
  const localAppData = path.join(root, "LocalAppData");
  const humanToken = crypto.randomBytes(32).toString("hex");
  const browserPipe = makePipeEndpoint("p7-dash-b");
  const runnerPipe = makePipeEndpoint("p7-dash-r");

  const mock = await startMockBrowserServer(browserPipe, {
    phase7: true,
    humanToken,
    defaultPolicy: "full",
    autoGuardEnabled: true,
  });

  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.writeFile(
    path.join(stateDir, "my-ego-runner.state.json"),
    JSON.stringify({ pid: process.pid, browserPipe, runnerPipe, humanToken }),
    "utf8",
  );

  const dashboard = await startDashboardUiServer({
    browserPipe,
    runnerPipe,
    stateDir,
    targetUserDataDir: userDataDir,
    localAppData,
  });

  try {
    // Agent creates a space on a sensitive domain before dashboard is even queried.
    const agent = await createEgoShim(browserPipe);
    try {
      const s = await agent.ego.createTaskSpace("pay-task");
      await agent.ego.createTab("https://www.stripe.com/payments");
      assert.equal(typeof s.id, "number");
    } finally {
      await agent.close();
    }

    const callsBefore = mock.recordedRpcCalls.filter((c) => c.method === "setSpacePolicy").length;
    const stateRes = await makeRawHttpRequest({
      port: dashboard.port,
      reqPath: "/api/state",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.connected, true);
    const callsAfter = mock.recordedRpcCalls.filter((c) => c.method === "setSpacePolicy").length;
    // Native auto-guard active -> dashboard polling MUST NOT mutate space policy.
    assert.equal(callsAfter, callsBefore);
    assert.equal(stateRes.json.taskSpaces[0].policyMode, "guarded");
    assert.equal(stateRes.json.taskSpaces[0].autoGuarded, true);

    // Pause All via dashboard uses native setPauseState and leaves defaultPolicy unchanged.
    const pauseRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      reqPath: "/api/pause-all",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "human_paused" }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.ok, true);
    assert.equal(pauseRes.json.nativePauseSupported, true);
    assert.equal(pauseRes.json.defaultPolicy, "full");
    assert.equal(mock.getHostSnapshot().paused, true);

    const savedAfterPause = await loadDashboardConfig(userDataDir, localAppData);
    assert.equal(savedAfterPause.paused, true);

    // Explicit resume via /api/resume-all leaves defaultPolicy unchanged and old space revoked.
    const resumeRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      reqPath: "/api/resume-all",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.ok, true);
    assert.equal(resumeRes.json.paused, false);
    assert.equal(mock.getHostSnapshot().paused, false);
    assert.equal(mock.getHostSnapshot().revokedByPauseCount, 1);

    // Verify /api/status never leaks humanToken or bearer tokens.
    const statusRes = await makeRawHttpRequest({
      port: dashboard.port,
      reqPath: "/api/status",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.includes(humanToken), false);
    assert.equal(statusRes.body.includes(dashboard.token), false);

    // Phase 6 older host: pause honestly reports nativePauseSupported: false, resume returns 501.
    const p6Pipe = makePipeEndpoint("p6-dash");
    const p6Mock = await startMockBrowserServer(p6Pipe, { phase6: true, humanToken });
    const p6Dash = await startDashboardUiServer({
      browserPipe: p6Pipe,
      runnerPipe,
      stateDir,
      targetUserDataDir: path.join(root, "UserDataP6"),
      localAppData,
      humanToken,
    });
    try {
      const p6Pause = await makeRawHttpRequest({
        port: p6Dash.port,
        method: "POST",
        reqPath: "/api/pause-all",
        headers: {
          Host: `127.0.0.1:${p6Dash.port}`,
          Authorization: `Bearer ${p6Dash.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(p6Pause.status, 200);
      assert.equal(p6Pause.json.nativePauseSupported, false);
      assert.equal(p6Pause.json.pauseGateActive, false);

      const p6Resume = await makeRawHttpRequest({
        port: p6Dash.port,
        method: "POST",
        reqPath: "/api/resume-all",
        headers: {
          Host: `127.0.0.1:${p6Dash.port}`,
          Authorization: `Bearer ${p6Dash.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(p6Resume.status, 501);
      assert.equal(p6Resume.json.ok, false);
    } finally {
      await p6Dash.close();
      await p6Mock.close();
    }
  } finally {
    await dashboard.close();
    await mock.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 redaction, protocol parity, daemon gate, CLI offline exit codes, and tray-host parity", async () => {
  const root = await createTempRoot("my-ego-p7-sec-");
  const env = makeIsolatedEnv(root);
  const stateDir = env.MY_EGO_STATE_DIR;
  const userDataDir = env.MY_EGO_USER_DATA_DIR;
  const secretToken = crypto.randomBytes(32).toString("hex");
  const runnerPipe = makePipeEndpoint("p7-sec-r");
  const browserPipe = makePipeEndpoint("p7-sec-b");

  try {
    // 1. Protocol constants match Phase 7 contract.
    assert.ok(EGO_ERROR_CODES.includes("EGO_AGENT_PAUSED"));
    assert.ok(IPC_METHODS.includes("getHostPolicyState"));
    assert.ok(IPC_METHODS.includes("setPauseState"));
    assert.ok(IPC_METHODS.includes("setAutoGuardPolicy"));
    assert.ok(IPC_METHODS.includes("hydratePolicyState"));
    assert.equal(IPC_CAPABILITIES.PAUSE_ALL_V1, "pause_all_v1");

    // 2. Redaction helpers strip secrets & query tokens cleanly.
    const redactedUrl = redactUrlTokens(`http://127.0.0.1:1234/?token=${secretToken}&ok=1`);
    assert.equal(redactedUrl.includes(secretToken), false);
    assert.match(redactedUrl, /token=REDACTED|ok=1/);
    assert.match(redactedUrl, /ok=1/);
    const redacted = redactSensitiveData({
      humanToken: secretToken,
      token: secretToken,
      url: `http://127.0.0.1:1234/?token=${secretToken}`,
      nested: { cookie: "sid=abc", password: "pw", safe: "yes" },
    });
    assert.equal(JSON.stringify(redacted).includes(secretToken), false);
    assert.equal(redacted.hasHumanToken, true);
    assert.equal(redacted.tokenPresent, true);
    assert.equal(redacted.nested.safe, "yes");
    assert.equal("cookie" in redacted.nested, false);
    assert.equal("password" in redacted.nested, false);

    // 3. readPublicDaemonState redacts disk state while preserving raw state file for internal auth.
    await fsp.mkdir(stateDir, { recursive: true });
    const { statePath } = getDaemonLockPaths(runnerPipe, stateDir);
    await fsp.writeFile(
      statePath,
      JSON.stringify({ pid: process.pid, browserPipe, runnerPipe, humanToken: secretToken }),
      "utf8",
    );
    const pub = await readPublicDaemonState(runnerPipe, stateDir);
    assert.equal(pub.hasHumanToken, true);
    assert.equal("humanToken" in pub, false);

    // 4. Daemon SDK resolution works independent of CWD.
    const sdkResolved = resolveDefaultSdkPath();
    assert.equal(typeof sdkResolved, "string");
    assert.equal(isAllowedSdkPath(sdkResolved, sdkResolved), true);

    // 5. Daemon started paused skips pre-warming and rejects rounds with EGO_AGENT_PAUSED.
    const mock = await startMockBrowserServer(browserPipe, {
      phase7: true,
      humanToken: secretToken,
      startPaused: true,
      pauseReason: "human_paused",
    });
    const daemon = await startRunnerDaemon({
      browserPipe,
      runnerPipe,
      humanToken: secretToken,
      initialPaused: true,
      initialPauseReason: "human_paused",
      hostPolicySupported: true,
      skipPrewarm: true,
    });
    try {
      const stats = daemon.getPoolStats();
      assert.equal(stats.hostPaused, true);
      assert.equal(stats.liveWorkers, 0);
      // Verify daemon rejects a real IPC round over runnerPipe with EGO_AGENT_PAUSED.
      const res = await new Promise((resolve, reject) => {
        import("node:net").then(({ default: net }) => {
          import("./protocol.mjs").then(({ encodeFrame, FrameDecoder }) => {
            const sock = net.createConnection(runnerPipe, () => {
              sock.write(encodeFrame({ code: "console.log('should-not-run')" }));
            });
            const dec = new FrameDecoder();
            sock.on("data", (chunk) => {
              const frames = dec.push(chunk);
              if (frames.length > 0) {
                sock.destroy();
                resolve(frames[0]);
              }
            });
            sock.once("error", reject);
          });
        });
      });
      assert.equal(res.exitCode, 1);
      assert.match(res.stderr, /EGO_AGENT_PAUSED/);
    } finally {
      await daemon.close();
      await mock.close();
    }

    // 6. CLI offline pause/resume exit 2 and redact humanToken.
    await fsp.mkdir(userDataDir, { recursive: true });
    await fsp.writeFile(
      path.join(userDataDir, "my-ego-dashboard-config.json"),
      "{corrupt",
      "utf8",
    );
    const cliPause = await execFileAsync(
      process.execPath,
      [CLI_MJS, "pause", "--json", "--browser-pipe", makePipeEndpoint("p7-offline-b"), "--state-dir", stateDir, "--user-data-dir", userDataDir],
      { env, timeout: 10000, windowsHide: true },
    ).catch((err) => ({ status: err.code, stdout: err.stdout, stderr: err.stderr }));
    assert.equal(cliPause.status, 2);
    assert.equal(String(cliPause.stdout).includes(secretToken), false);

    // 7. Tray parity flags + corrupt fail-closed + zero argv token leak (Windows only).
    if (process.platform === "win32") {
      const trayRes = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          TRAY_PS1,
          "--status",
          "-DryRun",
          "-Json",
          "-StateDir",
          stateDir,
          "-UserDataDir",
          userDataDir,
        ],
        { env: { ...env, MY_EGO_HUMAN_TOKEN: secretToken }, timeout: 10000, windowsHide: true },
      );
      const trayJson = JSON.parse(trayRes.stdout.trim());
      assert.equal(trayJson.ok, true);
      assert.equal(trayJson.dryRun, true);
      assert.equal(trayRes.stdout.includes(secretToken), false);
      assert.equal(JSON.stringify(trayJson.args ?? []).includes(secretToken), false);
      assert.equal(fs.existsSync(TRAY_PS1), true);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test(
  "phase7 tray-host: fresh non-existent APPDATA/LOCALAPPDATA creates no dirs and resolves bundled node.exe without PATH",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await createTempRoot("my-ego-p7-tray-");
    const freshLocal = path.join(root, "NonExistentLocalAppData");
    const freshAppData = path.join(root, "NonExistentAppData");
    const freshUserData = path.join(root, "NonExistentUserData");
    const freshState = path.join(root, "NonExistentState");
    const expectedStartup = path.join(
      freshAppData,
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
    );
    const psExe = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const noNodePath = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
    const env = {
      ...process.env,
      EGO_BROWSER_STATE_DIR: freshState,
      MY_EGO_STATE_DIR: freshState,
      MY_EGO_USER_DATA_DIR: freshUserData,
      LOCALAPPDATA: freshLocal,
      APPDATA: freshAppData,
      PATH: noNodePath,
    };

    try {
      // 1. Fresh non-existent APPDATA/LOCALAPPDATA: dry-run & status actions succeed without creating Startup dir.
      for (const actionFlags of [
        ["-DryRun", "-Json"],
        ["--status", "-DryRun", "-Json"],
        ["--install-autostart", "-DryRun", "-Json"],
        ["--uninstall-autostart", "-DryRun", "-Json"],
      ]) {
        const res = await execFileAsync(
          psExe,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            TRAY_PS1,
            ...actionFlags,
          ],
          { env, timeout: 10000, windowsHide: true },
        );
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.ok, true);
        if (parsed.startupDir) {
          assert.equal(
            path.resolve(parsed.startupDir),
            path.resolve(expectedStartup),
          );
        }
        assert.equal(fs.existsSync(expectedStartup), false);
        assert.equal(fs.existsSync(freshAppData), false);
        assert.equal(fs.existsSync(freshLocal), false);
      }

      // 2. End-to-end bundled node.exe resolution (<repoRoot>\node\node.exe and <repoRoot>\vendor\node\node.exe)
      //    with spaces + Unicode path and NO node on PATH.
      for (const relNodeDir of ["node", path.join("vendor", "node")]) {
        const bundleRoot = path.join(
          root,
          `my ego (${relNodeDir.replace(/[\\/]/g, "-")}) 中文`,
        );
        const runtimeDir = path.join(bundleRoot, "runtime");
        const nodeDir = path.join(bundleRoot, relNodeDir);
        const bundledNodeExe = path.join(nodeDir, "node.exe");
        await fsp.mkdir(runtimeDir, { recursive: true });
        await fsp.mkdir(nodeDir, { recursive: true });
        await fsp.copyFile(TRAY_PS1, path.join(runtimeDir, "tray-host.ps1"));
        try {
          await fsp.link(process.execPath, bundledNodeExe);
        } catch {
          await fsp.copyFile(process.execPath, bundledNodeExe);
        }
        await fsp.writeFile(
          path.join(runtimeDir, "dashboard-ui.mjs"),
          `console.log(JSON.stringify({ ok: true, execPath: process.execPath }));\n`,
          "utf8",
        );

        const res = await execFileAsync(
          psExe,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            path.join(runtimeDir, "tray-host.ps1"),
            "--status",
            "-Json",
          ],
          { env, timeout: 15000, windowsHide: true },
        );
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.ok, true);
        assert.equal(
          path.resolve(parsed.execPath),
          path.resolve(bundledNodeExe),
        );
        assert.equal(fs.existsSync(expectedStartup), false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);
