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

import {
  DEFAULT_SENSITIVE_DOMAINS,
  findSensitiveDomainMatch,
  loadDashboardConfig,
  openNewUserWindow,
  pauseAllAgents,
  resolveHumanToken,
  setDefaultSpacePolicy,
  startDashboardUiServer,
  toggleDefaultSpacePolicy,
} from "./dashboard-ui.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import { getDaemonLockPaths } from "./launch-my-ego.mjs";
import { startMockBrowserServer } from "./mock-browser-server.mjs";
import {
  checkWidevineStatus,
  copyWidevineCdmReadOnly,
  shredAndDeleteFile,
  shredLegacyPasswordsImportFile,
  startOnboardUiServer,
  syncProfileWithCompanionHistory,
  tryImportCookiesIntoRunningBrowser,
} from "./onboard-ui.mjs";
import {
  installCliShims,
  parseOnboardArgs,
  runOnboarding,
  runOnboardingCli,
} from "./onboard.mjs";
import { CHROME_WEBSTORE_UPDATE_URL } from "./profile-sync.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TRAY_SCRIPT = path.resolve(import.meta.dirname, "tray-host.ps1");
const PACKAGE_SCRIPT = path.resolve(REPO_ROOT, "scripts", "package-portable.ps1");
const EXTENSION_DIR = path.resolve(REPO_ROOT, "extensions", "chrome-sync-bridge");

