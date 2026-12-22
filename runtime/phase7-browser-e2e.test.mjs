/**
 * Phase 7 real-Chromium local-fixture end-to-end tests.
 *
 * This file is intentionally GATED by `MY_EGO_RUN_BROWSER_TESTS=1` so normal
 * non-browser CI runs skip it cleanly without spawning Chromium or opening any
 * visible window.
 *
 * To run on an isolated desktop after rebuilding `chrome.exe` and `my-ego.exe`:
 *   set MY_EGO_RUN_BROWSER_TESTS=1
 *   set MY_EGO_CHROME_EXE=<path-to-chrome.exe>
 *   node --test runtime\phase7-browser-e2e.test.mjs
 *
 * All state directories and user-data directories are isolated under `os.tmpdir()`
 * and cleaned up automatically. Only local `127.0.0.1` HTTP fixture pages are used.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { createEgoShim } from "./ego-shim.mjs";
import { launchMyEgo } from "./launch-my-ego.mjs";
import { resolveTestChromeExe } from "./local-paths.mjs";

const runCliProcess = promisify(execFile);

const RUN_BROWSER_TESTS = process.env.MY_EGO_RUN_BROWSER_TESTS === "1";
const CHROME_EXE = resolveTestChromeExe({ preferRelease: false });
const SDK_PATH =
  process.env.MY_EGO_SDK_PATH ||
  path.resolve(import.meta.dirname, "..", "vendor", "ego-browser", "dist", "out", "index.js");
const DEV_SDK_PATH = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "ego-lite",
  "package",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);

function resolveTestSdkPath() {
  if (fs.existsSync(SDK_PATH)) return SDK_PATH;
  return DEV_SDK_PATH;
}

function makePipeEndpoint(tag) {
  const rand = crypto.randomBytes(4).toString("hex");
  return `\\\\.\\pipe\\my-ego-p7-e2e-${tag}-${process.pid}-${rand}`;
}

async function startLocalFixtureServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/payment") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>QA payment demo</title></head><body><h1>Local payment fixture</h1></body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>Safe fixture</title></head><body><h1 id='status'>ok</h1></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test(
  "phase7-browser-e2e: a real notification prompt transfers only its own task to the user",
  { skip: !RUN_BROWSER_TESTS, timeout: 60_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-notify-"));
    const fixture = await startLocalFixtureServer();
    const browserPipe = makePipeEndpoint("permission");
    let session, agent, human;
    try {
      session = await launchMyEgo({
        browserExe: CHROME_EXE, browserPipe, runnerPipe: makePipeEndpoint("permission-runner"),
        userDataDir: path.join(root, "UserData"), stateDir: path.join(root, "run"),
        sdkPath: resolveTestSdkPath(),
        extraBrowserArgs: ["--no-startup-window", "--disable-background-networking", "--disable-sync"],
      });
      agent = await createEgoShim(browserPipe);
      human = await createEgoShim(browserPipe);
      const auth = await human.ego.hello({role:"human", humanToken:session.humanToken});
      assert.equal(auth.ok, true);
      const {ego} = agent;
      const task = await ego.createTaskSpace("notify");
      const other = await ego.createTaskSpace("unrelated");
      ego.useTaskSpace(task.id);
      const targetId = (await ego.listTabs()).tabs[0].targetId;
      const messages = [];
      ego.onCDPMessage = raw => messages.push(JSON.parse(raw));
      let sessionId, next = 0;
      const send = (method, params = {}) => {
        const id = ++next;
        ego.sendCDPMessage(JSON.stringify({id, sessionId, method, params}));
        return id;
      };
      const waitFor = async key => {
        const until = Date.now() + 6000;
        while (Date.now() < until) {
          const match = messages.find(m => m.id === key || m.method === key);
          if (match) {
            assert.equal(match.error, undefined);
            return match.result;
          }
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error("Missing CDP result " + key);
      };
      sessionId = (await waitFor(send("Target.attachToTarget", {targetId, flatten:true}))).sessionId;
      await waitFor(send("Page.enable"));
      await waitFor(send("Page.navigate", {url:fixture.baseUrl}));
      await waitFor("Page.loadEventFired");
      const permission = await waitFor(send("Runtime.evaluate", {
        expression:"Notification.permission", returnByValue:true,
      }));
      assert.equal(permission.result.value, "default");
      // Request only. No permission is granted and no notification is sent.
      send("Runtime.evaluate", {
        expression:"void Notification.requestPermission()", userGesture:true, returnByValue:true,
      });
      let changed;
      for (let i = 0; i < 75; i++) {
        changed = (await human.ego.listTaskSpaces()).taskSpaces.find(t => t.id === task.id);
        if (changed?.ownership !== "agent") break;
        await new Promise(r => setTimeout(r, 75));
      }
      assert.equal(changed?.ownership, "agentDelegatedToUser");
      const denied = await ego.listTabs();
      assert.equal(denied.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      assert.match(denied.error, /notification|permission_prompt/);
      ego.useTaskSpace(other.id);
      assert.equal((await ego.listTabs()).tabs.length, 1);
    } finally {
      await agent?.close();
      await human?.close();
      await session?.close();
      await fixture.close();
      await fsp.rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:250});
    }
  },
);

test(
  "phase7-browser-e2e: real Chromium pause-all gate, revocation persistence across resume, and native auto-guard without dashboard polling",
  { skip: !RUN_BROWSER_TESTS, timeout: 120_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-e2e-"));
    const userDataDir = path.join(root, "UserData");
    const stateDir = path.join(root, "run");
    const fixture = await startLocalFixtureServer();
    const browserPipe = makePipeEndpoint("main");
    const runnerPipe = makePipeEndpoint("runner");

    let session = null;
    try {
      session = await launchMyEgo({
        browserExe: CHROME_EXE,
        userDataDir,
        stateDir,
        browserPipe,
        runnerPipe,
        sdkPath: resolveTestSdkPath(),
        extraBrowserArgs: ["--no-startup-window"],
      });

      const humanShim = await createEgoShim(browserPipe);
      const agentShim = await createEgoShim(browserPipe);
      try {
        const helloHuman = await humanShim.ego.hello({
          role: "human",
          agentLabel: "browser-e2e",
          humanToken: session.humanToken,
        });
        assert.equal(helloHuman.ok, true);
        assert.equal(helloHuman.hydrated, true);
        assert.ok(helloHuman.capabilities.includes("pause_all_v1"));
        assert.ok(helloHuman.capabilities.includes("native_auto_guard_v1"));

        // Automation cannot open a visible human window, even when unpaused.
        const denied = await agentShim.ego.openUserWindow({ url: "about:blank" });
        assert.equal(denied.error_code, "EGO_POLICY_BLOCKED");

        // 1. Create active agent space on safe local fixture.
        const space = await agentShim.ego.createTaskSpace("e2e-agent");
        await agentShim.ego.createTab(`${fixture.baseUrl}/safe`);

        // 2. Native auto-guard triggers on /payment with ZERO dashboard polling.
        await agentShim.ego.createTab(`${fixture.baseUrl}/payment`);
        const spacesAfterPay = await humanShim.ego.listTaskSpaces();
        const paySpace = spacesAfterPay.taskSpaces.find((s) => s.id === space.id);
        assert.equal(paySpace.policyMode, "guarded");
        assert.equal(paySpace.autoGuarded, true);

        // 3. Human pause-all revokes space and blocks new task creation & actions.
        const paused = await humanShim.ego.setPauseState({
          paused: true,
          reason: "human_paused",
        });
        assert.equal(paused.ok, true);
        assert.ok(paused.revokedIds.includes(space.id));

        const blockedCreate = await agentShim.ego.createTaskSpace("blocked-by-pause");
        assert.equal(blockedCreate.error_code, "EGO_AGENT_PAUSED");

        // 4. Explicit human resume keeps old space permanently revoked.
        const resumed = await humanShim.ego.setPauseState({ paused: false });
        assert.equal(resumed.ok, true);
        const claimRevoked = await agentShim.ego.claimTaskSpace("e2e-agent");
        assert.equal(claimRevoked.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      } finally {
        await agentShim.close().catch(() => {});
        await humanShim.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
      await fixture.close();
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "phase7-browser-e2e: a brief pause cancels the current round and queued work even after an immediate resume",
  { skip: !RUN_BROWSER_TESTS, timeout: 60_000 },
  async () => {
    const {default: net} = await import("node:net");
    const {encodeFrame, FrameDecoder} = await import("./protocol.mjs");
    const {setTimeout: delay} = await import("node:timers/promises");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-queue-"));
    const runnerPipe = makePipeEndpoint("queue"), browserPipe = makePipeEndpoint("gate");
    const results = [];
    let session, human, release;
    const fixture = http.createServer((req, res) => {
      if (req.url === "/wait") {
        release = () => res.end("ready");
        return;
      }
      results.push(req.url);
      res.end("ok");
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + fixture.address().port;
    const run = (code) => new Promise((resolve, reject) => {
      const sock = net.createConnection(runnerPipe, () => {
        sock.write(encodeFrame({code, agentId:"queue-local"}));
      });
      const dec = new FrameDecoder();
      sock.once("error", reject);
      sock.setTimeout(15000, () => sock.destroy(new Error("Runner request timed out")));
      sock.on("data", bytes => {
        const [frame] = dec.push(bytes);
        if (!frame) return;
        sock.destroy();
        resolve(frame);
      });
    });
    const hit = name => 'await fetch(' + JSON.stringify(base + "/" + name) + ').then(r=>r.text());';
    const until = async fn => {
      for (let i = 0; i < 500; i++) {
        if (fn()) return;
        await delay(10);
      }
      throw Error("Runner did not reach the expected phase");
    };
    const work = [];
    try {
      session = await launchMyEgo({
        browserExe: CHROME_EXE, userDataDir: path.join(root,"UserData"), stateDir: path.join(root,"run"),
        browserPipe, runnerPipe, sdkPath: resolveTestSdkPath(),
        extraBrowserArgs: ["--no-startup-window", "--disable-background-networking", "--disable-sync"],
      });
      human = await createEgoShim(browserPipe);
      const hello = await human.ego.hello({role:"human",humanToken:session.humanToken});
      assert.equal(hello.hydrated, true);
      assert.ok(hello.capabilities.includes("pause_events_v1"));
      // No script has run yet. A completed idle pause must not cancel the first new request.
      assert.equal((await human.ego.setPauseState(true)).paused, true);
      assert.equal((await human.ego.setPauseState(false)).paused, false);
      await delay(100);
      work.push(run(hit("wait") + hit("old-running")));
      await until(() => release);
      work.push(run(hit("old-queued-one")), run(hit("old-queued-two")));
      await until(() => session.daemon.getPoolStats().queuedCount === 3);
      const paused = await human.ego.setPauseState({paused:true,reason:"human_paused"});
      assert.equal(paused.paused, true);
      const resumed = await human.ego.setPauseState({paused:false});
      assert.equal(resumed.paused, false);
      assert.equal(resumed.pauseGeneration, paused.pauseGeneration);
      await delay(200);
      release();
      const stale = await Promise.all(work);
      assert.deepEqual(results, [], "Work admitted before pause must not continue");
      for (const result of stale) {
        assert.equal(result.exitCode, 1);
        assert.match(result.stderr, /EGO_AGENT_PAUSED/);
      }
      const stats = session.daemon.getPoolStats();
      assert.equal(stats.abortedByPauseCount, 1);
      assert.equal(stats.queuedRejectCount, 2);
      const fresh = await run(hit("fresh"));
      assert.equal(fresh.exitCode, 0);
      assert.deepEqual(results, ["/fresh"]);
    } finally {
      release?.();
      await human?.close();
      await session?.close();
      fixture.closeAllConnections();
      await new Promise(resolve => fixture.close(resolve));
      await Promise.allSettled(work);
      await fsp.rm(root, {recursive:true,force:true,maxRetries:5,retryDelay:300});
    }
  },
);

test(
  "phase7-browser-e2e: corrupt policy config boots real Chromium fail-closed (paused + guarded)",
  { skip: !RUN_BROWSER_TESTS, timeout: 120_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-corrupt-"));
    const userDataDir = path.join(root, "UserData");
    const stateDir = path.join(root, "run");
    const browserPipe = makePipeEndpoint("corrupt");
    const runnerPipe = makePipeEndpoint("corrupt-r");

    let session = null;
    try {
      await fsp.mkdir(userDataDir, { recursive: true });
      await fsp.writeFile(
        path.join(userDataDir, "my-ego-dashboard-config.json"),
        "{broken-json",
        "utf8",
      );
      session = await launchMyEgo({
        browserExe: CHROME_EXE,
        userDataDir,
        stateDir,
        browserPipe,
        runnerPipe,
        sdkPath: resolveTestSdkPath(),
        extraBrowserArgs: ["--no-startup-window"],
      });

      const agentShim = await createEgoShim(browserPipe);
      try {
        const state = await agentShim.ego.getHostPolicyState();
        assert.equal(state.paused, true);
        assert.equal(state.defaultPolicy, "guarded");
        assert.equal(state.requireEphemeral, true);
        assert.equal(state.hydrated, true);
        const blocked = await agentShim.ego.createTaskSpace("should-be-blocked");
        assert.equal(blocked.error_code, "EGO_AGENT_PAUSED");
      } finally {
        await agentShim.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "phase7-browser-e2e: requireEphemeral applies to new tasks only and cannot be relaxed by an agent",
  { skip: !RUN_BROWSER_TESTS, timeout: 120_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-iso-"));
    const userDataDir = path.join(root, "UserData");
    const stateDir = path.join(root, "run");
    const fixture = await startLocalFixtureServer();
    const browserPipe = makePipeEndpoint("iso-main");
    const runnerPipe = makePipeEndpoint("iso-runner");

    let session = null;
    try {
      await fsp.mkdir(userDataDir, { recursive: true });
      await fsp.writeFile(
        path.join(userDataDir, "my-ego-dashboard-config.json"),
        JSON.stringify({
          paused: false,
          defaultPolicy: "full",
          autoGuardEnabled: true,
          requireEphemeral: false,
        }),
        "utf8",
      );

      session = await launchMyEgo({
        browserExe: CHROME_EXE,
        userDataDir,
        stateDir,
        browserPipe,
        runnerPipe,
        sdkPath: resolveTestSdkPath(),
        extraBrowserArgs: ["--no-startup-window"],
      });

      const humanShim = await createEgoShim(browserPipe);
      const agentShim = await createEgoShim(browserPipe);
      try {
        const hello = await humanShim.ego.hello({
          role: "human",
          agentLabel: "iso-e2e",
          humanToken: session.humanToken,
        });
        assert.equal(hello.ok, true);
        assert.ok(hello.capabilities.includes("task_isolation_v1"));
        assert.equal(hello.ephemeralSupported, true);
        assert.equal(hello.requireEphemeral, false);

        // Existing shared space stays shared after enabling requireEphemeral.
        const existingShared = await agentShim.ego.createTaskSpace("pre-existing-shared");
        assert.equal(existingShared.isolation, "shared");

        const enabled = await humanShim.ego.setAutoGuardPolicy({ requireEphemeral: true });
        assert.equal(enabled.ok, true);
        assert.equal(enabled.requireEphemeral, true);

        // Unprivileged agent cannot weaken isolation or pass explicit shared.
        const weaken = await agentShim.ego.setAutoGuardPolicy({ requireEphemeral: false });
        assert.equal(weaken.error_code, "EGO_POLICY_BLOCKED");
        const explicitShared = await agentShim.ego.createTaskSpace("blocked-shared", {
          isolation: "shared",
        });
        assert.equal(explicitShared.error_code, "EGO_POLICY_BLOCKED");

        // Omitted isolation is forced ephemeral (OTR).
        const forcedEph = await agentShim.ego.createTaskSpace("forced-otr");
        assert.equal(forcedEph.isolation, "ephemeral");
        await agentShim.ego.createTab(`${fixture.baseUrl}/safe`);

        // Per-space actual isolation reflects pre-existing shared vs new ephemeral.
        const list = await humanShim.ego.listTaskSpaces();
        const oldRow = list.taskSpaces.find((s) => s.id === existingShared.id);
        const newRow = list.taskSpaces.find((s) => s.id === forcedEph.id);
        assert.equal(oldRow.isolation, "shared");
        assert.equal(newRow.isolation, "ephemeral");

        // Human openUserWindow remains available while requireEphemeral is active.
        const userWin = await humanShim.ego.openUserWindow({ url: "about:blank" });
        assert.equal(userWin.ok, true);

        // Pause/resume and auto-guard toggle omitting requireEphemeral keep it true.
        await humanShim.ego.setPauseState({ paused: true, reason: "human_paused" });
        await humanShim.ego.setPauseState({ paused: false });
        await humanShim.ego.setAutoGuardPolicy({ autoGuardEnabled: false });
        const stateAfter = await humanShim.ego.getHostPolicyState();
        assert.equal(stateAfter.requireEphemeral, true);
      } finally {
        await agentShim.close().catch(() => {});
        await humanShim.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
      await fixture.close();
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "phase7-browser-e2e: CLI isolation prevents cookie and localStorage reuse between tasks and survives restart",
  { skip: !RUN_BROWSER_TESTS, timeout: 120_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-isostore-"));
    const opts = {
      browserExe: CHROME_EXE, userDataDir: path.join(root, "UserData"),
      stateDir: path.join(root, "run"), browserPipe: makePipeEndpoint("storage"),
      runnerPipe: makePipeEndpoint("storage-runner"), sdkPath: resolveTestSdkPath(),
      extraBrowserArgs: ["--no-startup-window", "--disable-background-networking"],
    };
    const fixture = await startLocalFixtureServer();
    const cli = async (...args) => {
      const { stdout } = await runCliProcess(process.execPath, [
        path.join(import.meta.dirname, "my-ego-cli.mjs"), "--browser-pipe", opts.browserPipe,
        "--runner-pipe", opts.runnerPipe, "--state-dir", opts.stateDir,
        "--user-data-dir", opts.userDataDir, "--no-auto-launch", ...args,
      ], {
        timeout: 25_000, windowsHide: true,
        env: { ...process.env, EGO_BROWSER_STATE_DIR: path.join(root, "sdk") },
      });
      return stdout;
    };
    const policy = async (...args) => JSON.parse(await cli("policy", ...args, "--json"));
    const access = async (name, tag) => {
      const log = await cli("-e", `
        const space = await taskSpace(${JSON.stringify(name)});
        try {
          const p = space.page("p1");
          await p.goto(${JSON.stringify(fixture.baseUrl + "/safe")});
          const observed = await p.evaluate((tag) => {
            const old = [document.cookie, localStorage.getItem("fixture")];
            if (tag) {
              document.cookie = "fixture=" + tag + "; path=/; max-age=3600";
              localStorage.setItem("fixture", tag);
            }
            return {old, now: [document.cookie, localStorage.getItem("fixture")]};
          }, ${JSON.stringify(tag)});
          cliLog("STORAGE=" + JSON.stringify(observed));
        } finally { await space.finish({keep: []}); }
      `);
      return JSON.parse(log.match(/STORAGE=(\{[^\n]+\})/)[1]);
    };
    let session;
    try {
      session = await launchMyEgo(opts);
      const shared = await access("store-shared", "shared");
      assert.deepEqual(shared.now, ["fixture=shared", "shared"]);
      const enabled = await policy("isolation", "ephemeral");
      assert.equal(enabled.requireEphemeralApplied, true);
      const one = await access("store-first", "one");
      assert.deepEqual(one.old, ["", null]);
      assert.deepEqual(one.now, ["fixture=one", "one"]);
      assert.deepEqual((await access("store-second", "two")).old, ["", null]);
      await assert.rejects(policy("isolation", "shared"), /--confirm-shared/);
      await policy("auto-guard", "on");
      await cli("pause", "--json");
      await session.close();
      session = null;
      session = await launchMyEgo(opts);
      const restored = await policy("show");
      assert.equal(restored.live.requireEphemeral, true);
      assert.equal(restored.live.paused, true);
      assert.equal(restored.saved.requireEphemeral, true);
      await cli("resume", "--json");
      assert.deepEqual((await access("store-after-restart", "")).old, ["", null]);
      const disabled = await policy("isolation", "shared", "--confirm-shared");
      assert.equal(disabled.requireEphemeral, false);
      assert.deepEqual((await access("store-original", "")).old, shared.now);
    } finally {
      await session?.close();
      await fixture.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
);

test(
  "phase7-browser-e2e: authenticated startup opens local control windows without putting credentials in browser arguments",
  { skip: !RUN_BROWSER_TESTS, timeout: 50_000 },
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-setup-"));
    const browserPipe = makePipeEndpoint("setup");
    let session;
    try {
      session = await launchMyEgo({
        browserExe: CHROME_EXE, browserPipe, runnerPipe: makePipeEndpoint("setup-r"),
        userDataDir: path.join(root, "UserData"), stateDir: path.join(root, "run"),
        sdkPath: resolveTestSdkPath(), openDashboard: true, openOnboard: true,
        extraBrowserArgs: ["--disable-background-networking", "--disable-sync"],
      });
      const args = session.child.spawnargs.join(" ");
      for (const secret of [session.humanToken, session.onboardUi.token, session.dashboardUi.token]) {
        assert.ok(secret && !args.includes(secret), "Detected a control credential in Chromium arguments");
      }
      assert.ok(!args.includes("?token="));
      const client = await createEgoShim(browserPipe);
      try {
        const denied = await client.ego.hello({role: "human", humanToken: "incorrect-fixture"});
        assert.equal(denied.error_code, "EGO_POLICY_BLOCKED");
        const accepted = await client.ego.hello({role: "human", humanToken: session.humanToken});
        assert.equal(accepted.role, "human");
        const {taskSpaces} = await client.ego.listTaskSpaces();
        assert.equal(taskSpaces.filter((s) => s.ownership === "user").length, 2);
      } finally {
        await client.close();
      }
    } finally {
      await session?.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
);
