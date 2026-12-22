import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { launchOnboardUi } from "./onboard.mjs";
import {
  formatUiHandoffLines,
  handoffUiUrl,
  openUrlInDefaultBrowser,
  redactUiUrl,
} from "./onboard-ui.mjs";

const RUNTIME_DIR = import.meta.dirname;
const DASHBOARD_UI_SCRIPT = path.join(RUNTIME_DIR, "dashboard-ui.mjs");
const ONBOARD_UI_SCRIPT = path.join(RUNTIME_DIR, "onboard-ui.mjs");
const ONBOARD_SCRIPT = path.join(RUNTIME_DIR, "onboard.mjs");
const CLI_SCRIPT = path.join(RUNTIME_DIR, "my-ego-cli.mjs");

function makeMemoryStream() {
  let buf = "";
  return {
    write(chunk) {
      buf += String(chunk);
      return true;
    },
    read() {
      return buf;
    },
  };
}

function makeSyntheticEnv(tmpDir) {
  const pipeTag = `phase7-handoff-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const browserPipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${pipeTag}-browser`
      : path.join(tmpDir, `${pipeTag}-browser.sock`);
  const runnerPipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\${pipeTag}-runner`
      : path.join(tmpDir, `${pipeTag}-runner.sock`);
  return {
    ...process.env,
    USERPROFILE: tmpDir,
    HOME: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    APPDATA: tmpDir,
    LOCALAPPDATA: tmpDir,
    MY_EGO_USER_DATA_DIR: path.join(tmpDir, "user-data"),
    MY_EGO_STATE_DIR: path.join(tmpDir, "state"),
    EGO_BROWSER_STATE_DIR: path.join(tmpDir, "ego-state"),
    MY_EGO_PIPE: browserPipe,
    MY_EGO_RUNNER_PIPE: runnerPipe,
  };
}

async function withSyntheticRoot(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-handoff-"));
  await fsp.mkdir(path.join(root, "user-data"), { recursive: true });
  await fsp.mkdir(path.join(root, "state"), { recursive: true });
  await fsp.mkdir(path.join(root, "ego-state"), { recursive: true });
  try {
    return await fn(root, makeSyntheticEnv(root));
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeMockOpenerHook(root, { fail = false, failMessage = "" } = {}) {
  const recordFile = path.join(root, `opener-calls-${Math.random().toString(16).slice(2)}.jsonl`);
  const hookFile = path.join(root, `mock-opener-${Math.random().toString(16).slice(2)}.mjs`);
  const source = `
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const recordFile = ${JSON.stringify(recordFile)};
const shouldFail = ${JSON.stringify(fail)};
const customFailMessage = ${JSON.stringify(failMessage)};
const origExecFile = childProcess.execFile;

childProcess.execFile = function mockExecFile(file, args, opts, cb) {
  const callback = typeof opts === "function" ? opts : cb;
  const argv = Array.isArray(args) ? args : [];
  const target = argv.find((a) => typeof a === "string" && /^https?:\\/\\//i.test(a)) || "";
  if (target) {
    fs.appendFileSync(recordFile, JSON.stringify({ file, args: argv, target }) + "\\n", "utf8");
    if (shouldFail) {
      const msg = customFailMessage
        ? customFailMessage.replaceAll("__URL__", target)
        : "Command failed: " + file + " " + target;
      const err = new Error(msg);
      if (callback) queueMicrotask(() => callback(err, "", msg));
      return { kill() {} };
    }
    if (callback) queueMicrotask(() => callback(null, "", ""));
    return { kill() {} };
  }
  return origExecFile.apply(this, arguments);
};
syncBuiltinESMExports();
`;
  await fsp.writeFile(hookFile, source, "utf8");
  return { hookFile, recordFile };
}

async function readOpenerCalls(recordFile) {
  try {
    const raw = await fsp.readFile(recordFile, "utf8");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function collectFilesText(dir, ignorePaths = new Set()) {
  const texts = [];
  async function walk(cur) {
    let entries = [];
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (ignorePaths.has(path.resolve(full))) continue;
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        const content = await fsp.readFile(full, "utf8").catch(() => "");
        texts.push({ path: full, content });
      }
    }
  }
  await walk(dir);
  return texts;
}

function runCliProcess(scriptPath, args, { env, hookFile = null, waitForExit = false, waitPattern = null, timeoutMs = 8000 } = {}) {
  const nodeArgs = [];
  if (hookFile) {
    nodeArgs.push("--import", pathToFileURL(hookFile).href);
  }
  nodeArgs.push(scriptPath, ...args);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer = null;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, signal, stdout, stderr });
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (waitForExit) {
        settled = true;
        reject(new Error(`CLI timed out waiting for exit.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      } else {
        finish(null, "TIMEOUT");
      }
    }, timeoutMs);

    const checkReady = () => {
      if (!waitForExit && waitPattern && waitPattern.test(stdout)) {
        // Give stderr/opener microtask a short moment to flush.
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }, 250);
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      checkReady();
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}

function httpGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += String(c);
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode, body });
      });
    });
    req.on("error", reject);
  });
}

test("redactUiUrl redacts sensitive query params while preserving origin/path/hash", () => {
  const token = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const secret = "super-secret-value-9999";
  assert.equal(
    redactUiUrl(`http://127.0.0.1:4321/?token=${token}`),
    "http://127.0.0.1:4321/?token=[REDACTED]",
  );
  const multi = redactUiUrl(
    `http://127.0.0.1:4321/panel?foo=1&token=${token}&humanToken=${secret}#top`,
  );
  assert.equal(multi.includes(token), false);
  assert.equal(multi.includes(secret), false);
  assert.match(multi, /foo=1/);
  assert.match(multi, /token=\[REDACTED\]/);
  assert.match(multi, /humanToken=\[REDACTED\]/);
  assert.match(multi, /#top$/);
  assert.equal(
    redactUiUrl(`not-a-url token=${token}`).includes(token),
    false,
  );
});

test("openUrlInDefaultBrowser preserves platform openers and redacts failures", async () => {
  const secret = "deadbeefdeadbeefdeadbeefdeadbeef";
  const url = `http://127.0.0.1:5000/?token=${secret}`;
  const seen = [];

  for (const [platform, expectedFile, expectedArgs] of [
    ["win32", "cmd.exe", ["/d", "/c", "start", "", url]],
    ["darwin", "open", [url]],
    ["linux", "xdg-open", [url]],
  ]) {
    const res = await openUrlInDefaultBrowser(url, {
      platform,
      execFn: async (file, args) => {
        seen.push({ platform, file, args });
      },
    });
    assert.deepEqual(res, { ok: true, opened: true });
    assert.deepEqual(seen[seen.length - 1], {
      platform,
      file: expectedFile,
      args: expectedArgs,
    });
  }

  const failRes = await openUrlInDefaultBrowser(url, {
    platform: "linux",
    execFn: async () => {
      throw new Error(`spawn xdg-open ENOENT for ${url} (bare ${secret})`);
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.opened, false);
  assert.equal(failRes.error.includes(secret), false);
  assert.match(failRes.error, /ENOENT/);
});

test("handoffUiUrl enforces strict redaction matrix across modes", async () => {
  const token = "f0e1d2c3b4a5f0e1d2c3b4a5f0e1d2c3";
  const ui = {
    url: `http://127.0.0.1:6123/?token=${token}`,
    baseUrl: "http://127.0.0.1:6123",
    port: 6123,
    token,
  };

  // 1. Auto-open success: opener gets real URL, CLI sees redacted only.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    let openedUrl = null;
    const res = await handoffUiUrl({
      label: "MY_EGO_DASHBOARD_UI",
      ui,
      open: true,
      noOpen: false,
      json: false,
      dryRun: false,
      opener: async (u) => {
        openedUrl = u;
        return { ok: true, opened: true };
      },
      stdout: out,
      stderr: err,
    });
    assert.equal(openedUrl, ui.url);
    assert.equal(res.tokenExposed, false);
    assert.equal(out.read().includes(token), false);
    assert.match(out.read(), /MY_EGO_DASHBOARD_UI http:\/\/127\.0\.0\.1:6123\/\?token=\[REDACTED\]/);
    assert.equal(err.read(), "");
  }

  // 2. Auto-open failure: redacted stdout + clear redacted warning on stderr.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    const res = await handoffUiUrl({
      label: "MY_EGO_ONBOARD_UI",
      ui,
      open: true,
      opener: async () => ({
        ok: false,
        opened: false,
        error: `failed to open ${ui.url} token=${token}`,
      }),
      stdout: out,
      stderr: err,
    });
    assert.equal(res.opened, false);
    assert.equal(out.read().includes(token), false);
    assert.equal(err.read().includes(token), false);
    assert.match(err.read(), /could not open browser/i);
    assert.match(err.read(), /--no-open/);
  }

  // 3. Default (no --open, no --no-open): no opener, redacted only.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    let called = false;
    await handoffUiUrl({
      label: "MY_EGO_DASHBOARD_UI",
      ui,
      open: false,
      noOpen: false,
      json: false,
      dryRun: false,
      opener: async () => {
        called = true;
        return { ok: true, opened: true };
      },
      stdout: out,
      stderr: err,
    });
    assert.equal(called, false);
    assert.equal(out.read().includes(token), false);
    assert.match(out.read(), /token=\[REDACTED\]/);
  }

  // 4. Explicit --no-open interactive (not json, not dry-run): raw URL allowed.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    let called = false;
    const res = await handoffUiUrl({
      label: "MY_EGO_DASHBOARD_UI",
      ui,
      open: true,
      noOpen: true,
      json: false,
      dryRun: false,
      opener: async () => {
        called = true;
        return { ok: true, opened: true };
      },
      stdout: out,
      stderr: err,
    });
    assert.equal(called, false);
    assert.equal(res.manualAllowed, true);
    assert.equal(res.tokenExposed, true);
    assert.equal(out.read().includes(ui.url), true);
    assert.match(out.read(), /--no-open/);
  }

  // 5. Explicit --no-open + --json: NEVER raw token.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    await handoffUiUrl({
      label: "MY_EGO_ONBOARD_UI",
      ui,
      open: false,
      noOpen: true,
      json: true,
      dryRun: false,
      jsonPayload: { ok: true, token, humanToken: token, note: `echo ${token}` },
      stdout: out,
      stderr: err,
    });
    assert.equal(out.read().includes(token), false);
    const parsed = JSON.parse(out.read());
    assert.equal(parsed.redacted, true);
    assert.equal(parsed.hasToken, true);
    assert.equal(parsed.opened, false);
    assert.equal("token" in parsed, false);
    assert.equal("humanToken" in parsed, false);
    assert.equal(parsed.url, "http://127.0.0.1:6123/?token=[REDACTED]");
  }

  // 6. Explicit --no-open + --dry-run: NEVER raw token.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    const res = await handoffUiUrl({
      label: "MY_EGO_ONBOARD_UI",
      ui,
      open: true,
      noOpen: true,
      json: false,
      dryRun: true,
      stdout: out,
      stderr: err,
    });
    assert.equal(res.manualAllowed, false);
    assert.equal(out.read().includes(token), false);
    assert.match(out.read(), /token=\[REDACTED\]/);
  }

  // 7. Auto-open failure + --json: valid redacted JSON with openError & openMessage.
  {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    await handoffUiUrl({
      label: "MY_EGO_DASHBOARD_UI",
      ui,
      open: true,
      noOpen: false,
      json: true,
      dryRun: false,
      opener: async () => ({
        ok: false,
        opened: false,
        error: `launcher failed: ${token}`,
      }),
      stdout: out,
      stderr: err,
    });
    assert.equal(out.read().includes(token), false);
    assert.equal(err.read(), "");
    const parsed = JSON.parse(out.read());
    assert.equal(parsed.opened, false);
    assert.equal(parsed.redacted, true);
    assert.match(parsed.openMessage, /--no-open/);
    assert.equal(parsed.openError.includes(token), false);
  }

  // formatUiHandoffLines pure check
  const f = formatUiHandoffLines({
    label: "UI",
    url: ui.url,
    noOpen: false,
    json: false,
    dryRun: false,
  });
  assert.equal(f.tokenExposed, false);
  assert.equal(f.stdoutLines[0].includes(token), false);
});