function randomPipeName(prefix) {
  const suffix = crypto.randomBytes(6).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\${prefix}-${suffix}`
    : `/tmp/${prefix}-${suffix}.sock`;
}

async function createTempDir(prefix = "my-ego-hux-test-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeRawHttpRequest({
  port,
  method = "GET",
  path: reqPath = "/",
  headers = {},
  body = "",
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("onboard-ui: enforces 127.0.0.1, 256-bit Bearer/handoff auth, and Host/Origin/CSRF checks", async () => {
  const root = await createTempDir();
  const targetUserDataDir = path.join(root, "TargetUserData");
  const ui = await startOnboardUiServer({
    targetUserDataDir,
    localAppData: path.join(root, "LocalAppData"),
    discoverProfilesFn: async () => [],
  });

  try {
    assert.equal(ui.host, "127.0.0.1");
    assert.ok(ui.port > 0);
    assert.match(ui.token, /^[0-9a-f]{64}$/);

    // 1. Missing token -> 401
    const noAuthRoot = await makeRawHttpRequest({
      port: ui.port,
      path: "/",
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(noAuthRoot.status, 401);

    const noAuthApi = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(noAuthApi.status, 401);

    // 2. Wrong Bearer token -> 401
    const badAuth = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: "Bearer 0000",
      },
    });
    assert.equal(badAuth.status, 401);

    // 3. Forged Host header (DNS rebinding protection) -> 403
    const badHost = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: {
        Host: "evil.example:80",
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(badHost.status, 403);

    // 4. Cross-site Origin & Sec-Fetch-Site -> 403
    const badOrigin = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Origin: "https://evil.example",
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(badOrigin.status, 403);

    const crossSite = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        "Sec-Fetch-Site": "cross-site",
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(crossSite.status, 403);

    // 5. Query token must NOT work on /api/* endpoints -> 401
    const queryOnApi = await makeRawHttpRequest({
      port: ui.port,
      path: `/api/profiles?token=${ui.token}`,
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(queryOnApi.status, 401);

    // 6. Valid root handoff GET /?token=... -> 200 HTML
    const okHtml = await makeRawHttpRequest({
      port: ui.port,
      path: `/?token=${ui.token}`,
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(okHtml.status, 200);
    assert.match(okHtml.text, /my-ego Setup/);
  } finally {
    await ui.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard-ui: dashboard handoff uses a separate local credential on explicit request and shares the window lock", async () => {
  const root = await createTempDir();
  const windows = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let signal;
  const entered = new Promise((resolve) => { signal = resolve; });
  const options = {
    targetUserDataDir: path.join(root, "TargetUserData"),
    localAppData: path.join(root, "LocalAppData"),
    humanToken: "human-test-only",
    createShimFn: async () => ({
      ego: {
        async hello({ role, humanToken }) {
          assert.equal(role, "human");
          assert.equal(humanToken, "human-test-only");
          return { ok: true, role };
        },
        async openUserWindow(params) {
          windows.push(params);
          signal();
          await blocked;
          return { ok: true, url: params.url };
        },
      },
      async close() {},
    }),
  };
  const ui = await startOnboardUiServer(options);
  const request = (server = ui, body = {}, route = "/api/open-control", auth = true) =>
    makeRawHttpRequest({
      port: server.port, path: route, method: "POST",
      headers: {
        ...(auth ? { Authorization: "Bearer " + server.token } : {}),
        "Content-Type": "application/json", Origin: server.baseUrl,
      },
      body: JSON.stringify(body),
    });
  let control;
  try {
    const dry = await startOnboardUiServer({ ...options, dryRun: true });
    try {
      assert.equal((await request(dry)).status, 409);
    } finally { await dry.close(); }
    assert.equal((await request(ui, {}, "/api/open-control", false)).status, 401);
    for (const body of [{ url: "https://example.invalid" }, { targetUserDataDir: root }, [], null]) {
      assert.equal((await request(ui, body)).status, 400);
    }
    assert.equal(windows.length, 0);
    const opening = request();
    const early = await Promise.race([entered, opening]);
    assert.equal(early?.status, undefined);
    assert.equal((await request(ui, {}, "/api/start")).status, 409);
    assert.equal((await request()).status, 409);
    release();
    const response = await opening;
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, opened: true, alreadyRunning: true });
    control = new URL(windows[0].url);
    assert.equal(control.hostname, "127.0.0.1");
    assert.notEqual(control.port, String(ui.port));
    assert.notEqual(control.searchParams.get("token"), ui.token);
    assert.match(control.searchParams.get("token"), /^[0-9a-f]{64}$/);
    assert.equal((await makeRawHttpRequest({ port: control.port, path: "/" })).status, 401);
    const handoff = await makeRawHttpRequest({ port: control.port, path: control.pathname + control.search });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.text.includes(ui.token), false);
    assert.equal((await request()).status, 200);
    assert.equal(windows[1].url, windows[0].url);
    assert.equal((await request(ui, {}, "/api/start")).status, 200);
    assert.deepEqual(windows[2], {});
  } finally {
    release();
    await ui.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
  await assert.rejects(makeRawHttpRequest({ port: control.port }), { code: "ECONNREFUSED" });
});

test("onboard-ui: read-only browser discovery/sync, refusal to write real browser dirs, and guided cookie bridge counter", async () => {
  const root = await createTempDir();
  const fakeLocalAppData = path.join(root, "LocalAppData");
  const chromeUserData = path.join(fakeLocalAppData, "Google", "Chrome", "User Data");
  const targetUserDataDir = path.join(root, "MyEgoUserData");

  await fsp.mkdir(path.join(chromeUserData, "Default"), { recursive: true });
  const localStateJson = JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: "Main Profile", user_name: "user@example.com" },
      },
    },
  });
  await fsp.writeFile(path.join(chromeUserData, "Local State"), localStateJson);
  await fsp.writeFile(
    path.join(chromeUserData, "Default", "Bookmarks"),
    JSON.stringify({ version: 1, roots: {} }),
  );
  await fsp.writeFile(
    path.join(chromeUserData, "Default", "Preferences"),
    JSON.stringify({
      homepage: "https://example.org",
      extensions: {
        settings: {
          cjpalhdlnbpafiamejdnhcphjbkeiagm: {
            from_webstore: true,
            manifest: { name: "uBlock", update_url: CHROME_WEBSTORE_UPDATE_URL },
          },
        },
      },
    }),
  );
  const lockPath = path.join(chromeUserData, "LOCK");
  await fsp.writeFile(lockPath, "chrome-lock-sentinel");

  const ui = await startOnboardUiServer({
    targetUserDataDir,
    localAppData: fakeLocalAppData,
    discoverOptions: { localAppData: fakeLocalAppData, browsers: ["chrome"] },
  });

  try {
    // 1. Discover profiles strictly read-only
    const profRes = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/profiles",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.json.profiles.length, 1);
    assert.equal(profRes.json.profiles[0].browser, "chrome");
    assert.match(
      profRes.json.appBoundEncryptionNote,
      /App-Bound Encryption/i,
    );

    // 2. Refuse writing into real Chrome directory (even with explicit consent)
    const badSync = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeUserData,
        profileDir: "Default",
        targetUserDataDir: chromeUserData,
        items: ["bookmarks"],
        consent: true,
      }),
    });
    assert.equal(badSync.status, 500);
    assert.match(badSync.json.error, /Refusing to write/);

    // 2b. Phase 7 Option A: missing explicit consent MUST be rejected (400) with zero writes
    const noConsentSync = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeUserData,
        profileDir: "Default",
        items: ["bookmarks", "preferences", "extensions"],
      }),
    });
    assert.equal(noConsentSync.status, 400);
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "Bookmarks")), false);

    // 3. Valid explicit-consent import into isolated my-ego UserData dir
    const okSync = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeUserData,
        profileDir: "Default",
        items: ["bookmarks", "preferences", "extensions"],
        consent: true,
      }),
    });
    assert.equal(okSync.status, 200);
    assert.equal(okSync.json.report.items.bookmarks.synced, true);
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "Bookmarks")), true);
    assert.equal(await fsp.readFile(lockPath, "utf8"), "chrome-lock-sentinel");
    assert.equal(
      await fsp.readFile(path.join(chromeUserData, "Local State"), "utf8"),
      localStateJson,
    );

    // 4. Phase 7 Option A: Offline Cookie Bridge MUST report honest 503 failure (never fake success)
    const startBridge = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/cookie-bridge/start",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(startBridge.status, 200);
    assert.ok(startBridge.json.port > 0);
    assert.match(startBridge.json.token, /^[0-9a-f]{64}$/);

    const pushCookies = await makeRawHttpRequest({
      port: startBridge.json.port,
      method: "POST",
      path: "/import",
      headers: {
        Host: `127.0.0.1:${startBridge.json.port}`,
        Origin: "chrome-extension://cjpalhdlnbpafiamejdnhcphjbkeiagm",
        Authorization: `Bearer ${startBridge.json.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [
          {
            name: "session",
            value: "secret",
            domain: ".github.com",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
      }),
    });
    assert.equal(pushCookies.status, 503);
    assert.equal(pushCookies.json.ok, false);
    assert.equal(pushCookies.json.receivedCount, 1);
    assert.equal(pushCookies.json.importedCount, 0);
    assert.equal(pushCookies.json.failedCount, 1);

    const statusRes = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/cookie-bridge/status",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.lastMode, "failed_offline");
    assert.equal(statusRes.json.syncedSitesCount, 0);
    assert.equal(statusRes.json.transferredCookiesCount, 0);
    assert.equal(statusRes.json.failedCookiesCount, 1);
    assert.deepEqual(statusRes.json.domains, []);
  } finally {
    await ui.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard-ui: /api/import-passwords removed (404), native Password Manager guide rendered, and legacy my-ego-passwords-import.json auto-shredded", async () => {
  const root = await createTempDir();
  const targetUserDataDir = path.join(root, "MyEgoUserData");
  const localAppData = path.join(root, "LocalAppData");
  await fsp.mkdir(path.join(targetUserDataDir, ".staging"), { recursive: true });

  const legacyStore = path.join(targetUserDataDir, "my-ego-passwords-import.json");
  const legacyStagingCsv = path.join(targetUserDataDir, ".staging", "passwords-import-123.csv");
  await fsp.writeFile(legacyStore, JSON.stringify({ entries: [{ password: "secret" }] }), "utf8");
  await fsp.writeFile(legacyStagingCsv, "url,username,password\nhttps://a.test,u,p\n", "utf8");

  const ui = await startOnboardUiServer({
    targetUserDataDir,
    localAppData,
    discoverProfilesFn: async () => [],
  });

  try {
    // 1. Legacy plaintext password files automatically shredded on startup
    assert.equal(ui.legacyPasswordsShredded.shredded, true);
    assert.equal(fs.existsSync(legacyStore), false);
    assert.equal(fs.existsSync(legacyStagingCsv), false);

    // 2. HTML renders native Chromium Password Manager import guide (no CSV upload)
    const htmlRes = await makeRawHttpRequest({
      port: ui.port,
      path: `/?token=${ui.token}`,
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /chrome:\/\/password-manager\/settings/);
    assert.doesNotMatch(htmlRes.text, /\/api\/import-passwords/);

    // 3. /api/import-passwords returns 404 even with valid Bearer token
    const removedRes = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/import-passwords",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ csvText: "url,username,password\nhttps://x.test,u,p" }),
    });
    assert.equal(removedRes.status, 404);

    // 4. Direct shredAndDeleteFile & runOnboarding cleanup verification
    const tempSensitive = path.join(root, "temp-secret.json");
    await fsp.writeFile(tempSensitive, "super-secret-password", "utf8");
    const shredRes = await shredAndDeleteFile(tempSensitive);
    assert.equal(shredRes.shredded, true);
    assert.equal(fs.existsSync(tempSensitive), false);

    await fsp.writeFile(legacyStore, '{"entries":[]}', "utf8");
    const cliReport = await runOnboarding({
      nonInteractive: true,
      targetUserDataDir,
      discoverOptions: { localAppData, browsers: [] },
    });
    assert.equal(cliReport.legacyPasswordsShredded.shredded, true);
    assert.equal(fs.existsSync(legacyStore), false);

    // Idempotent when missing
    const second = await shredLegacyPasswordsImportFile(targetUserDataDir, localAppData);
    assert.equal(second.shredded, false);
    assert.equal(second.reason, "missing");
  } finally {
    await ui.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard-ui: Cookie Bridge uses dedicated temporary cookie-bridge space (never hijacks active agent space) and History companion WAL/journal sync", async () => {
  const root = await createTempDir();
  const fakeLocalAppData = path.join(root, "LocalAppData");
  const chromeUserData = path.join(fakeLocalAppData, "Google", "Chrome", "User Data");
  const sourceProfile = path.join(chromeUserData, "Default");
  const targetUserDataDir = path.join(root, "MyEgoUserData");

  try {
    // 1. Cookie Bridge isolation check
    const events = [];
    let cdpHandler = null;
    const activeAgentId = 10;
    const bridgeId = 20;
    let selectedSpaceId = null;

    const fakeShim = {
      ego: {
        async hello(params) {
          events.push({ op: "hello", params });
          return { ok: true, principalId: "human", role: "human", defaultPolicy: "full" };
        },
        async listTaskSpaces() {
          return {
            taskSpaces: [
              { id: activeAgentId, name: "active-agent-task", ownership: "agent" },
            ],
          };
        },
        async createTaskSpace(name) {
          events.push({ op: "createTaskSpace", name });
          selectedSpaceId = bridgeId;
          return { id: bridgeId, name };
        },
        useTaskSpace(id) {
          events.push({ op: "useTaskSpace", id });
          selectedSpaceId = id;
          return id;
        },
        async setSpacePolicy(params) {
          events.push({ op: "setSpacePolicy", params });
          return { ok: true, policyMode: params.policyMode };
        },
        async listTabs() {
          events.push({ op: "listTabs", selectedSpaceId });
          assert.equal(selectedSpaceId, bridgeId, "Must never list tabs of active agent space");
          return { tabs: [{ targetId: "bridge-tab-1", url: "about:blank" }] };
        },
        async closeTaskSpace() {
          events.push({ op: "closeTaskSpace", selectedSpaceId });
          assert.equal(selectedSpaceId, bridgeId, "Must only close temporary cookie-bridge space");
          return "1 task space closed.";
        },
        set onCDPMessage(fn) {
          cdpHandler = fn;
        },
        get onCDPMessage() {
          return cdpHandler;
        },
        sendCDPMessage(raw) {
          const msg = JSON.parse(raw);
          events.push({ op: "cdp", method: msg.method, params: msg.params });
          queueMicrotask(() => {
            if (msg.method === "Target.attachToTarget") {
              assert.equal(msg.params.targetId, "bridge-tab-1");
              cdpHandler?.(JSON.stringify({ id: msg.id, result: { sessionId: "sess-bridge" } }));
            } else if (msg.method === "Network.setCookie") {
              cdpHandler?.(JSON.stringify({ id: msg.id, result: { success: true } }));
            } else {
              cdpHandler?.(JSON.stringify({ id: msg.id, result: {} }));
            }
          });
        },
      },
      async close() {
        events.push({ op: "shimClose" });
      },
    };

    const outcome = await tryImportCookiesIntoRunningBrowser(
      "\\\\.\\pipe\\unused",
      [{ name: "sid", value: "abc", domain: ".example.com", path: "/" }],
      { createShimFn: async () => fakeShim, humanToken: "tok-123" },
    );

    assert.equal(outcome.mode, "cdp");
    assert.equal(outcome.taskSpaceId, bridgeId);
    assert.equal(outcome.createdTemp, true);
    assert.equal(outcome.succeeded, 1);
    assert.ok(events.some((e) => e.op === "createTaskSpace" && e.name === "cookie-bridge"));
    assert.ok(events.some((e) => e.op === "closeTaskSpace" && e.selectedSpaceId === bridgeId));
    assert.equal(events.some((e) => e.op === "useTaskSpace" && e.id === activeAgentId), false);

    // 2. Phase 7 Option A: mixed History-wal + History-journal is unsafe and MUST be refused;
    //    clean checkpointed History syncs safely and cleans up stale target companions.
    await fsp.mkdir(sourceProfile, { recursive: true });
    await fsp.mkdir(path.join(targetUserDataDir, "Default"), { recursive: true });
    await fsp.writeFile(path.join(sourceProfile, "History"), "SQLite format 3\0main");
    await fsp.writeFile(path.join(sourceProfile, "History-wal"), "wal-payload");
    await fsp.writeFile(path.join(sourceProfile, "History-journal"), "journal-payload");
    await fsp.writeFile(path.join(targetUserDataDir, "Default", "History-shm"), "stale-shm");
    await fsp.writeFile(path.join(targetUserDataDir, "Default", "History-journal"), "stale-journal");

    const reportMixed = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeUserData,
      sourceProfileDir: "Default",
      targetUserDataDir,
      items: ["history"],
      localAppData: fakeLocalAppData,
    });
    assert.equal(reportMixed.items.history.synced, false);
    assert.equal(reportMixed.items.history.skipped, true);
    assert.equal(reportMixed.items.history.reason, "mixed_wal_and_journal");
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "History")), false);

    // Once source is cleanly checkpointed (no -wal, no -journal):
    // - Default conflictStrategy="auto" preserves unowned existing Default dir untouched
    //   and writes to a non-colliding sibling profile dir (`reportClean.targetProfileDir`).
    await fsp.unlink(path.join(sourceProfile, "History-wal"));
    await fsp.unlink(path.join(sourceProfile, "History-journal"));
    const reportClean = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeUserData,
      sourceProfileDir: "Default",
      targetUserDataDir,
      items: ["history"],
      localAppData: fakeLocalAppData,
    });
    assert.equal(reportClean.items.history.synced, true);
    assert.notEqual(reportClean.targetProfileDir, "Default");
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "History-shm")), true);
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "History-journal")), true);
    assert.equal(
      await fsp.readFile(path.join(targetUserDataDir, reportClean.targetProfileDir, "History"), "utf8"),
      "SQLite format 3\0main",
    );
    assert.equal(reportClean.items.history.journalCopied, false);

    // - Explicit conflictStrategy="backup" replaces into `Default` and cleans stale target companions.
    const reportBackup = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeUserData,
      sourceProfileDir: "Default",
      targetUserDataDir,
      targetProfileDir: "Default",
      conflictStrategy: "backup",
      items: ["history"],
      localAppData: fakeLocalAppData,
    });
    assert.equal(reportBackup.items.history.synced, true);
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "History-shm")), false);
    assert.equal(fs.existsSync(path.join(targetUserDataDir, "Default", "History-journal")), false);
    assert.equal(reportBackup.items.history.journalCopied, false);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard-ui: Widevine CDM status check and read-only copy", async () => {
  const root = await createTempDir();
  const chromeAppDir = path.join(root, "ProgramFiles", "Google", "Chrome", "Application");
  const wvSrc = path.join(chromeAppDir, "132.0.1.0", "WidevineCdm");
  const wvDllDir = path.join(wvSrc, "_platform_specific", "win_x64");
  const targetUserDataDir = path.join(root, "MyEgoUserData");

  await fsp.mkdir(wvDllDir, { recursive: true });
  await fsp.writeFile(
    path.join(wvSrc, "manifest.json"),
    JSON.stringify({ version: "4.10.2891.0" }),
  );
  await fsp.writeFile(path.join(wvDllDir, "widevinecdm.dll"), "dummy-cdm");

  const statusBefore = await checkWidevineStatus({
    releaseDir: path.join(root, "EmptyRelease"),
    userDataDir: targetUserDataDir,
    searchRoots: [{ browser: "chrome", baseDir: chromeAppDir, kind: "app-versioned" }],
  });
  assert.equal(statusBefore.installedInMyEgo, false);
  assert.equal(statusBefore.sources.length, 1);
  assert.equal(statusBefore.sources[0].version, "4.10.2891.0");

  const copied = await copyWidevineCdmReadOnly({
    sourcePath: statusBefore.sources[0].path,
    targetUserDataDir,
    localAppData: path.join(root, "LocalAppData"),
  });
  assert.equal(copied.ok, true);
  assert.equal(copied.version, "4.10.2891.0");
  assert.equal(
    fs.existsSync(
      path.join(copied.targetPath, "_platform_specific", "win_x64", "widevinecdm.dll"),
    ),
    true,
  );
  // Source remained completely intact
  assert.equal(
    await fsp.readFile(path.join(wvDllDir, "widevinecdm.dll"), "utf8"),
    "dummy-cdm",
  );

  const statusAfter = await checkWidevineStatus({
    releaseDir: path.join(root, "EmptyRelease"),
    userDataDir: targetUserDataDir,
    searchRoots: [],
  });
  assert.equal(statusAfter.installedInMyEgo, true);
  assert.equal(statusAfter.version, "4.10.2891.0");

  await fsp.rm(root, { recursive: true, force: true });
});

