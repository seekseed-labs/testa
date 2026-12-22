import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startFixtureServer } from "../bench/fixture-server.mjs";
import { startRunnerDaemon } from "./daemon.mjs";
import { launchMyEgo, readDaemonState } from "./launch-my-ego.mjs";
import {
  resolveTestChromeExe,
  resolveTestContentShellExe,
} from "./local-paths.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CONTENT_SHELL_EXE = resolveTestContentShellExe({ preferPerf: true });
const MY_EGO_CLI = path.join(REPO_ROOT, "out", "my-ego.exe");
const SDK_DIST_PATH = process.env.MY_EGO_SDK_PATH?.trim() ? path.resolve(process.env.MY_EGO_SDK_PATH.trim()) : path.resolve(
  REPO_ROOT,
  "..",
  "ego-lite",
  "package",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    child.kill("SIGKILL");
  }
}

function runCliAsync(args, { input = null, env = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(MY_EGO_CLI, args, {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: [input !== null ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
    if (input !== null) {
      child.stdin.end(input);
    }
  });
}

test(
  "daemon-cli: out/my-ego.exe drives warm daemon + real content_shell",
  { timeout: 60000 },
  async () => {
    assert.ok(fs.existsSync(CONTENT_SHELL_EXE), "Missing content_shell.exe");
    assert.ok(fs.existsSync(MY_EGO_CLI), "Missing out/my-ego.exe");

    const rand = crypto.randomBytes(4).toString("hex");
    const browserPipe = `\\\\.\\pipe\\my-ego-dtest-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-dtest-r-${process.pid}-${rand}`;
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-daemon-test-"),
    );
    const fixture = await startFixtureServer();

    const child = spawn(
      CONTENT_SHELL_EXE,
      [
        `--ego-pipe=${browserPipe}`,
        `--user-data-dir=${userDataDir}`,
        "--disable-background-networking",
        "--disable-field-trial-config",
        "--disable-gpu",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    let daemon = null;
    try {
      daemon = await startRunnerDaemon({ browserPipe, runnerPipe });

      // 1. Minimal cliLog call
      const r1 = await runCliAsync([
        "--runner-pipe",
        runnerPipe,
        "-e",
        'cliLog("HELLO_DAEMON");',
      ]);
      assert.equal(r1.status, 0, r1.stderr);
      assert.match(r1.stdout, /HELLO_DAEMON/);

      // 2. Full page evaluate + snapshot + Phase 3 helpers over warm daemon
      const code = `
        const task = await taskSpace("daemon-e2e");
        const page = task.page("p1");
        await enableNetworkCapture(task, { includeBody: true });
        await page.goto(${JSON.stringify(fixture.baseUrl + "/simple")});
        const sum = await page.evaluate("40 + 2");
        const snap = await page.snapshot();
        const d1 = await snapshotDiff(page, { scope: "full_page" });
        const d2 = await snapshotDiff(page, { scope: "full_page" });
        const caps = await getNetworkCaptures(task);
        await setSpacePolicy(task, "guarded");
        let evalBlocked = false;
        try { await page.evaluate("1+1"); } catch { evalBlocked = true; }
        await setSpacePolicy(task, "full");
        cliLog("P3_DAEMON=" + JSON.stringify({
          sum,
          hasBtn: snap.includes("Primary Action"),
          d2Unchanged: Boolean(d2?.unchanged),
          capCount: (caps?.entries || []).length,
          evalBlocked,
          d1Len: JSON.stringify(d1).length,
        }));
        await task.finish({ keep: [] });
      `;
      const r2 = await runCliAsync(["--runner-pipe", runnerPipe, "-e", code]);
      assert.equal(r2.status, 0, r2.stderr);
      const r2Match = r2.stdout.match(/P3_DAEMON=(\{[^\n]+\})/);
      assert.ok(r2Match, `Missing P3_DAEMON line in stdout: ${r2.stdout}`);
      const r2Obj = JSON.parse(r2Match[1]);
      assert.equal(r2Obj.sum, 42);
      assert.equal(r2Obj.hasBtn, true);
      assert.equal(r2Obj.d2Unchanged, true);
      assert.ok(r2Obj.capCount >= 1);
      assert.equal(r2Obj.evalBlocked, true);

      // 3. Error exitCode propagation
      const r3 = await runCliAsync([
        "--runner-pipe",
        runnerPipe,
        "-e",
        'throw new Error("boom");',
      ]);
      assert.equal(r3.status, 1);
      assert.match(r3.stderr, /boom/);
    } finally {
      if (daemon) await daemon.close().catch(() => {});
      killProcessTree(child);
      await fixture.close().catch(() => {});
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "daemon-cli: out/my-ego.exe nodejs --sdk-path reads stdin heredoc end-to-end",
  { timeout: 60000 },
  async () => {
    assert.ok(fs.existsSync(CONTENT_SHELL_EXE), "Missing content_shell.exe");
    assert.ok(fs.existsSync(MY_EGO_CLI), "Missing out/my-ego.exe");
    assert.ok(fs.existsSync(SDK_DIST_PATH), "Missing ego-browser SDK dist");

    const rand = crypto.randomBytes(4).toString("hex");
    const browserPipe = `\\\\.\\pipe\\my-ego-ntest-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-ntest-r-${process.pid}-${rand}`;
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-nodejs-test-"),
    );

    const child = spawn(
      CONTENT_SHELL_EXE,
      [
        `--ego-pipe=${browserPipe}`,
        `--user-data-dir=${userDataDir}`,
        "--disable-background-networking",
        "--disable-field-trial-config",
        "--disable-gpu",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    let daemon = null;
    try {
      daemon = await startRunnerDaemon({ browserPipe, runnerPipe });
      const heredoc = `
        const profs = await profiles();
        const task = await taskSpace("nodejs-compat");
        console.log(JSON.stringify({ profiles: profs.length, taskName: task.name }));
        await task.finish({ keep: [] });
      `;
      const res = await runCliAsync(["nodejs", "--sdk-path", SDK_DIST_PATH], {
        input: heredoc,
        env: { MY_EGO_RUNNER_PIPE: runnerPipe },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /\{"profiles":1,"taskName":"nodejs-compat"\}/);
    } finally {
      if (daemon) await daemon.close().catch(() => {});
      killProcessTree(child);
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

function runNodeCliAsync(scriptPath, args, { env = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

test(
  "my-ego-cli: skill, doctor --json, and on-demand auto-launch + stop",
  { timeout: 60000 },
  async () => {
    assert.ok(fs.existsSync(CONTENT_SHELL_EXE), "Missing content_shell.exe");
    const myEgoCliMjs = path.join(REPO_ROOT, "runtime", "my-ego-cli.mjs");
    assert.ok(fs.existsSync(myEgoCliMjs), "Missing runtime/my-ego-cli.mjs");

    // 1. `my-ego skill`
    const skillRes = await runNodeCliAsync(myEgoCliMjs, ["skill"]);
    assert.equal(skillRes.status, 0, skillRes.stderr);
    assert.match(skillRes.stdout, /snapshotDiff/);
    assert.match(skillRes.stdout, /smartSubmit/);
    assert.match(skillRes.stdout, /captureNetwork|enableNetworkCapture/);
    assert.match(skillRes.stdout, /setSpacePolicy/);
    assert.ok(
      skillRes.stdout.trimEnd().endsWith("[my-ego:skill] end of guide"),
      "skill output must end verbatim with [my-ego:skill] end of guide",
    );

    // 2. `my-ego doctor --json`
    const docRes = await runNodeCliAsync(myEgoCliMjs, ["doctor", "--json"]);
    assert.equal(docRes.status, 0, docRes.stderr);
    const doc = JSON.parse(docRes.stdout);
    assert.ok(doc.checks?.releaseBinary);
    assert.ok(doc.checks?.pipeConnectivity);
    assert.ok(doc.checks?.sandbox);
    assert.ok(doc.checks?.codecs);
    assert.ok(doc.checks?.widevine);
    assert.ok(doc.checks?.profileSync);

    // 3. On-demand auto-launch with isolated pipes/profile/stateDir
    const rand = crypto.randomBytes(4).toString("hex");
    const browserPipe = `\\\\.\\pipe\\my-ego-auto-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-auto-r-${process.pid}-${rand}`;
    const tempRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-autolaunch-"),
    );
    const userDataDir = path.join(tempRoot, "UserData");
    const stateDir = path.join(tempRoot, "state");

    const commonArgs = [
      "--browser-pipe",
      browserPipe,
      "--runner-pipe",
      runnerPipe,
      "--browser-exe",
      CONTENT_SHELL_EXE,
      "--user-data-dir",
      userDataDir,
      "--state-dir",
      stateDir,
      "--sdk",
      SDK_DIST_PATH,
    ];

    try {
      // First `-e` invocation auto-launches background daemon + browser in <=10s
      const autoRes = await runNodeCliAsync(myEgoCliMjs, [
        ...commonArgs,
        "-e",
        'const ts = await taskSpace("auto-launch"); cliLog("AUTO_OK=" + ts.name); await ts.finish({ keep: [] });',
      ]);
      assert.equal(autoRes.status, 0, autoRes.stderr);
      assert.match(autoRes.stdout, /AUTO_OK=auto-launch/);

      // Second invocation hits the already-running warm daemon
      const warmRes = await runNodeCliAsync(myEgoCliMjs, [
        ...commonArgs,
        "-e",
        'cliLog("WARM_HIT=1");',
      ]);
      assert.equal(warmRes.status, 0, warmRes.stderr);
      assert.match(warmRes.stdout, /WARM_HIT=1/);

      const statusRes = await runNodeCliAsync(myEgoCliMjs, [
        ...commonArgs,
        "status",
        "--json",
      ]);
      assert.equal(statusRes.status, 0, statusRes.stderr);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.running, true);

      const stopRes = await runNodeCliAsync(myEgoCliMjs, [
        ...commonArgs,
        "stop",
        "--force",
        "--json",
      ]);
      assert.equal(stopRes.status, 0, stopRes.stderr);
      const stopJson = JSON.parse(stopRes.stdout);
      assert.equal(stopJson.ok, true);
    } finally {
      if (process.platform === "win32") {
        spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${browserPipe}*' }; foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }`,
          ],
          { stdio: "ignore", windowsHide: true },
        );
      }
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "my-ego-cli: --agent-id parallel workers, humanToken state, skill positioning, and live 4/4 doctor --json",
  { timeout: 60000 },
  async () => {
    const myEgoCliMjs = path.join(REPO_ROOT, "runtime", "my-ego-cli.mjs");
    const skillRes = await runNodeCliAsync(myEgoCliMjs, ["skill"]);
    assert.equal(skillRes.status, 0, skillRes.stderr);
    assert.match(skillRes.stdout, /--agent-id/);
    assert.match(skillRes.stdout, /ephemeral/);
    assert.match(skillRes.stdout, /prompt-injection/i);
    assert.equal(/g:\\/i.test(skillRes.stdout), false, "skill output must not hardcode g:\\");

    const targetChrome = resolveTestChromeExe({ repoRoot: REPO_ROOT });
    assert.ok(fs.existsSync(targetChrome), `Missing chrome.exe at ${targetChrome}`);

    const rand = crypto.randomBytes(4).toString("hex");
    const browserPipe = `\\\\.\\pipe\\my-ego-doc-b-${process.pid}-${rand}`;
    const runnerPipe = `\\\\.\\pipe\\my-ego-doc-r-${process.pid}-${rand}`;
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-doc-"));
    const userDataDir = path.join(tempRoot, "UserData");
    const stateDir = path.join(tempRoot, "state");

    let session = null;
    try {
      session = await launchMyEgo({
        browserExe: targetChrome,
        userDataDir,
        stateDir,
        browserPipe,
        runnerPipe,
        sdkPath: SDK_DIST_PATH,
      });

      assert.match(session.humanToken, /^[0-9a-f]{64}$/);
      const state = await readDaemonState(runnerPipe, stateDir);
      assert.equal(state?.humanToken, session.humanToken);

      // Run two --agent-id invocations in parallel against the warm daemon pool
      const [aRes, bRes] = await Promise.all([
        runNodeCliAsync(myEgoCliMjs, [
          "--runner-pipe",
          runnerPipe,
          "--browser-pipe",
          browserPipe,
          "--state-dir",
          stateDir,
          "--agent-id",
          "cli-alpha",
          "-e",
          'const ts = await taskSpace("cli-alpha-ts"); await ts.page("p1").goto("about:blank"); cliLog("ALPHA=" + process.pid); await ts.finish({ keep: [] });',
        ]),
        runNodeCliAsync(myEgoCliMjs, [
          "--runner-pipe",
          runnerPipe,
          "--browser-pipe",
          browserPipe,
          "--state-dir",
          stateDir,
          "--agent-id",
          "cli-beta",
          "-e",
          'const ts = await taskSpace("cli-beta-ts"); await ts.page("p1").goto("about:blank"); cliLog("BETA=" + process.pid); await ts.finish({ keep: [] });',
        ]),
      ]);
      assert.equal(aRes.status, 0, aRes.stderr);
      assert.equal(bRes.status, 0, bRes.stderr);
      const pidA = aRes.stdout.match(/ALPHA=(\d+)/)?.[1];
      const pidB = bRes.stdout.match(/BETA=(\d+)/)?.[1];
      assert.ok(pidA && pidB && pidA !== pidB, `Expected distinct worker PIDs, got ${pidA} vs ${pidB}`);

      // Give Chromium services a brief moment if just initialized, then run live doctor --json
      await new Promise((r) => setTimeout(r, 400));
      const docRes = await runNodeCliAsync(myEgoCliMjs, [
        "--runner-pipe",
        runnerPipe,
        "--browser-pipe",
        browserPipe,
        "--user-data-dir",
        userDataDir,
        "--state-dir",
        stateDir,
        "doctor",
        "--json",
      ]);
      assert.equal(docRes.status, 0, docRes.stderr);
      const doc = JSON.parse(docRes.stdout);
      assert.equal(doc.liveConnectivity, true, JSON.stringify(doc));
      assert.equal(doc.checks?.pipeConnectivity?.ok, true, JSON.stringify(doc));
      assert.equal(doc.checks?.codecs?.h264Supported, true, JSON.stringify(doc.checks?.codecs));
      assert.equal(doc.checks?.codecs?.aacSupported, true, JSON.stringify(doc.checks?.codecs));
      assert.equal(doc.checks?.sandbox?.lpacAclOk, true, JSON.stringify(doc.checks?.sandbox));
      assert.equal(doc.checks?.sandbox?.score, "4/4", JSON.stringify(doc.checks?.sandbox));
      assert.equal(doc.checks?.sandbox?.passed4of4, true, JSON.stringify(doc.checks?.sandbox));
      assert.equal(doc.sandboxReady, true, JSON.stringify(doc));
      if (doc.checks?.releaseBinary?.ok) {
        assert.equal(doc.ok, true, JSON.stringify(doc));
      }
    } finally {
      if (session) {
        await session.close().catch(() => {});
      }
      if (process.platform === "win32") {
        spawnSync(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${browserPipe}*' }; foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }`,
          ],
          { stdio: "ignore", windowsHide: true },
        );
      }
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  },
);
