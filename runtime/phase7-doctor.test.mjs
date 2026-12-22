import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { getDaemonLockPaths } from "./launch-my-ego.mjs";
import { runDoctor } from "./my-ego-cli.mjs";
import { IMPORT_META_FILENAME } from "./profile-sync.mjs";

const CLI_PATH = path.resolve(import.meta.dirname, "my-ego-cli.mjs");

async function makeTempSandbox(prefix) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const localAppData = path.join(root, "LocalAppData");
  const appData = path.join(root, "AppData");
  const userDataDir = path.join(root, "MyEgoUserData");
  const stateDir = path.join(root, "State");
  const egoStateDir = path.join(root, "EgoState");
  const tempDir = path.join(root, "Tmp");
  await Promise.all([
    fsp.mkdir(localAppData, { recursive: true }),
    fsp.mkdir(appData, { recursive: true }),
    fsp.mkdir(userDataDir, { recursive: true }),
    fsp.mkdir(stateDir, { recursive: true }),
    fsp.mkdir(egoStateDir, { recursive: true }),
    fsp.mkdir(tempDir, { recursive: true }),
  ]);
  return {
    root,
    localAppData,
    appData,
    userDataDir,
    stateDir,
    egoStateDir,
    tempDir,
    env: {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      TEMP: tempDir,
      TMP: tempDir,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      MY_EGO_USER_DATA_DIR: userDataDir,
      MY_EGO_STATE_DIR: stateDir,
      EGO_BROWSER_STATE_DIR: egoStateDir,
    },
    cleanup: () => fsp.rm(root, { recursive: true, force: true }),
  };
}

async function seedSyntheticExternalProfiles(localAppData) {
  const chromeRoot = path.join(localAppData, "Google", "Chrome", "User Data");
  const edgeRoot = path.join(localAppData, "Microsoft", "Edge", "User Data");
  const chromeDefault = path.join(chromeRoot, "Default");
  const edgeDefault = path.join(edgeRoot, "Default");
  await Promise.all([
    fsp.mkdir(chromeDefault, { recursive: true }),
    fsp.mkdir(edgeDefault, { recursive: true }),
  ]);
  await fsp.writeFile(
    path.join(chromeRoot, "Local State"),
    JSON.stringify({
      profile: { info_cache: { Default: { name: "Synthetic Chrome" } } },
    }),
  );
  await fsp.writeFile(
    path.join(edgeRoot, "Local State"),
    JSON.stringify({
      profile: { info_cache: { Default: { name: "Synthetic Edge" } } },
    }),
  );
  await fsp.writeFile(
    path.join(chromeDefault, "Preferences"),
    JSON.stringify({ profile: { name: "Synthetic Chrome" } }),
  );
  await fsp.writeFile(
    path.join(chromeDefault, "Bookmarks"),
    JSON.stringify({ roots: { bookmark_bar: { children: [] } } }),
  );
  await fsp.writeFile(
    path.join(edgeDefault, "Preferences"),
    JSON.stringify({ profile: { name: "Synthetic Edge" } }),
  );
}

async function seedSyntheticBinary(root, { withCodecMarkers = true } = {}) {
  const binDir = path.join(root, "fake-browser");
  await fsp.mkdir(binDir, { recursive: true });
  const exePath = path.join(binDir, "chrome.exe");
  const dllPath = path.join(binDir, "chrome.dll");
  await fsp.writeFile(exePath, "MZ-FAKE-CHROME-EXE");
  const markerPayload = withCodecMarkers
    ? "prefix H.264 / AVC middle AAC (Advanced Audio Coding) suffix"
    : "prefix NO_MEDIA_MARKERS suffix";
  await fsp.writeFile(dllPath, markerPayload);
  return { binDir, exePath, dllPath };
}