test("dashboard-ui: enforces localhost security, live TaskSpace controls, Pause All, and sensitive-domain auto-guard persistence", async () => {
  const root = await createTempDir();
  const pipeName = randomPipeName("my-ego-dash-test");
  const targetUserDataDir = path.join(root, "MyEgoUserData");
  const mock = await startMockBrowserServer(pipeName);
  const dashboard = await startDashboardUiServer({
    browserPipe: pipeName,
    targetUserDataDir,
    localAppData: path.join(root, "LocalAppData"),
  });

  try {
    // 1. Auth & Host/Origin rejection
    const noToken = await makeRawHttpRequest({
      port: dashboard.port,
      path: "/api/state",
      headers: { Host: `127.0.0.1:${dashboard.port}` },
    });
    assert.equal(noToken.status, 401);

    const badHost = await makeRawHttpRequest({
      port: dashboard.port,
      path: "/api/state",
      headers: {
        Host: "evil.local:80",
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    assert.equal(badHost.status, 403);

    const badOrigin = await makeRawHttpRequest({
      port: dashboard.port,
      path: "/api/state",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Origin: "https://evil.example",
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    assert.equal(badOrigin.status, 403);

    // 2. Create two agent TaskSpaces on mock pipe (one normal, one sensitive domain)
    const client = await createEgoShim(pipeName);
    let normalId;
    let bankId;
    try {
      const s1 = await client.ego.createTaskSpace("research-task");
      normalId = s1.id;
      const s2 = await client.ego.createTaskSpace("paypal-checkout");
      bankId = s2.id;
      await client.ego.createTab("https://www.paypal.com/checkout");
    } finally {
      await client.close();
    }

    // 3. Edit sensitive-domain list & verify persistence (without defaultPolicy when legacy mock lacks setDefaultPolicy)
    const cfgSave = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      path: "/api/config",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        autoGuardEnabled: true,
        sensitiveDomains: [...DEFAULT_SENSITIVE_DOMAINS, "corp-sso.internal"],
      }),
    });
    assert.equal(cfgSave.status, 200);
    assert.ok(cfgSave.json.sensitiveDomains.includes("corp-sso.internal"));

    const reloaded = await loadDashboardConfig(targetUserDataDir);
    assert.ok(reloaded.sensitiveDomains.includes("corp-sso.internal"));
    assert.equal(
      findSensitiveDomainMatch("https://login.corp-sso.internal/auth", reloaded.sensitiveDomains),
      "corp-sso.internal",
    );

    // 4. GET /api/state lists TaskSpaces and flags sensitiveMatch
    const stateRes = await makeRawHttpRequest({
      port: dashboard.port,
      path: "/api/state",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.connected, true);
    assert.equal(stateRes.json.taskSpaces.length, 2);
    const bankSpace = stateRes.json.taskSpaces.find((s) => s.id === bankId);
    assert.ok(bankSpace);
    assert.equal(bankSpace.sensitiveMatch, "paypal.com");

    // 5. Take Over & Hand Off controls
    const takeOverRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      path: "/api/task-spaces/action",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ taskSpaceId: normalId, action: "takeOver" }),
    });
    assert.equal(takeOverRes.status, 200);

    const stateAfterTakeOver = await makeRawHttpRequest({
      port: dashboard.port,
      path: "/api/state",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
      },
    });
    const normalAfter = stateAfterTakeOver.json.taskSpaces.find((s) => s.id === normalId);
    assert.equal(normalAfter.ownerRole, "human");

    const handOffRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      path: "/api/task-spaces/action",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ taskSpaceId: normalId, action: "handOff" }),
    });
    assert.equal(handOffRes.status, 200);

    // 6. Pause All Agents against legacy mock (no revokeSpace) must NOT fake "paused"
    const pauseRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      path: "/api/pause-all",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(pauseRes.status, 502);
    assert.equal(pauseRes.json.ok, false);
    assert.equal(pauseRes.json.pausedCount, 0);
    assert.ok(Array.isArray(pauseRes.json.errors) && pauseRes.json.errors.length > 0);

    // 7. Close one TaskSpace
    const closeRes = await makeRawHttpRequest({
      port: dashboard.port,
      method: "POST",
      path: "/api/task-spaces/action",
      headers: {
        Host: `127.0.0.1:${dashboard.port}`,
        Authorization: `Bearer ${dashboard.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ taskSpaceId: normalId, action: "close" }),
    });
    assert.equal(closeRes.status, 200);
  } finally {
    await dashboard.close();
    await mock.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("dashboard-ui: Phase 6 humanToken auth (hello), real revokeSpace Pause All, setDefaultPolicy, openNewUserWindow, and honest failures", async () => {
  const root = await createTempDir();
  const stateDir = path.join(root, "run");
  const targetUserDataDir = path.join(root, "MyEgoUserData");
  const expectedToken = crypto.randomBytes(32).toString("hex");
  const runnerPipe = randomPipeName("my-ego-runner-p6");
  const browserPipe = randomPipeName("my-ego-browser-p6");

  try {
    // 1. Token resolution from my-ego-runner.state.json and daemon-<hash>.json
    await fsp.mkdir(stateDir, { recursive: true });
    const runnerStatePath = path.join(stateDir, "my-ego-runner.state.json");
    await fsp.writeFile(
      runnerStatePath,
      JSON.stringify({ browserPipe, runnerPipe, humanToken: expectedToken }),
      "utf8",
    );
    const resolvedFromRunnerState = await resolveHumanToken({
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
    });
    assert.equal(resolvedFromRunnerState, expectedToken);

    await fsp.unlink(runnerStatePath);
    const { statePath } = getDaemonLockPaths(runnerPipe, stateDir);
    await fsp.writeFile(
      statePath,
      JSON.stringify({ pid: process.pid, browserPipe, runnerPipe, humanToken: expectedToken }),
      "utf8",
    );
    const resolvedFromDaemonState = await resolveHumanToken({
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
    });
    assert.equal(resolvedFromDaemonState, expectedToken);

    // 2. Build mock Phase 6 shim tracking hello / revokeSpace / setDefaultPolicy / openUserWindow
    const rpcLog = [];
    let currentDefaultPolicy = "full";
    let failRevoke = false;
    let rejectAuth = false;

    const makePhase6Shim = async () => {
      let authedRole = "agent";
      return {
        ego: {
          async hello(params) {
            rpcLog.push({ method: "hello", params });
            if (rejectAuth || params?.humanToken !== expectedToken) {
              return { error: "Invalid humanToken", error_code: "EGO_POLICY_BLOCKED" };
            }
            authedRole = params.role || "agent";
            return {
              ok: true,
              principalId: "human",
              role: authedRole,
              defaultPolicy: currentDefaultPolicy,
            };
          },
          async listTaskSpaces() {
            rpcLog.push({ method: "listTaskSpaces", authedRole });
            return {
              taskSpaces: [
                { id: 1, taskId: "a1", name: "agent-1", ownership: "agent", state: "agent", policyMode: "full", tabCount: 1 },
                { id: 2, taskId: "a2", name: "agent-2", ownership: "agent", state: "agent", policyMode: "full", tabCount: 1 },
              ],
            };
          },
          useTaskSpace() {},
          async listTabs() {
            return { tabs: [{ targetId: "t1", title: "Docs", url: "https://example.com", active: true }] };
          },
          async revokeSpace(params) {
            rpcLog.push({ method: "revokeSpace", authedRole, params });
            if (authedRole !== "human") {
              return { error: "Human role required", error_code: "EGO_POLICY_BLOCKED" };
            }
            if (failRevoke) {
              return { error: "Revocation rejected by host", error_code: "EGO_POLICY_BLOCKED" };
            }
            return { ok: true, revokedIds: [1, 2], failed: [] };
          },
          async setDefaultPolicy(params) {
            rpcLog.push({ method: "setDefaultPolicy", authedRole, params });
            if (authedRole !== "human") {
              return { error: "Human role required", error_code: "EGO_POLICY_BLOCKED" };
            }
            currentDefaultPolicy = params.policyMode;
            return { ok: true, defaultPolicy: currentDefaultPolicy };
          },
          async openUserWindow(params) {
            rpcLog.push({ method: "openUserWindow", authedRole, params });
            return { ok: true, windowId: 99 };
          },
        },
        async close() {},
      };
    };

    const dashboard = await startDashboardUiServer({
      browserPipe,
      runnerPipe,
      stateDir,
      targetUserDataDir,
      localAppData: path.join(root, "LocalAppData"),
      createShimFn: makePhase6Shim,
    });

    try {
      // A. Pause All Agents calls hello + revokeSpace({ all: true, reason: "human_paused" }) + setDefaultPolicy({ policyMode: "guarded" })
      const pauseRes = await makeRawHttpRequest({
        port: dashboard.port,
        method: "POST",
        path: "/api/pause-all",
        headers: {
          Host: `127.0.0.1:${dashboard.port}`,
          Authorization: `Bearer ${dashboard.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.json.ok, true);
      assert.deepEqual(pauseRes.json.revokedIds, [1, 2]);
      assert.equal(pauseRes.json.pausedCount, 2);
      assert.equal(pauseRes.json.defaultPolicy, "guarded");
      assert.equal(currentDefaultPolicy, "guarded");

      const helloCall = rpcLog.find((r) => r.method === "hello");
      assert.ok(helloCall);
      assert.equal(helloCall.params.role, "human");
      assert.equal(helloCall.params.agentLabel, "my-ego-dashboard");
      assert.equal(helloCall.params.humanToken, expectedToken);

      const revokeCall = rpcLog.find((r) => r.method === "revokeSpace");
      assert.ok(revokeCall);
      assert.deepEqual(revokeCall.params, { all: true, reason: "human_paused" });

      // B. Toggle Default Policy calls real setDefaultPolicy({ policyMode: "full" })
      const toggleRes = await makeRawHttpRequest({
        port: dashboard.port,
        method: "POST",
        path: "/api/default-policy",
        headers: {
          Host: `127.0.0.1:${dashboard.port}`,
          Authorization: `Bearer ${dashboard.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ toggle: true }),
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(toggleRes.json.defaultPolicy, "full");
      assert.equal(toggleRes.json.browserApplied, true);
      assert.equal(currentDefaultPolicy, "full");

      // C. Open New Window calls real openUserWindow()
      const winRes = await makeRawHttpRequest({
        port: dashboard.port,
        method: "POST",
        path: "/api/open-window",
        headers: {
          Host: `127.0.0.1:${dashboard.port}`,
          Authorization: `Bearer ${dashboard.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(winRes.status, 200);
      assert.equal(winRes.json.ok, true);
      assert.ok(rpcLog.some((r) => r.method === "openUserWindow" && r.authedRole === "human"));

      // D. Failed revocation must NOT fake "paused"
      failRevoke = true;
      const failPauseRes = await makeRawHttpRequest({
        port: dashboard.port,
        method: "POST",
        path: "/api/pause-all",
        headers: {
          Host: `127.0.0.1:${dashboard.port}`,
          Authorization: `Bearer ${dashboard.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(failPauseRes.status, 403);
      assert.equal(failPauseRes.json.ok, false);
      assert.equal(failPauseRes.json.pausedCount, 0);
      failRevoke = false;

      // E. Bad humanToken rejects action cleanly
      await assert.rejects(
        () =>
          pauseAllAgents({
            createShimFn: makePhase6Shim,
            humanToken: "wrong-token",
            targetUserDataDir,
          }),
        /Invalid humanToken/i,
      );

      // F. Direct helpers & POST /api/config: toggleDefaultSpacePolicy & setDefaultSpacePolicy & openNewUserWindow
      // After step D fail-safe setDefaultPolicy("guarded"), currentDefaultPolicy is "guarded"
      assert.equal(currentDefaultPolicy, "guarded");
      const toggledToFull = await toggleDefaultSpacePolicy({
        createShimFn: makePhase6Shim,
        humanToken: expectedToken,
        targetUserDataDir,
      });
      assert.equal(toggledToFull.defaultPolicy, "full");
      assert.equal(currentDefaultPolicy, "full");

      const toggledToGuarded = await toggleDefaultSpacePolicy({
        createShimFn: makePhase6Shim,
        humanToken: expectedToken,
        targetUserDataDir,
      });
      assert.equal(toggledToGuarded.defaultPolicy, "guarded");
      assert.equal(currentDefaultPolicy, "guarded");

      const cfgSetFull = await makeRawHttpRequest({
        port: dashboard.port,
        method: "POST",
        path: "/api/config",
        headers: {
          Host: `127.0.0.1:${dashboard.port}`,
          Authorization: `Bearer ${dashboard.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ defaultPolicy: "full" }),
      });
      assert.equal(cfgSetFull.status, 200);
      assert.equal(cfgSetFull.json.defaultPolicy, "full");
      assert.equal(cfgSetFull.json.browserApplied, true);
      assert.equal(currentDefaultPolicy, "full");

      const setGuardedDirect = await setDefaultSpacePolicy({
        createShimFn: makePhase6Shim,
        policyMode: "guarded",
        humanToken: expectedToken,
        targetUserDataDir,
      });
      assert.equal(setGuardedDirect.defaultPolicy, "guarded");
      assert.equal(currentDefaultPolicy, "guarded");

      const openWinDirect = await openNewUserWindow({
        createShimFn: makePhase6Shim,
        humanToken: expectedToken,
        url: "https://example.org",
      });
      assert.equal(openWinDirect.ok, true);
    } finally {
      await dashboard.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard.mjs & chrome-sync-bridge: my-ego.cmd invokes runtime/my-ego-cli.mjs and --ui dry-run starts cleanly", async () => {
  const root = await createTempDir();
  const binDir = path.join(root, "bin");
  try {
    const shims = await installCliShims({ binDir });
    if (process.platform === "win32") {
      const cliShim = path.join(binDir, "my-ego.cmd");
      assert.ok(shims.shims.includes(cliShim));
      const text = await fsp.readFile(cliShim, "utf8");
      assert.match(text, /runtime[\\/]+my-ego-cli\.mjs/);
      assert.match(text, new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }

    const parsed = parseOnboardArgs(["--ui", "--dry-run", "--json"]);
    assert.equal(parsed.ui, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.json, true);

    const exitCode = await runOnboardingCli([
      "--ui",
      "--dry-run",
      "--json",
      "--target-user-data-dir",
      path.join(root, "TargetUserData"),
    ]);
    assert.equal(exitCode, 0);

    const popupHtml = await fsp.readFile(path.join(EXTENSION_DIR, "popup.html"), "utf8");
    const popupJs = await fsp.readFile(path.join(EXTENSION_DIR, "popup.js"), "utf8");
    assert.match(popupHtml, /App-Bound Encryption/);
    assert.match(popupHtml, /Step 1:/);
    assert.match(popupHtml, /<script src="popup\.js"><\/script>/);
    assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)/i);
    assert.match(popupJs, /formatBridgeHttpError/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("tray-host.ps1: PowerShell 5.1 syntax clean, -DryRun menu items verified, and autostart install/uninstall works in temp Startup dir", { skip: process.platform !== "win32" }, async () => {
  const root = await createTempDir();
  const startupDir = path.join(root, "Startup");
  const userDataDir = path.join(root, "UserData");

  try {
    // 1. PowerShell AST syntax check
    const parseCmd = [
      "$errs = $null;",
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${TRAY_SCRIPT.replace(/'/g, "''")}', [ref]$null, [ref]$errs);`,
      "if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
      "Write-Output 'AST_OK'",
    ].join(" ");
    const { stdout: astOut } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", parseCmd],
      { timeout: 10000, windowsHide: true },
    );
    assert.match(astOut, /AST_OK/);

    // 2. Tray -DryRun -Json
    const { stdout: dryOut } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        TRAY_SCRIPT,
        "-DryRun",
        "-Json",
        "-UserDataDir",
        userDataDir,
      ],
      { timeout: 10000, windowsHide: true },
    );
    const dryJson = JSON.parse(dryOut.trim());
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.ok(dryJson.menuItems.includes("Open New Window"));
    assert.ok(dryJson.menuItems.includes("Open Dashboard"));
    assert.ok(dryJson.menuItems.includes("Open Onboarding / Sync Chrome"));
    assert.ok(dryJson.menuItems.some((m) => m.startsWith("Toggle Default Policy")));
    assert.ok(dryJson.menuItems.includes("Pause All Agents"));
    assert.ok(dryJson.menuItems.includes("Quit"));

    // 3. --install-autostart -DryRun -Json
    const { stdout: autoDry } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        TRAY_SCRIPT,
        "--install-autostart",
        "-DryRun",
        "-Json",
        "-StartupDir",
        startupDir,
      ],
      { timeout: 10000, windowsHide: true },
    );
    const autoDryJson = JSON.parse(autoDry.trim());
    assert.equal(autoDryJson.ok, true);
    assert.equal(autoDryJson.dryRun, true);
    assert.equal(fs.existsSync(autoDryJson.shortcutPath), false);

    // 4. Real install & uninstall inside temp StartupDir
    const { stdout: autoInstall } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        TRAY_SCRIPT,
        "--install-autostart",
        "-Json",
        "-StartupDir",
        startupDir,
      ],
      { timeout: 10000, windowsHide: true },
    );
    const installJson = JSON.parse(autoInstall.trim());
    assert.equal(installJson.ok, true);
    assert.equal(fs.existsSync(installJson.shortcutPath), true);

    const { stdout: autoUninstall } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        TRAY_SCRIPT,
        "--uninstall-autostart",
        "-Json",
        "-StartupDir",
        startupDir,
      ],
      { timeout: 10000, windowsHide: true },
    );
    const uninstallJson = JSON.parse(autoUninstall.trim());
    assert.equal(uninstallJson.ok, true);
    assert.equal(uninstallJson.removed, true);
    assert.equal(fs.existsSync(installJson.shortcutPath), false);

    // 5. Verify non-blocking async wiring, openUserWindow, Pause All, and Win32 quote escaping
    const trayText = await fsp.readFile(TRAY_SCRIPT, "utf8");
    assert.match(trayText, /Invoke-AsyncNodeCli/);
    assert.match(trayText, /--open-new-window/);
    assert.match(trayText, /--toggle-default-policy/);
    assert.match(trayText, /--pause-all/);
    assert.match(trayText, /Format-Win32CommandLineArg/);
    assert.doesNotMatch(trayText, /& \$nodeExe \$dashboardScript/);

    const quoteTestCmd = [
      `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${TRAY_SCRIPT.replace(/'/g, "''")}', [ref]$null, [ref]$null);`,
      "$fnAst = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Format-Win32CommandLineArg' }, $true) | Select-Object -First 1;",
      ". ([scriptblock]::Create($fnAst.Extent.Text));",
      "$res = @{",
      "  empty = (Format-Win32CommandLineArg -Arg '');",
      "  quote = (Format-Win32CommandLineArg -Arg 'a\"b');",
      "  trail = (Format-Win32CommandLineArg -Arg 'C:\\dir with space\\');",
      "  pipe = (Format-Win32CommandLineArg -Arg '\\\\.\\pipe\\my-ego');",
      "};",
      "$res | ConvertTo-Json -Compress",
    ].join(" ");
    const { stdout: quoteOut } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", quoteTestCmd],
      { timeout: 10000, windowsHide: true },
    );
    const qJson = JSON.parse(quoteOut.trim());
    assert.equal(qJson.empty, '""');
    assert.equal(qJson.quote, '"a\\"b"');
    assert.equal(qJson.trail, '"C:\\dir with space\\\\"');
    assert.equal(qJson.pipe, "\\\\.\\pipe\\my-ego");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("package-portable.ps1: syntax check, repo -Check, and synthetic packaging excludes .pdb/.obj/.lib/.ninja", { skip: process.platform !== "win32" }, async () => {
  const root = await createTempDir();
  const fakeRepo = path.join(root, "fake-repo");
  const outZip = path.join(root, "out-portable.zip");
  const unpackDir = path.join(root, "unpacked");

  try {
    // 1. PowerShell AST syntax check
    const parseCmd = [
      "$errs = $null;",
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${PACKAGE_SCRIPT.replace(/'/g, "''")}', [ref]$null, [ref]$errs);`,
      "if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
      "Write-Output 'AST_OK'",
    ].join(" ");
    const { stdout: astOut } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", parseCmd],
      { timeout: 10000, windowsHide: true },
    );
    assert.match(astOut, /AST_OK/);

    // 2. Repo-level -Check -Json (non-destructive dry run)
    const { stdout: repoCheckOut } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        PACKAGE_SCRIPT,
        "-Check",
        "-Json",
      ],
      { timeout: 15000, windowsHide: true },
    );
    const repoCheck = JSON.parse(repoCheckOut.trim());
    assert.equal(repoCheck.ok, true);
    assert.equal(repoCheck.mode, "check");

    // 3. Synthetic end-to-end zip build & forbidden-extension filter check
    const rel = path.join(fakeRepo, "dist", "release");
    const rt = path.join(fakeRepo, "runtime");
    const ext = path.join(fakeRepo, "extensions", "chrome-sync-bridge");
    const outDir = path.join(fakeRepo, "out");
    await fsp.mkdir(path.join(rel, "locales"), { recursive: true });
    await fsp.mkdir(rt, { recursive: true });
    await fsp.mkdir(ext, { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });

    for (const f of ["chrome.exe", "chrome.dll", "icudtl.dat", "locales/en-US.pak", "chrome.pdb", "foo.obj", "bar.lib", "build.ninja", ".ninja_deps"]) {
      await fsp.writeFile(path.join(rel, f), "data");
    }
    for (const f of [
      "onboard.mjs", "onboard-ui.mjs", "dashboard-ui.mjs", "tray-host.ps1",
      "launch-my-ego.mjs", "daemon.mjs", "daemon-worker.mjs", "my-ego-cli.mjs",
      "ego-shim.mjs", "frame-pointer.mjs", "page-find.mjs", "protocol.mjs", "profile-sync.mjs", "control-view.mjs",
      "setup-view.mjs", "ui-shared.mjs", "local-paths.mjs", "uninstall.ps1",
    ]) {
      await fsp.writeFile(path.join(rt, f), "// stub");
    }
    for (const f of ["manifest.json", "popup.html", "popup.js"]) {
      await fsp.writeFile(path.join(ext, f), "{}");
    }
    await fsp.writeFile(path.join(outDir, "my-ego.exe"), "exe");
    await fsp.writeFile(path.join(fakeRepo, "README.md"), "# my-ego");
    await fsp.copyFile(path.join(import.meta.dirname, "..", "LICENSE"), path.join(fakeRepo, "LICENSE"));

    const { stdout: pkgOut } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        PACKAGE_SCRIPT,
        "-SourceRoot",
        fakeRepo,
        "-OutputZip",
        outZip,
        "-SkipSdkBundle",
        "-Json",
      ],
      { timeout: 15000, windowsHide: true },
    );
    const pkgJson = JSON.parse(pkgOut.trim());
    assert.equal(pkgJson.ok, true);
    assert.equal(pkgJson.stagedForbiddenCount, 0);
    assert.equal(pkgJson.excludedForbiddenCount, 5);
    assert.equal(pkgJson.hasLpacAclInstallCmd, true);
    assert.equal(pkgJson.hasNodePrereqDoc, true);
    assert.equal(fs.existsSync(outZip), true);

    await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -Path '${outZip.replace(/'/g, "''")}' -DestinationPath '${unpackDir.replace(/'/g, "''")}' -Force`,
      ],
      { timeout: 10000, windowsHide: true },
    );

    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", "chrome.exe")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "my-ego.exe")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "my-ego.cmd")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "install.cmd")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "uninstall.cmd")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "QUICKSTART.txt")), true);
    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", "chrome.pdb")), false);
    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", "foo.obj")), false);
    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", "bar.lib")), false);
    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", "build.ninja")), false);
    assert.equal(fs.existsSync(path.join(unpackDir, "dist", "release", ".ninja_deps")), false);

    const unpackedInstall = await fsp.readFile(path.join(unpackDir, "install.cmd"), "utf8");
    const unpackedMyEgoCmd = await fsp.readFile(path.join(unpackDir, "my-ego.cmd"), "utf8");
    const unpackedQuickstart = await fsp.readFile(path.join(unpackDir, "QUICKSTART.txt"), "utf8");
    assert.match(unpackedInstall, /\*S-1-15-2-2:\(OI\)\(CI\)\(RX\)/);
    assert.match(unpackedInstall, /Node\.js 20\+/);
    assert.match(unpackedMyEgoCmd, /Node\.js 20\+/);
    assert.match(unpackedQuickstart, /Node\.js 20\+/);
    assert.match(unpackedQuickstart, /\*S-1-15-2-2/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