test("launchOnboardUi uses injected opener and honors dryRun", async () => {
  await withSyntheticRoot(async (root) => {
    const targetUserDataDir = path.join(root, "user-data");
    const calls = [];
    const ui = await launchOnboardUi({
      targetUserDataDir,
      open: true,
      dryRun: false,
      openUrlFn: async (u) => {
        calls.push(u);
        return { ok: false, opened: false, error: "mock opener down" };
      },
    });
    try {
      assert.deepEqual(calls, [ui.url]);
      assert.equal(ui.openResult?.ok, false);
      assert.equal(ui.openResult?.error, "mock opener down");
    } finally {
      await ui.close();
    }

    const dryCalls = [];
    const dryUi = await launchOnboardUi({
      targetUserDataDir,
      open: true,
      dryRun: true,
      openUrlFn: async (u) => {
        dryCalls.push(u);
        return { ok: true, opened: true };
      },
    });
    try {
      assert.equal(dryCalls.length, 0);
      assert.equal(dryUi.openResult, null);
    } finally {
      await dryUi.close();
    }
  });
});

test("standalone dashboard-ui.mjs protects default/auto-open/json/dry-run and allows manual --no-open", async () => {
  await withSyntheticRoot(async (root, env) => {
    const userDataDir = path.join(root, "user-data");

    // Default legacy invocation (no flags): redacted, no opener invoked.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_DASHBOARD_UI /m },
      );
      assert.match(res.stdout, /^MY_EGO_DASHBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=\[REDACTED\]/m);
      assert.doesNotMatch(res.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // --open success: opener receives real token URL, stdout redacted, no token on disk.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--open", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_DASHBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.ok(rawToken && rawToken.length >= 32);
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      const files = await collectFilesText(root, new Set([path.resolve(hookFile), path.resolve(recordFile)]));
      for (const f of files) {
        assert.equal(f.content.includes(rawToken), false, `token leaked to ${f.path}`);
      }
    }

    // --open failure: clear redacted stderr warning, stdout redacted.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "mock failure for __URL__",
      });
      const res = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--open", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_DASHBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      assert.match(res.stderr, /could not open browser/i);
      assert.match(res.stderr, /--no-open/);
    }

    // --open --json failure: valid redacted JSON, no raw token.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "mock failure for __URL__",
      });
      const res = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--open", "--json", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /"redacted":true/ },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.opened, false);
      assert.equal(parsed.redacted, true);
      assert.equal(parsed.url.includes(rawToken), false);
      assert.match(parsed.openMessage, /--no-open/);
    }

    // Explicit --no-open: no opener, prints usable URL that authenticates against loopback server.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(hookFile).href,
          DASHBOARD_UI_SCRIPT,
          "--no-open",
          "--user-data-dir",
          userDataDir,
        ],
        { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      let stdout = "";
      try {
        const line = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timed out: ${stdout}`)), 8000);
          child.stdout.on("data", (chunk) => {
            stdout += String(chunk);
            const m = stdout.match(/^MY_EGO_DASHBOARD_UI (http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+)/m);
            if (m) {
              clearTimeout(timer);
              resolve(m[1]);
            }
          });
          child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        const parsedUrl = new URL(line);
        const token = parsedUrl.searchParams.get("token");
        assert.ok(token && token.length >= 32);
        const unauth = await httpGetJson(`${parsedUrl.origin}/api/config`);
        assert.equal(unauth.statusCode, 401);
        const auth = await httpGetJson(`${parsedUrl.origin}/api/config`, {
          Authorization: `Bearer ${token}`,
        });
        assert.equal(auth.statusCode, 200);
        assert.match(stdout, /--no-open/);
        assert.equal((await readOpenerCalls(recordFile)).length, 0);
      } finally {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("close", resolve));
      }
    }

    // --no-open --json and --no-open --dry-run: never raw token, no opener.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const jsonRes = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--no-open", "--json", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /"redacted":true/ },
      );
      assert.doesNotMatch(jsonRes.stdout, /token=[0-9a-f]{32,}/i);
      const parsed = JSON.parse(jsonRes.stdout.trim());
      assert.equal(parsed.redacted, true);
      assert.equal(parsed.opened, false);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);

      const dryRes = await runCliProcess(
        DASHBOARD_UI_SCRIPT,
        ["--no-open", "--dry-run", "--user-data-dir", userDataDir],
        { env, hookFile, waitForExit: true },
      );
      assert.equal(dryRes.code, 0);
      assert.doesNotMatch(dryRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.match(dryRes.stdout, /token=\[REDACTED\]/);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }
  });
});

test("standalone onboard-ui.mjs protects default/auto-open/json/dry-run and allows manual --no-open", async () => {
  await withSyntheticRoot(async (root, env) => {
    const userDataDir = path.join(root, "user-data");

    // Default (no flags): redacted, no opener.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        ONBOARD_UI_SCRIPT,
        ["--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      assert.match(res.stdout, /^MY_EGO_ONBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=\[REDACTED\]/m);
      assert.doesNotMatch(res.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // --open fail: redacted stdout + stderr notice.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "opener broke __URL__",
      });
      const res = await runCliProcess(
        ONBOARD_UI_SCRIPT,
        ["--open", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      assert.match(res.stderr, /--no-open/);
    }

    // --no-open: raw URL allowed with reminder, no opener.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        ONBOARD_UI_SCRIPT,
        ["--no-open", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      assert.match(res.stdout, /^MY_EGO_ONBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{32,}/m);
      assert.match(res.stdout, /--no-open/);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // --no-open --json and --no-open --dry-run: never raw token.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const jsonRes = await runCliProcess(
        ONBOARD_UI_SCRIPT,
        ["--no-open", "--json", "--user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /"redacted":true/ },
      );
      assert.doesNotMatch(jsonRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal(JSON.parse(jsonRes.stdout.trim()).redacted, true);

      const dryRes = await runCliProcess(
        ONBOARD_UI_SCRIPT,
        ["--no-open", "--dry-run", "--user-data-dir", userDataDir],
        { env, hookFile, waitForExit: true },
      );
      assert.equal(dryRes.code, 0);
      assert.doesNotMatch(dryRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.match(dryRes.stdout, /token=\[REDACTED\]/);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }
  });
});

test("standalone onboard.mjs protects --ui modes and preserves manual cookie bridge transfer", async () => {
  await withSyntheticRoot(async (root, env) => {
    const userDataDir = path.join(root, "user-data");

    // --ui auto-open failure: redacted stdout + stderr warning.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "cannot launch __URL__",
      });
      const res = await runCliProcess(
        ONBOARD_SCRIPT,
        ["--ui", "--target-user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      assert.match(res.stderr, /--no-open/);
    }

    // --ui --no-open: manual URL printed, no opener.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        ONBOARD_SCRIPT,
        ["--ui", "--no-open", "--target-user-data-dir", userDataDir],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      assert.match(res.stdout, /^MY_EGO_ONBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{32,}/m);
      assert.match(res.stdout, /--no-open/);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // --ui --no-open --json and --ui --no-open --dry-run: redacted JSON, exits 0.
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      for (const extra of [["--json"], ["--dry-run"], ["--no-open", "--json"], ["--no-open", "--dry-run"]]) {
        const res = await runCliProcess(
          ONBOARD_SCRIPT,
          ["--ui", ...extra, "--target-user-data-dir", userDataDir],
          { env, hookFile, waitForExit: true },
        );
        assert.equal(res.code, 0);
        assert.doesNotMatch(res.stdout, /token=[0-9a-f]{32,}/i);
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.redacted, true);
        assert.equal(parsed.hasToken, true);
      }
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // Intentional manual cookie bridge transfer remains untouched in non-JSON mode.
    {
      const res = await runCliProcess(
        ONBOARD_SCRIPT,
        [
          "--non-interactive",
          "--cookie-bridge",
          "--cookie-bridge-timeout",
          "250",
          "--target-user-data-dir",
          userDataDir,
        ],
        { env, waitForExit: true },
      );
      assert.equal(res.code, 0);
      assert.match(res.stdout, /Bridge URL: http:\/\/127\.0\.0\.1:\d+/);
      assert.match(res.stdout, /Bearer token: [0-9a-f]{32,}/i);
    }

    // Cookie bridge --json still redacts raw token.
    {
      const res = await runCliProcess(
        ONBOARD_SCRIPT,
        [
          "--non-interactive",
          "--cookie-bridge",
          "--json",
          "--cookie-bridge-timeout",
          "250",
          "--target-user-data-dir",
          userDataDir,
        ],
        { env, waitForExit: true },
      );
      assert.equal(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      assert.ok(parsed.cookieBridge);
      assert.equal(parsed.cookieBridge.tokenPresent, true);
      assert.equal("token" in parsed.cookieBridge, false);
    }
  });
});

test("my-ego-cli onboard and dashboard UI branches enforce redaction and manual --no-open", async () => {
  await withSyntheticRoot(async (root, env) => {
    const userDataDir = path.join(root, "user-data");

    // my-ego onboard --ui (auto-open fail)
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "mock cli onboard fail __URL__",
      });
      const res = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "onboard", "--ui"],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr.includes(rawToken), false);
      assert.match(res.stderr, /--no-open/);
      const files = await collectFilesText(root, new Set([path.resolve(hookFile), path.resolve(recordFile)]));
      for (const f of files) {
        assert.equal(f.content.includes(rawToken), false, `token leaked to ${f.path}`);
      }
    }

    // my-ego onboard --ui --no-open
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "onboard", "--ui", "--no-open"],
        { env, hookFile, waitPattern: /^MY_EGO_ONBOARD_UI /m },
      );
      assert.match(res.stdout, /^MY_EGO_ONBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{32,}/m);
      assert.match(res.stdout, /--no-open/);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // my-ego onboard --ui --no-open --json & --dry-run
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const jsonRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "--json", "onboard", "--ui", "--no-open"],
        { env, hookFile, waitPattern: /"redacted": true/ },
      );
      assert.doesNotMatch(jsonRes.stdout, /token=[0-9a-f]{32,}/i);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.redacted, true);
      assert.equal(parsed.opened, false);

      const dryRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "onboard", "--ui", "--no-open", "--dry-run"],
        { env, hookFile, waitForExit: true },
      );
      assert.equal(dryRes.code, 0);
      assert.doesNotMatch(dryRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }

    // my-ego dashboard (auto-open success & fail)
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const res = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "dashboard"],
        { env, hookFile, waitPattern: /^MY_EGO_DASHBOARD_UI /m },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(res.stdout.includes(rawToken), false);
      assert.equal(res.stderr, "");
      const files = await collectFilesText(root, new Set([path.resolve(hookFile), path.resolve(recordFile)]));
      for (const f of files) {
        assert.equal(f.content.includes(rawToken), false, `token leaked to ${f.path}`);
      }
    }
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root, {
        fail: true,
        failMessage: "mock cli dashboard fail __URL__",
      });
      const jsonRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "--json", "dashboard"],
        { env, hookFile, waitPattern: /"redacted": true/ },
      );
      const calls = await readOpenerCalls(recordFile);
      assert.equal(calls.length, 1);
      const rawToken = new URL(calls[0].target).searchParams.get("token");
      assert.equal(jsonRes.stdout.includes(rawToken), false);
      assert.equal(jsonRes.stderr.includes(rawToken), false);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.opened, false);
      assert.equal(parsed.redacted, true);
      assert.match(parsed.openMessage, /--no-open/);
      assert.equal(parsed.openError.includes(rawToken), false);
    }

    // my-ego dashboard --no-open / --no-open --json / --no-open --dry-run
    {
      const { hookFile, recordFile } = await writeMockOpenerHook(root);
      const manualRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "dashboard", "--no-open"],
        { env, hookFile, waitPattern: /^MY_EGO_DASHBOARD_UI /m },
      );
      assert.match(manualRes.stdout, /^MY_EGO_DASHBOARD_UI http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{32,}/m);
      assert.match(manualRes.stdout, /--no-open/);

      const jsonRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "--json", "dashboard", "--no-open"],
        { env, hookFile, waitPattern: /"redacted": true/ },
      );
      assert.doesNotMatch(jsonRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal(JSON.parse(jsonRes.stdout).opened, false);

      const dryRes = await runCliProcess(
        CLI_SCRIPT,
        ["--user-data-dir", userDataDir, "dashboard", "--no-open", "--dry-run"],
        { env, hookFile, waitForExit: true },
      );
      assert.equal(dryRes.code, 0);
      assert.doesNotMatch(dryRes.stdout, /token=[0-9a-f]{32,}/i);
      assert.equal((await readOpenerCalls(recordFile)).length, 0);
    }
  });
});