function makeLoopbackPipeName(label) {
  const rand = crypto.randomBytes(4).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\my-ego-p7doc-${label}-${process.pid}-${rand}`
    : path.join(os.tmpdir(), `my-ego-p7doc-${label}-${process.pid}-${rand}.sock`);
}

function startDummyPipeServer(pipeName) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.end();
    });
    server.once("error", reject);
    server.listen(pipeName, () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
}

function assertNoSensitiveLeak(text, extraForbidden = []) {
  assert.doesNotMatch(text, /https?:\/\//i, "output must not contain http(s) URLs");
  assert.doesNotMatch(text, /wss?:\/\//i, "output must not contain ws(s) URLs");
  assert.doesNotMatch(text, /file:\/\//i, "output must not contain file:// URLs");
  assert.doesNotMatch(
    text,
    /--(?:ego-)?(?:human-token|auth-token|token|secret)=/i,
    "output must not contain raw token flags",
  );
  assert.doesNotMatch(
    text,
    /"commandLine"\s*:/i,
    "output must not expose commandLine field",
  );
  assert.doesNotMatch(
    text,
    /"launchArgs"\s*:/i,
    "output must not expose launchArgs field",
  );
  for (const item of extraForbidden) {
    assert.ok(!text.includes(item), `output leaked forbidden value: ${item}`);
  }
}

test("phase7 doctor: no external browser profile discovery by default; --discover-profiles opts in", async () => {
  const sb = await makeTempSandbox("p7doc-disc-");
  const prevLocal = process.env.LOCALAPPDATA;
  try {
    await seedSyntheticExternalProfiles(sb.localAppData);
    const { exePath } = await seedSyntheticBinary(sb.root, { withCodecMarkers: true });
    const runnerPipe = makeLoopbackPipeName("nodisc-r");
    const browserPipe = makeLoopbackPipeName("nodisc-b");

    // Unit check: discoverProfilesFn must NOT be called when default (false)
    let discoverCalls = 0;
    const defaultReport = await runDoctor({
      browserPipe,
      runnerPipe,
      browserExe: exePath,
      userDataDir: sb.userDataDir,
      stateDir: sb.stateDir,
      discoverProfilesFn: async () => {
        discoverCalls += 1;
        return [{ browser: "chrome", profileDir: "Default" }];
      },
      queryProcessesFn: async () => ({ supported: true, rootPids: [], processes: [] }),
      checkLpacAclFn: () => true,
    });
    assert.equal(discoverCalls, 0);
    assert.equal(defaultReport.checks.profileSync.discoveryEnabled, false);
    assert.equal(defaultReport.checks.profileSync.discoveredSourceProfilesCount, null);
    assert.deepEqual(defaultReport.checks.profileSync.discoveredBrowsers, []);
    assert.equal(defaultReport.checks.widevine.externalDiscoveryEnabled, false);
    assert.deepEqual(defaultReport.checks.widevine.sources, []);
    assert.match(defaultReport.summary.profileSync, /external discovery disabled/i);

    // CLI default check (redirected LOCALAPPDATA has synthetic Chrome + Edge)
    const cliDefault = runCli(
      [
        "doctor",
        "--json",
        "--browser-pipe",
        browserPipe,
        "--runner-pipe",
        runnerPipe,
        "--browser-exe",
        exePath,
        "--user-data-dir",
        sb.userDataDir,
        "--state-dir",
        sb.stateDir,
      ],
      sb.env,
    );
    assert.equal(cliDefault.status, 0, cliDefault.stderr);
    const parsedDefault = JSON.parse(cliDefault.stdout);
    assert.equal(parsedDefault.checks.profileSync.discoveryEnabled, false);
    assert.equal(parsedDefault.checks.profileSync.discoveredSourceProfilesCount, null);
    assert.deepEqual(parsedDefault.checks.profileSync.discoveredBrowsers, []);
    assertNoSensitiveLeak(cliDefault.stdout);

    // CLI opt-in check with --discover-profiles
    const cliOptIn = runCli(
      [
        "doctor",
        "--discover-profiles",
        "--json",
        "--browser-pipe",
        browserPipe,
        "--runner-pipe",
        runnerPipe,
        "--browser-exe",
        exePath,
        "--user-data-dir",
        sb.userDataDir,
        "--state-dir",
        sb.stateDir,
      ],
      sb.env,
    );
    assert.equal(cliOptIn.status, 0, cliOptIn.stderr);
    const parsedOptIn = JSON.parse(cliOptIn.stdout);
    assert.equal(parsedOptIn.checks.profileSync.discoveryEnabled, true);
    assert.ok(parsedOptIn.checks.profileSync.discoveredSourceProfilesCount >= 2);
    assert.ok(parsedOptIn.checks.profileSync.discoveredBrowsers.includes("chrome"));
    assert.ok(parsedOptIn.checks.profileSync.discoveredBrowsers.includes("edge"));
    assertNoSensitiveLeak(cliOptIn.stdout);

    // Help documents --discover-profiles
    const helpRes = runCli(["help"], sb.env);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--discover-profiles/);
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    await sb.cleanup();
  }
});

test("phase7 doctor: sync status is unknown unless verified by valid migration metadata", async () => {
  const sb = await makeTempSandbox("p7doc-sync-");
  try {
    const { exePath } = await seedSyntheticBinary(sb.root, { withCodecMarkers: true });
    const defaultProfile = path.join(sb.userDataDir, "Default");
    await fsp.mkdir(defaultProfile, { recursive: true });
    await fsp.writeFile(
      path.join(defaultProfile, "Preferences"),
      JSON.stringify({ secret_pref: "DO_NOT_EXPOSE_PREF_CONTENT" }),
    );
    await fsp.writeFile(
      path.join(defaultProfile, "Bookmarks"),
      JSON.stringify({ roots: { secret_bm: "DO_NOT_EXPOSE_BM_CONTENT" } }),
    );

    const common = {
      browserPipe: makeLoopbackPipeName("sync-b"),
      runnerPipe: makeLoopbackPipeName("sync-r"),
      browserExe: exePath,
      userDataDir: sb.userDataDir,
      stateDir: sb.stateDir,
      queryProcessesFn: async () => ({ supported: true, rootPids: [], processes: [] }),
      checkLpacAclFn: () => true,
    };

    // 1. Preferences + Bookmarks WITHOUT import metadata => unknown, NOT synced
    const noMeta = await runDoctor(common);
    const ps1 = noMeta.checks.profileSync;
    assert.equal(ps1.syncStatus, "unknown");
    assert.equal(ps1.syncVerified, false);
    assert.equal(ps1.ok, false);
    assert.equal(ps1.hasSyncedPreferences, false);
    assert.equal(ps1.hasSyncedBookmarks, false);
    assert.equal(ps1.ownFiles.hasPreferences, true);
    assert.equal(ps1.ownFiles.hasBookmarks, true);
    assert.equal(ps1.ownFiles.hasImportMeta, false);
    assert.equal(ps1.migrationMeta.status, "missing");
    assert.match(noMeta.summary.profileSync, /^UNKNOWN/);
    assert.doesNotMatch(noMeta.summary.profileSync, /\bSYNCED\b/);
    assertNoSensitiveLeak(JSON.stringify(noMeta), [
      "DO_NOT_EXPOSE_PREF_CONTENT",
      "DO_NOT_EXPOSE_BM_CONTENT",
    ]);

    // 2. Corrupt/invalid import metadata => still unknown
    const metaPath = path.join(defaultProfile, IMPORT_META_FILENAME);
    await fsp.writeFile(metaPath, "{not-json");
    const badJsonMeta = await runDoctor(common);
    assert.equal(badJsonMeta.checks.profileSync.syncStatus, "unknown");
    assert.equal(badJsonMeta.checks.profileSync.ok, false);
    assert.equal(badJsonMeta.checks.profileSync.migrationMeta.status, "invalid");

    // 3. Partial/failed import metadata => still unknown
    await fsp.writeFile(
      metaPath,
      JSON.stringify({
        browser: "chrome",
        sourceProfileDir: "Default",
        strategy: "backup",
        status: "partial",
        importedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    const partialMeta = await runDoctor(common);
    assert.equal(partialMeta.checks.profileSync.syncStatus, "unknown");
    assert.equal(partialMeta.checks.profileSync.ok, false);
    assert.equal(
      partialMeta.checks.profileSync.migrationMeta.status,
      "incomplete_or_failed",
    );

    // 4. Valid successful import metadata => verified, without leaking fingerprint/source path
    const secretFingerprint = "FINGERPRINT_SECRET_XYZ_12345";
    const secretSourceDir = "PrivateSourceProfileDir_999";
    await fsp.writeFile(
      metaPath,
      JSON.stringify({
        browser: "chrome",
        sourceProfileDir: secretSourceDir,
        sourceFingerprint: secretFingerprint,
        strategy: "overwrite",
        importedAt: "2026-12-19T12:34:56.000Z",
      }),
    );
    const validMeta = await runDoctor(common);
    const ps4 = validMeta.checks.profileSync;
    assert.equal(ps4.syncStatus, "verified");
    assert.equal(ps4.syncVerified, true);
    assert.equal(ps4.ok, true);
    assert.equal(ps4.hasSyncedPreferences, true);
    assert.equal(ps4.hasSyncedBookmarks, true);
    assert.equal(ps4.migrationMeta.status, "verified");
    assert.equal(ps4.migrationMeta.verifiedProfileCount, 1);
    assert.deepEqual(ps4.migrationMeta.browsers, ["chrome"]);
    assert.match(validMeta.summary.profileSync, /^VERIFIED_META/);
    assertNoSensitiveLeak(JSON.stringify(validMeta), [
      secretFingerprint,
      secretSourceDir,
      "DO_NOT_EXPOSE_PREF_CONTENT",
      "DO_NOT_EXPOSE_BM_CONTENT",
    ]);
  } finally {
    await sb.cleanup();
  }
});

test("Windows static startup initializes a missing Shell LocalApplicationData before the first AppContainer launch", {
  skip: process.platform !== "win32",
}, async t => {
  const sb = await makeTempSandbox("my-ego-windows-home-");
  try {
    // Some managed systems redirect the Shell folder to a real user path.
    // Exercise the fixture only if Windows resolves this synthetic profile.
    const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$p=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData," +
      "[Environment+SpecialFolderOption]::DoNotVerify); " +
      "if($p -ne (Join-Path $env:USERPROFILE 'AppData\\Local')) {exit 42}",
    ], {env:sb.env,windowsHide:true,timeout:10000});
    if (probe.status === 42) return t.skip("Shell redirects outside the synthetic profile");
    assert.equal(probe.status, 0);
    const expected = path.join(sb.root, "AppData", "Local");
    assert.equal(fs.existsSync(expected), false);
    const entry = new URL("./launch-my-ego.mjs", import.meta.url).href;
    const r = spawnSync(process.execPath, ["--input-type=module","-e",
      "import {prepareWindowsLocalAppData as prepare} from " + JSON.stringify(entry) + "; prepare(); prepare();",
    ], {env:sb.env,windowsHide:true,encoding:"utf8",timeout:18000});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.statSync(expected).isDirectory());
    assert.deepEqual(await fsp.readdir(sb.userDataDir), []);
  } finally { await sb.cleanup(); }
});

test("phase7 doctor: sandbox score and codec markers are reported truthfully", async () => {
  const sb = await makeTempSandbox("p7doc-sc-");
  try {
    const withMarkers = await seedSyntheticBinary(path.join(sb.root, "with"), {
      withCodecMarkers: true,
    });
    const noMarkers = await seedSyntheticBinary(path.join(sb.root, "without"), {
      withCodecMarkers: false,
    });
    const browserPipe = makeLoopbackPipeName("sc-b");
    const runnerPipe = makeLoopbackPipeName("sc-r");

    const full4of4Procs = [
      {
        ProcessId: 100,
        ParentProcessId: 1,
        CommandLine: `chrome.exe --ego-pipe=${browserPipe} --ego-human-token=CMD_TOK_123456`,
      },
      {
        ProcessId: 101,
        ParentProcessId: 100,
        CommandLine: "chrome.exe --type=renderer",
      },
      {
        ProcessId: 102,
        ParentProcessId: 100,
        CommandLine: "chrome.exe --type=gpu-process",
      },
      {
        ProcessId: 103,
        ParentProcessId: 100,
        CommandLine:
          "chrome.exe --type=utility --utility-sub-type=storage.mojom.StorageService --service-sandbox-type=service",
      },
      {
        ProcessId: 104,
        ParentProcessId: 100,
        CommandLine:
          "chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService --service-sandbox-type=network",
      },
    ];

    // 1. Live 4/4 with ACL present + codec markers present
    const liveOk = await runDoctor({
      browserPipe,
      runnerPipe,
      browserExe: withMarkers.exePath,
      userDataDir: sb.userDataDir,
      stateDir: sb.stateDir,
      queryProcessesFn: async () => ({
        supported: true,
        rootPids: [100],
        processes: full4of4Procs,
      }),
      checkLpacAclFn: () => true,
    });
    assert.equal(liveOk.checks.sandbox.score, "4/4");
    assert.equal(liveOk.checks.sandbox.status, "switches_consistent");
    assert.equal(liveOk.checks.sandbox.osBoundaryVerified, false);
    assert.equal(
      liveOk.checks.sandbox.proofStrength,
      "heuristic_not_cryptographic_proof",
    );
    assert.match(liveOk.checks.sandbox.interpretation, /NOT cryptographic proof/i);
    assert.match(liveOk.summary.sandbox, /SWITCHES_CONSISTENT \[not OS proof\]/);
    assert.equal(liveOk.checks.codecs.markersFound, true);
    assert.equal(liveOk.checks.codecs.playbackVerified, false);
    assert.equal(liveOk.checks.codecs.status, "markers_found_unverified_playback");
    assert.match(liveOk.checks.codecs.note, /NOT playback proof/i);
    assert.match(liveOk.summary.codecs, /MARKERS_FOUND \(playback unverified\)/);
    assert.doesNotMatch(liveOk.summary.codecs, /H264_AAC_VERIFIED/);
    assertNoSensitiveLeak(JSON.stringify(liveOk), ["CMD_TOK_123456"]);

    const mixedServices = await runDoctor({
      browserPipe, runnerPipe, browserExe: withMarkers.exePath,
      userDataDir: sb.userDataDir, stateDir: sb.stateDir, checkLpacAclFn: () => true,
      queryProcessesFn: async () => ({
        supported:true, rootPids:[100],
        processes: [
          ...full4of4Procs.filter(p => p.ProcessId !== 103),
          {ProcessId:105, ParentProcessId:100, CommandLine:
            "chrome.exe --type=utility --utility-sub-type=unzip.mojom.Unzipper --service-sandbox-type=service"},
          {ProcessId:106, ParentProcessId:100, CommandLine:
            "chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService --service-sandbox-type=none"},
        ],
      }),
    });
    assert.equal(mixedServices.checks.sandbox.score, "2/4");
    assert.equal(mixedServices.checks.sandbox.passed4of4, false);
    assert.equal(mixedServices.checks.sandbox.sandboxes.storage, false);
    assert.equal(mixedServices.checks.sandbox.sandboxes.networkServiceCount, 2);
    assert.equal(mixedServices.checks.sandbox.sandboxes.networkFallbackCount, 1);
    assert.equal(mixedServices.checks.sandbox.sandboxes.networkSandboxType, "none");
    assert.ok(mixedServices.recoveryHints.some(h => h.includes("NetworkService") && h.includes("original profile")));

    // 2. Live 4/4 with missing ACL (Windows) => not ok
    if (process.platform === "win32") {
      const aclFail = await runDoctor({
        browserPipe,
        runnerPipe,
        browserExe: withMarkers.exePath,
        userDataDir: sb.userDataDir,
        stateDir: sb.stateDir,
        queryProcessesFn: async () => ({
          supported: true,
          rootPids: [100],
          processes: full4of4Procs,
        }),
        checkLpacAclFn: () => false,
      });
      assert.equal(aclFail.checks.sandbox.ok, false);
      assert.equal(aclFail.checks.sandbox.status, "inconsistent");
      assert.match(aclFail.checks.sandbox.interpretation, /ACL check failed/i);
    }

    // 3. Only missing --no-sandbox flags (no explicit network/storage sandbox switches) => NOT ok
    const flagsOnly = await runDoctor({
      browserPipe,
      runnerPipe,
      browserExe: noMarkers.exePath,
      userDataDir: sb.userDataDir,
      stateDir: sb.stateDir,
      queryProcessesFn: async () => ({
        supported: true,
        rootPids: [200],
        processes: [
          { ProcessId: 200, ParentProcessId: 1, CommandLine: "chrome.exe" },
          {
            ProcessId: 201,
            ParentProcessId: 200,
            CommandLine: "chrome.exe --type=renderer",
          },
          {
            ProcessId: 202,
            ParentProcessId: 200,
            CommandLine: "chrome.exe --type=gpu-process",
          },
        ],
      }),
      checkLpacAclFn: () => true,
    });
    assert.equal(flagsOnly.checks.sandbox.ok, false);
    assert.equal(flagsOnly.checks.sandbox.passed4of4, false);
    assert.equal(flagsOnly.checks.sandbox.status, "inconsistent");
    assert.equal(flagsOnly.checks.sandbox.score, "2/4");
    assert.equal(flagsOnly.checks.codecs.markersFound, false);
    assert.equal(flagsOnly.checks.codecs.playbackVerified, false);
    assert.equal(flagsOnly.checks.codecs.status, "markers_missing");
    assert.equal(flagsOnly.checks.codecs.ok, false);
  } finally {
    await sb.cleanup();
  }
});

test("phase7 doctor: live & offline JSON/human outputs show selected exe/profile without leaking tokens/cmdlines/URLs", async () => {
  const sb = await makeTempSandbox("p7doc-live-");
  const runnerPipe = makeLoopbackPipeName("live-r");
  const browserPipe = makeLoopbackPipeName("live-b");
  const runnerServer = await startDummyPipeServer(runnerPipe);
  const browserServer = await startDummyPipeServer(browserPipe);
  try {
    const { exePath } = await seedSyntheticBinary(sb.root, { withCodecMarkers: true });
    const fakeToken = "HUMAN_TOKEN_ULTRA_SECRET_777777";
    const fakeUrl = `http://127.0.0.1:45678/?token=${fakeToken}`;
    const fakeCmd = `chrome.exe --ego-human-token=${fakeToken} --remote-secret=XYZ`;
    const lockPaths = getDaemonLockPaths(runnerPipe, sb.stateDir);
    await fsp.mkdir(lockPaths.stateDir, { recursive: true });
    await fsp.writeFile(
      lockPaths.statePath,
      JSON.stringify({
        pid: process.pid,
        browserPid: process.pid,
        browserExe: exePath,
        userDataDir: sb.userDataDir,
        browserPipe,
        runnerPipe,
        humanToken: fakeToken,
        url: fakeUrl,
        commandLine: fakeCmd,
        launchArgs: ["--ego-human-token=" + fakeToken],
      }),
    );

    const mockShim = {
      ego: {
        getBrowserVersion: async () => "MyEgo-Mock/1.0",
        listTaskSpaces: async () => ({ taskSpaces: [{ id: 1 }, { id: 2 }] }),
        hello: async () => ({
          ok: true,
          role: "human",
          protocolVersion: 2,
          capabilities: ["pause_all_v1", "host_policy_state_v1"],
          paused: false,
          defaultPolicy: "guarded",
          autoGuardEnabled: true,
        }),
        getHostPolicyState: async () => ({
          ok: true,
          paused: false,
          defaultPolicy: "guarded",
          autoGuardEnabled: true,
          hydrated: true,
        }),
      },
      close: async () => {},
    };

    // Live runDoctor check
    const liveReport = await runDoctor({
      browserPipe,
      runnerPipe,
      stateDir: sb.stateDir,
      humanToken: fakeToken,
      createShimFn: async () => mockShim,
      queryProcessesFn: async () => ({
        supported: true,
        rootPids: [],
        processes: [],
        error: `Command failed: powershell -Command secret --ego-human-token=${fakeToken} https://example.invalid/debug?token=${fakeToken}`,
      }),
      checkLpacAclFn: () => true,
    });
    assert.equal(liveReport.diagnosticsMode, "live");
    assert.equal(liveReport.liveConnectivity, true);
    assert.equal(liveReport.checks.pipeConnectivity.ok, true);
    assert.equal(liveReport.checks.pipeConnectivity.browserVersion, "MyEgo-Mock/1.0");
    assert.equal(liveReport.checks.pipeConnectivity.taskSpaceCount, 2);
    assert.equal(liveReport.checks.releaseBinary.selectedExe, exePath);
    assert.equal(liveReport.checks.releaseBinary.selectedExeExists, true);
    assert.equal(liveReport.checks.releaseBinary.selectedExeSource, "running_daemon");
    assert.equal(liveReport.checks.profileSync.userDataDir, sb.userDataDir);
    assert.equal(liveReport.checks.profileSync.profileSource, "running_daemon");
    assert.match(liveReport.summary.selectedExecutable, /running_daemon/);
    assert.match(liveReport.summary.selectedProfile, /running_daemon/);
    assert.match(liveReport.checks.sandbox.queryError, /CMDLINE_REDACTED/);
    assertNoSensitiveLeak(JSON.stringify(liveReport), [
      fakeToken,
      "HUMAN_TOKEN_ULTRA_SECRET",
      "remote-secret",
      "powershell -Command secret",
    ]);

    // Offline CLI human & JSON outputs show selected exe/profile clearly and leak nothing
    const offlineRunner = makeLoopbackPipeName("off-r");
    const offlineBrowser = makeLoopbackPipeName("off-b");
    const offlineHuman = runCli(
      [
        "doctor",
        "--browser-pipe",
        offlineBrowser,
        "--runner-pipe",
        offlineRunner,
        "--browser-exe",
        exePath,
        "--user-data-dir",
        sb.userDataDir,
        "--state-dir",
        sb.stateDir,
        "--human-token",
        fakeToken,
      ],
      sb.env,
    );
    assert.equal(offlineHuman.status, 0, offlineHuman.stderr);
    assert.match(offlineHuman.stdout, /\(OFFLINE\)/);
    assert.match(offlineHuman.stdout, /selectedExecutable/);
    assert.match(offlineHuman.stdout, /selectedProfile/);
    assert.match(offlineHuman.stdout, /cli_flag_or_env/);
    assert.match(offlineHuman.stdout, /OFFLINE_UNVERIFIED/);
    assert.match(offlineHuman.stdout, /MARKERS_FOUND \(playback unverified\)/);
    assert.match(offlineHuman.stdout, /UNKNOWN/);
    assertNoSensitiveLeak(offlineHuman.stdout, [fakeToken]);

    const offlineJsonRes = runCli(
      [
        "doctor",
        "--json",
        "--browser-pipe",
        offlineBrowser,
        "--runner-pipe",
        offlineRunner,
        "--browser-exe",
        exePath,
        "--user-data-dir",
        sb.userDataDir,
        "--state-dir",
        sb.stateDir,
        "--human-token",
        fakeToken,
      ],
      sb.env,
    );
    assert.equal(offlineJsonRes.status, 0, offlineJsonRes.stderr);
    const offlineJson = JSON.parse(offlineJsonRes.stdout);
    assert.equal(offlineJson.diagnosticsMode, "offline");
    assert.equal(offlineJson.liveConnectivity, false);
    assert.equal(offlineJson.checks.releaseBinary.selectedExe, exePath);
    assert.equal(offlineJson.checks.releaseBinary.selectedExeSource, "cli_flag_or_env");
    assert.equal(offlineJson.checks.profileSync.userDataDir, sb.userDataDir);
    assert.equal(offlineJson.checks.profileSync.profileSource, "cli_flag_or_env");
    assertNoSensitiveLeak(offlineJsonRes.stdout, [fakeToken]);
  } finally {
    await closeServer(runnerServer);
    await closeServer(browserServer);
    await sb.cleanup();
  }
});
