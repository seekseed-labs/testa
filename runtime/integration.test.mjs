import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { createEgoShim } from "./ego-shim.mjs";
import { startRunnerDaemon } from "./daemon.mjs";
import {
  gracefulBrowserClose,
  launchMyEgo,
  resolveBrowserExe,
} from "./launch-my-ego.mjs";
import { getChromiumPaths, resolveSdkStateDir } from "./local-paths.mjs";
import { runOnboarding } from "./onboard.mjs";
import { startMockBrowserServer } from "./mock-browser-server.mjs";
import {
  encodeFrame,
  FrameDecoder,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
} from "./protocol.mjs";

const SDK_DIST_PATH = process.env.MY_EGO_SDK_PATH
  ? path.resolve(process.env.MY_EGO_SDK_PATH)
  : path.resolve(
      import.meta.dirname,
      "../../ego-lite/package/ego-browser/dist/out/index.js",
    );
const HAS_UPSTREAM_SDK = fs.existsSync(SDK_DIST_PATH);
const SKIP_NO_SDK = !HAS_UPSTREAM_SDK && "requires sibling citrolabs/ego-lite SDK build or MY_EGO_SDK_PATH";
const SKIP_NON_WIN = process.platform !== "win32" && "Windows-only test";

function makePipeEndpoint(tag = "test") {
  const rand = crypto.randomBytes(4).toString("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\my-ego-${tag}-${process.pid}-${rand}`;
  }
  return `/tmp/my-ego-${tag}-${process.pid}-${rand}.sock`;
}

test("protocol: FrameDecoder handles 1-byte fragmented & coalesced multi-frames", () => {
  assert.equal(PROTOCOL_VERSION, 1);

  const m1 = { id: 1, method: "listProfiles", params: {} };
  const m2 = {
    id: 2,
    method: "createTaskSpace",
    params: { name: "demo-中文-🚀" },
  };
  const m3 = {
    event: "cdp_message",
    payload: { message: JSON.stringify({ id: 9, result: { ok: true } }) },
  };

  const combined = Buffer.concat([
    encodeFrame(m1),
    encodeFrame(m2),
    encodeFrame(m3),
  ]);

  // 1-byte fragmented delivery across all three coalesced frames
  const d1 = new FrameDecoder();
  const out1 = [];
  for (let i = 0; i < combined.byteLength; i += 1) {
    out1.push(...d1.push(combined.subarray(i, i + 1)));
  }
  assert.deepEqual(out1, [m1, m2, m3]);
  assert.equal(d1.bufferedBytes, 0);

  // Uneven multi-byte chunk delivery
  const d2 = new FrameDecoder();
  const out2 = [
    ...d2.push(combined.subarray(0, 7)),
    ...d2.push(combined.subarray(7, 31)),
    ...d2.push(combined.subarray(31)),
  ];
  assert.deepEqual(out2, [m1, m2, m3]);
  assert.equal(d2.bufferedBytes, 0);

  // Oversized / zero-length frame guards
  const zeroHeader = Buffer.alloc(4);
  zeroHeader.writeUInt32LE(0, 0);
  assert.throws(() => new FrameDecoder().push(zeroHeader), RangeError);

  const overHeader = Buffer.alloc(4);
  overHeader.writeUInt32LE(MAX_FRAME_BYTES + 1, 0);
  assert.throws(() => new FrameDecoder().push(overHeader), RangeError);
});

test("named pipe: real socket transport survives fragmented & coalesced framing", async () => {
  const endpoint = makePipeEndpoint("framing");
  const receivedOnServer = [];
  const serverDecoder = new FrameDecoder();

  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      const frames = serverDecoder.push(chunk);
      for (const frame of frames) {
        receivedOnServer.push(frame);
        // Reply coalesced as two frames in one write
        const reply1 = encodeFrame({ id: frame.id, result: { echo: frame.n } });
        const reply2 = encodeFrame({
          event: "cdp_message",
          payload: { message: JSON.stringify({ seq: frame.n }) },
        });
        socket.write(Buffer.concat([reply1, reply2]));
      }
    });
  });

  await new Promise((resolve) => server.listen(endpoint, resolve));

  try {
    const client = await new Promise((resolve, reject) => {
      const s = net.createConnection(endpoint, () => resolve(s));
      s.once("error", reject);
    });

    const f1 = encodeFrame({ id: 1, n: 101 });
    const f2 = encodeFrame({ id: 2, n: 202 });
    const f3 = encodeFrame({ id: 3, n: 303 });
    const burst = Buffer.concat([f1, f2, f3]);

    // Split across header/body boundary over real Windows Named Pipe
    client.write(burst.subarray(0, 2));
    await new Promise((r) => setTimeout(r, 10));
    client.write(burst.subarray(2, f1.byteLength + 5));
    await new Promise((r) => setTimeout(r, 10));
    client.write(burst.subarray(f1.byteLength + 5));

    const clientDecoder = new FrameDecoder();
    const receivedOnClient = await new Promise((resolve, reject) => {
      const acc = [];
      client.on("data", (chunk) => {
        acc.push(...clientDecoder.push(chunk));
        if (acc.length === 6) resolve(acc);
      });
      client.once("error", reject);
    });

    assert.equal(receivedOnServer.length, 3);
    assert.deepEqual(
      receivedOnServer.map((f) => f.n),
      [101, 202, 303],
    );
    assert.equal(receivedOnClient.length, 6);
    assert.deepEqual(
      receivedOnClient.filter((f) => f.id).map((f) => f.result.echo),
      [101, 202, 303],
    );

    client.destroy();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("ego-shim: enforces native TypeError(EGO_INVALID_ARGUMENT) and snapshot rejection", async () => {
  const endpoint = makePipeEndpoint("validation");
  const server = await startMockBrowserServer(endpoint);
  const shim = await createEgoShim(endpoint);

  try {
    assert.throws(
      () => shim.ego.useTaskSpace("bad-id"),
      (err) => err instanceof TypeError && err.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.createTaskSpace(""),
      (err) => err instanceof TypeError && err.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.listProfiles("unexpected"),
      (err) => err instanceof TypeError && err.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.sendCDPMessage(""),
      (err) => err instanceof TypeError && err.error_code === "EGO_INVALID_ARGUMENT",
    );

    // snapshot() must reject with .error_code when no TaskSpace is selected
    await assert.rejects(
      () => shim.ego.snapshot(),
      (err) => err instanceof Error && err.error_code === "EGO_TASK_SPACE_NOT_SELECTED",
    );

    // Standard RPCs resolve { error, error_code } instead of rejecting
    const listErr = await shim.ego.listTabs();
    assert.equal(listErr.error_code, "EGO_TASK_SPACE_NOT_SELECTED");
  } finally {
    await shim.close();
    await server.close();
  }
});

test(
  "integration: real ego-browser dist/out/index.js runs end-to-end over Named Pipe",
  { skip: !HAS_UPSTREAM_SDK && "requires sibling citrolabs/ego-lite SDK build or MY_EGO_SDK_PATH" },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-int-state-"));
  const prevStateDir = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = stateDir;

  const endpoint = makePipeEndpoint("e2e");
  const server = await startMockBrowserServer(endpoint);
  const shim = await createEgoShim(endpoint);

  // Preserve test runner console so SDK output-sink doesn't hijack stdout silently
  const originalConsole = globalThis.console;
  globalThis.ego = shim.ego;

  const sdk = await import(pathToFileURL(SDK_DIST_PATH).href);
  assert.equal(typeof sdk.installEgoSdk, "function");
  assert.equal(typeof sdk.disposeEgoSdk, "function");

  try {
    sdk.installEgoSdk(globalThis);

    // 1. profiles()
    const profileList = await globalThis.profiles();
    assert.ok(Array.isArray(profileList));
    assert.equal(profileList.length, 2);
    assert.equal(profileList[0].id, "Default");

    // 2. taskSpace("demo")
    const task = await globalThis.taskSpace("demo");
    assert.ok(task);
    const pages = await task.pages();
    assert.ok(Array.isArray(pages) && pages.length >= 1);

    const page = pages[0];

    // 3. page.evaluate(...) via real Runtime.evaluate over Named Pipe CDP bridge
    const evalResult = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      sum: 19 + 23,
    }));
    assert.deepEqual(evalResult, {
      title: "Example Mock Page",
      url: "https://example.test/",
      sum: 42,
    });

    // 4. page.snapshot()
    const snap = await page.snapshot();
    assert.equal(typeof snap, "string");
    assert.match(snap, /RootWebArea "Example Mock Page"/);
    assert.match(snap, /Continue/);

    // 5. task.finish({ keep: [] })
    await task.finish({ keep: [] });

    // Verify expected native RPC & CDP traffic hit the browser server
    const rpcNames = server.recordedRpcCalls.map((c) => c.method);
    assert.ok(rpcNames.includes("listProfiles"));
    assert.ok(rpcNames.includes("createTaskSpace"));
    assert.ok(rpcNames.includes("snapshot"));
    assert.ok(rpcNames.includes("closeTaskSpace"));

    const cdpMethods = server.recordedCdpCalls.map((c) => c.method);
    assert.ok(cdpMethods.includes("Target.attachToTarget"));
    assert.ok(cdpMethods.includes("Page.getFrameTree"));
    assert.ok(cdpMethods.includes("Runtime.evaluate"));

    // 6. disposeEgoSdk()
    await sdk.disposeEgoSdk(globalThis);
  } finally {
    globalThis.console = originalConsole;
    if (prevStateDir === undefined) {
      delete process.env.EGO_BROWSER_STATE_DIR;
    } else {
      process.env.EGO_BROWSER_STATE_DIR = prevStateDir;
    }
    await shim.close();
    await server.close();
    await fsp.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test(
  "cli: runtime/cli.mjs executes -e automation script over Named Pipe",
  { skip: SKIP_NO_SDK },
  async () => {
  const endpoint = makePipeEndpoint("cli");
  const server = await startMockBrowserServer(endpoint);
  const cliPath = path.resolve(import.meta.dirname, "cli.mjs");

  try {
    const script = [
      'const ts = await taskSpace("cli-demo");',
      "const [p] = await ts.pages();",
      "const res = await p.evaluate(() => document.title);",
      'process.stdout.write("EVAL=" + res + "\\n");',
      "await ts.finish({ keep: [] });",
    ].join("\n");

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, "--pipe", endpoint, "-e", script],
      { timeout: 10000 },
    );

    assert.equal(stderr, "");
    assert.match(stdout, /EVAL=Example Mock Page/);
    assert.match(stdout, /\[1 "cli-demo" closed\]/);
  } finally {
    await server.close();
  }
});

test("ego-shim: useTaskSpace returns id, syncs selectTaskSpace, and sendCDPMessage throws sync TypeError on disconnect", async () => {
  const endpoint = makePipeEndpoint("shim-p0");
  const server = await startMockBrowserServer(endpoint);
  const shim = await createEgoShim(endpoint);

  try {
    const task = await shim.ego.createTaskSpace("sync-space");
    const selectedId = shim.ego.useTaskSpace(task.id);
    assert.equal(selectedId, task.id);

    // Flush FIFO pipe through a follow-up RPC so selectTaskSpace is observed by server.
    await shim.ego.listTabs();
    const selectCall = server.recordedRpcCalls.find(
      (c) => c.method === "selectTaskSpace",
    );
    assert.ok(selectCall, "Expected selectTaskSpace RPC on useTaskSpace()");
    assert.equal(selectCall.params.taskSpaceId, task.id);

    await shim.close();
    assert.throws(
      () =>
        shim.ego.sendCDPMessage(
          JSON.stringify({ id: 1, method: "Browser.getVersion", params: {} }),
        ),
      (err) =>
        err instanceof TypeError &&
        err.error_code === "EGO_CDP_CHANNEL_UNAVAILABLE",
    );
  } finally {
    await shim.close().catch(() => {});
    await server.close();
  }
});

test("ego-shim: useTaskSpace clears stale selection when Host rejects selectTaskSpace", async () => {
  const endpoint = makePipeEndpoint("shim-sel-err");
  const server = await startMockBrowserServer(endpoint);
  const shim = await createEgoShim(endpoint);
  try {
    const errors = [];
    shim.ego.onSendCDPMessageError = (msg, code) => errors.push({ msg, code });
    const ret = shim.ego.useTaskSpace(999999);
    assert.equal(ret, 999999);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(errors.some((e) => e.code === "EGO_TASK_SPACE_NOT_FOUND"));
    const tabsRes = await shim.ego.listTabs();
    assert.equal(tabsRes.error_code, "EGO_TASK_SPACE_NOT_SELECTED");
  } finally {
    await shim.close().catch(() => {});
    await server.close();
  }
});

test(
  "SDK ledgers follow the my-ego profile unless the owner explicitly selects a state directory",
  { skip: SKIP_NO_SDK },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-sdk-dir-"));
  const profile = path.join(dir, "应用 数据");
  const expected = path.join(profile, "my-ego-sdk");
  const browserPipe = makePipeEndpoint("sdk-dir-b");
  const runnerPipe = makePipeEndpoint("sdk-dir-r");
  const server = await startMockBrowserServer(browserPipe);
  const saved = new Map(["MY_EGO_SDK_STATE_DIR", "EGO_BROWSER_STATE_DIR"].map(k => [k, process.env[k]]));
  let session;
  try {
    for (const key of saved.keys()) delete process.env[key];
    assert.equal(resolveSdkStateDir(profile, {}), expected);
    assert.equal(resolveSdkStateDir(undefined, { MY_EGO_USER_DATA_DIR: profile }), expected);
    if (process.platform === "win32") {
      assert.equal(resolveSdkStateDir(undefined, { LOCALAPPDATA: dir }), path.join(dir, "my-ego", "UserData", "my-ego-sdk"));
    }
    assert.equal(resolveSdkStateDir(profile, { EGO_BROWSER_STATE_DIR: "~/custom" }), "~/custom");
    assert.equal(resolveSdkStateDir(profile, { EGO_BROWSER_STATE_DIR: "external", MY_EGO_SDK_STATE_DIR: "mine" }), "mine");

    session = await launchMyEgo({ attach: true, browserPipe, runnerPipe, userDataDir: profile });
    const probe = 'console.log("SDK_LOCATION=" + JSON.stringify([process.env.EGO_BROWSER_STATE_DIR, Boolean(process.env.MY_EGO_HUMAN_TOKEN)]))';
    const worker = await callRunnerPipe(runnerPipe, { code: probe });
    assert.equal(worker.exitCode, 0, worker.stderr);
    const expectedOutput = "SDK_LOCATION=" + JSON.stringify([expected, false]);
    assert.ok(worker.stdout.includes(expectedOutput), worker.stdout);
    assert.equal(process.env.EGO_BROWSER_STATE_DIR, undefined);
    const { stdout } = await execFileAsync(process.execPath, [
      path.resolve(import.meta.dirname, "cli.mjs"), "--pipe", browserPipe, "-e", probe,
    ], {
      env: { ...process.env, MY_EGO_USER_DATA_DIR: profile, MY_EGO_HUMAN_TOKEN: crypto.randomUUID() },
      timeout: 15000, windowsHide: true,
    });
    assert.ok(stdout.includes(expectedOutput), stdout);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await session?.close();
    await server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test(
  "daemon-worker: resets TaskSpace selection between rounds & exposes imeType / getActionReceipt",
  { skip: SKIP_NO_SDK },
  async () => {
  const browserEndpoint = makePipeEndpoint("worker-m1m2-b");
  const runnerEndpoint = makePipeEndpoint("worker-m1m2-r");
  const server = await startMockBrowserServer(browserEndpoint);

  let session = null;
  try {
    session = await launchMyEgo({
      attach: true,
      browserPipe: browserEndpoint,
      runnerPipe: runnerEndpoint,
    });
    assert.equal(session.attached, true);
    assert.equal(session.child, null);

    // Round 1 selects space 1 and verifies imeType + getActionReceipt globals exist.
    const r1 = await callRunnerPipe(runnerEndpoint, {
      code: `
        const ts = await ego.createTaskSpace("leak-check");
        ego.useTaskSpace(ts.id);
        console.log("GLOBALS=" + JSON.stringify({
          imeType: typeof imeType,
          getActionReceipt: typeof getActionReceipt,
          id: ts.id,
        }));
      `,
    });
    assert.equal(r1.exitCode, 0, r1.stderr);
    assert.match(r1.stdout, /"imeType":"function","getActionReceipt":"function"/);

    // Round 2 must NOT inherit Round 1's selectedTaskSpaceId.
    const r2 = await callRunnerPipe(runnerEndpoint, {
      code: `
        const res = await ego.listTabs();
        console.log("R2_CODE=" + (res?.error_code || "OK"));
      `,
    });
    assert.equal(r2.exitCode, 0, r2.stderr);
    assert.match(r2.stdout, /R2_CODE=EGO_TASK_SPACE_NOT_SELECTED/);
  } finally {
    if (session) await session.close().catch(() => {});
    await server.close();
  }
});

test(
  "launch-my-ego: --list-browser-profiles CLI and synthetic syncFrom + attach option work cleanly",
  { skip: SKIP_NO_SDK },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const launcherPath = path.resolve(import.meta.dirname, "launch-my-ego.mjs");
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [launcherPath, "--list-browser-profiles"],
    { timeout: 10000 },
  );
  assert.equal(stderr, "");
  const discovered = JSON.parse(stdout);
  assert.ok(Array.isArray(discovered));

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-launcher-sync-"));
  const srcDir = path.join(root, "src-chrome");
  const dstDir = path.join(root, "dst-myego");
  const endpoint = makePipeEndpoint("attach-sync-b");
  const runnerPipe = makePipeEndpoint("attach-sync-r");
  const server = await startMockBrowserServer(endpoint);
  let session = null;
  try {
    await fsp.mkdir(path.join(srcDir, "Default"), { recursive: true });
    await fsp.writeFile(
      path.join(srcDir, "Local State"),
      JSON.stringify({
        profile: { info_cache: { Default: { name: "Work Synced" } } },
      }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(srcDir, "Default", "Bookmarks"),
      JSON.stringify({ roots: { bookmark_bar: { children: [] } }, version: 1 }),
      "utf8",
    );
    session = await launchMyEgo({
      attach: true,
      browserPipe: endpoint,
      runnerPipe,
      userDataDir: dstDir,
      syncFrom: "chrome",
      sourceProfile: "Default",
      syncOptions: { sourceUserDataDir: srcDir, items: ["bookmarks"] },
    });
    assert.equal(session.attached, true);
    assert.ok(session.syncReport);
    assert.equal(session.syncReport.profileName, "Work Synced");
  } finally {
    if (session) await session.close().catch(() => {});
    await server.close();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("launch-my-ego: resolveBrowserExe refuses silent fallback and startup surfaces stderr tail", async () => {
  assert.throws(
    () => resolveBrowserExe("Z:\\definitely-missing\\chrome.exe"),
    /not found/i,
  );

    await assert.rejects(
    () =>
      launchMyEgo({
        browserExe: process.execPath,
        browserPipe: makePipeEndpoint("bad-exe-b"),
        runnerPipe: makePipeEndpoint("bad-exe-r"),
        extraBrowserArgs: ["--definitely-invalid-flag-for-test"],
      }),
    (err) =>
      err instanceof Error &&
      /Browser exited prematurely during startup/i.test(err.message) &&
      /Browser stderr tail:/i.test(err.message),
  );
});

test("launch-my-ego: gracefulBrowserClose triggers Browser.close exitCode=0 before fallback taskkill", async () => {
  const { spawn } = await import("node:child_process");
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-graceful-"));
  const browserPipe = makePipeEndpoint("graceful-b");
  const mockHelperScript = `
    import net from "node:net";
    import { FrameDecoder, FAST_TAG_CDP } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "protocol.mjs")).href)};
    const pipeArg = process.argv.find((a) => a.startsWith("--ego-pipe="));
    const pipeName = pipeArg.slice("--ego-pipe=".length);
    const server = net.createServer((sock) => {
      const dec = new FrameDecoder();
      sock.on("data", (chunk) => {
        for (const raw of dec.pushRaw(chunk)) {
          if (raw[0] === FAST_TAG_CDP) {
            const cdp = JSON.parse(raw.toString("utf8", 1));
            if (cdp.method === "Browser.close") {
              server.close();
              sock.end();
              process.exit(0);
            }
          }
        }
      });
    });
    server.listen(pipeName, () => {
      process.stdout.write("READY\\n");
    });
  `;
  const mockScriptPath = path.join(profileDir, "mock-graceful.mjs");
  await fsp.writeFile(mockScriptPath, mockHelperScript, "utf8");

  const child = spawn(
    process.execPath,
    [mockScriptPath, `--ego-pipe=${browserPipe}`],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (d) => {
        if (d.toString("utf8").includes("READY")) resolve();
      });
    });
    const exited = await gracefulBrowserClose(browserPipe, child, 2500);
    assert.equal(exited, true);
    assert.equal(child.exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function callRunnerPipe(runnerPipe, req) {
  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection(runnerPipe, () => resolve(s));
    s.once("error", reject);
  });
  const decoder = new FrameDecoder();
  try {
    socket.write(encodeFrame(req));
    return await new Promise((resolve, reject) => {
      socket.on("data", (chunk) => {
        const frames = decoder.push(chunk);
        if (frames.length > 0) resolve(frames[0]);
      });
      socket.once("error", reject);
      socket.once("close", () =>
        reject(new Error("Runner socket closed before response")),
      );
    });
  } finally {
    socket.destroy();
  }
}

test(
  "daemon: enforces 4 MiB UTF-8 output cap cleanly and fires round timeout on stalled execution",
  { skip: SKIP_NO_SDK },
  async () => {
  const browserEndpoint = makePipeEndpoint("daemon-cap-b");
  const runnerEndpoint = makePipeEndpoint("daemon-cap-r");
  const server = await startMockBrowserServer(browserEndpoint);
  const prevTimeout = process.env.MY_EGO_ROUND_TIMEOUT_MS;
  process.env.MY_EGO_ROUND_TIMEOUT_MS = "800";

  let daemon = null;
  try {
    daemon = await startRunnerDaemon({
      browserPipe: browserEndpoint,
      runnerPipe: runnerEndpoint,
    });

    // ~5.4 MiB of 3-byte UTF-8 ("中") must be capped <= 4 MiB without splitting UTF-8 codepoints.
    const capRes = await callRunnerPipe(runnerEndpoint, {
      code: 'process.stdout.write("中".repeat(1800000));',
    });
    assert.equal(capRes.exitCode, 0, capRes.stderr);
    assert.ok(
      Buffer.byteLength(capRes.stdout, "utf8") <= 4 * 1024 * 1024,
      `Expected <= 4 MiB UTF-8, got ${Buffer.byteLength(capRes.stdout, "utf8")}`,
    );
    assert.match(capRes.stdout, /\[truncated >4 MiB\]/);
    assert.equal(
      capRes.stdout.includes("\uFFFD"),
      false,
      "UTF-8 truncation must not produce U+FFFD replacement chars",
    );

    // Timeout watchdog must abort stalled script within MY_EGO_ROUND_TIMEOUT_MS.
    const t0 = Date.now();
    const timeoutRes = await callRunnerPipe(runnerEndpoint, {
      code: "await new Promise(() => {});",
    });
    const elapsed = Date.now() - t0;
    assert.equal(timeoutRes.exitCode, 1);
    assert.match(timeoutRes.stderr, /timed out after 800ms/i);
    assert.ok(elapsed < 5000, `Timeout took too long: ${elapsed}ms`);
  } finally {
    if (prevTimeout === undefined) {
      delete process.env.MY_EGO_ROUND_TIMEOUT_MS;
    } else {
      process.env.MY_EGO_ROUND_TIMEOUT_MS = prevTimeout;
    }
    if (daemon) await daemon.close().catch(() => {});
    await server.close();
  }
});

test(
  "onboard: discovers synthetic profile, syncs safely, creates shortcuts/shims, and --onboard dry-run exits 0",
  { skip: SKIP_NON_WIN },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-onboard-"));
  const fakeChromeRoot = path.join(tmpRoot, "ChromeUserData");
  const fakeDefaultProfile = path.join(fakeChromeRoot, "Default");
  const targetUserDataDir = path.join(tmpRoot, "TargetUserData");
  const shortcutDir = path.join(tmpRoot, "Shortcuts");
  const binDir = path.join(tmpRoot, "Bin");

  try {
    await fsp.mkdir(fakeDefaultProfile, { recursive: true });
    await fsp.writeFile(
      path.join(fakeChromeRoot, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: {
              name: "Work Profile",
              user_name: "work@example.com",
            },
          },
        },
      }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(fakeDefaultProfile, "Bookmarks"),
      JSON.stringify({ checksum: "abc", roots: { bookmark_bar: { children: [] } }, version: 1 }),
      "utf8",
    );
    await fsp.writeFile(
      path.join(fakeDefaultProfile, "Preferences"),
      JSON.stringify({ profile: { name: "Work Profile" } }),
      "utf8",
    );

    const noOptInRes = await runOnboarding({
      nonInteractive: true,
      browser: "chrome",
      sourceProfile: "Default",
      targetUserDataDir,
      discoverOptions: {
        browserRoots: {
          chrome: fakeChromeRoot,
          edge: path.join(tmpRoot, "NoEdge"),
          brave: path.join(tmpRoot, "NoBrave"),
        },
      },
    });
    assert.equal(noOptInRes.syncReport?.noOp, true);
    assert.equal(noOptInRes.syncReport?.wroteAnything, false);

    const res = await runOnboarding({
      nonInteractive: true,
      browser: "chrome",
      sourceProfile: "Default",
      items: ["bookmarks", "preferences"],
      targetUserDataDir,
      installShortcut: true,
      shortcutDir,
      binDir,
      discoverOptions: {
        browserRoots: {
          chrome: fakeChromeRoot,
          edge: path.join(tmpRoot, "NoEdge"),
          brave: path.join(tmpRoot, "NoBrave"),
        },
      },
    });

    assert.equal(res.discoveredProfiles.length, 1);
    assert.equal(res.selectedProfile?.email, "work@example.com");
    assert.ok(res.syncReport, "Expected syncReport from synthetic Chrome profile");
    assert.equal(
      await fsp.readFile(path.join(targetUserDataDir, "Default", "Bookmarks"), "utf8").then((s) => s.includes("bookmark_bar")),
      true,
    );
    assert.equal(res.shortcutReport?.installed, true);
    assert.ok(
      res.shortcutReport?.shortcuts.some((p) => p.endsWith("my-ego Browser.lnk")),
      `Expected my-ego Browser.lnk shortcut in temp shortcutDir, got: ${res.shortcutReport?.shortcuts}`,
    );
    const launchCmd = await fsp.readFile(path.join(binDir, "my-ego-launch.cmd"), "utf8");
    const onboardCmd = await fsp.readFile(path.join(binDir, "my-ego-onboard.cmd"), "utf8");
    assert.match(launchCmd, /launch-my-ego\.mjs/);
    assert.match(onboardCmd, /onboard\.mjs/);

    const launcherPath = path.resolve(import.meta.dirname, "launch-my-ego.mjs");
    const cliDryRun = await execFileAsync(
      process.execPath,
      [launcherPath, "--onboard", "--dry-run", "--json", "--non-interactive"],
      { timeout: 10000, windowsHide: true },
    );
    const parsedDry = JSON.parse(cliDryRun.stdout);
    assert.equal(Array.isArray(parsedDry.discoveredProfiles), true);
    assert.equal(parsedDry.syncReport, null);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test(
  "export-chromium-patches.ps1: exports clean numbered patches excluding ego_native/ and passes VerifyReverseCheck",
  { skip: SKIP_NON_WIN },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-patches-"));
  const repoDir = path.join(tmpRoot, "chromium-src");
  const patchesDir = path.join(tmpRoot, "patches");
  const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "export-chromium-patches.ps1");

  try {
    await fsp.mkdir(path.join(repoDir, "chrome", "browser"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "sandbox", "policy"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "ego_native"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, "chrome", "browser", "chrome_browser_main.cc"), "// v1\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "sandbox", "policy", "features.cc"), "// sandbox v1\n", "utf8");

    await execFileAsync("git", ["-C", repoDir, "init"], { windowsHide: true });
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { windowsHide: true });
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Tester"], { windowsHide: true });
    await execFileAsync("git", ["-C", repoDir, "add", "chrome/browser/chrome_browser_main.cc", "sandbox/policy/features.cc"], { windowsHide: true });
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "init"], { windowsHide: true });

    // Create modified, untracked, and ego_native files plus a stale patch file.
    await fsp.writeFile(path.join(repoDir, "chrome", "browser", "chrome_browser_main.cc"), "// v2\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "chrome", "browser", "ego_chrome_extra_parts.cc"), "// new untracked\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "sandbox", "policy", "features.cc"), "// sandbox v2\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "ego_native", "junction_file.cc"), "// should be excluded\n", "utf8");
    await fsp.mkdir(patchesDir, { recursive: true });
    await fsp.writeFile(path.join(patchesDir, "9999-stale.patch"), "stale\n", "utf8");

    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        "-ChromiumSrc",
        repoDir,
        "-PatchesDir",
        patchesDir,
        "-VerifyReverseCheck",
      ],
      { timeout: 15000, windowsHide: true },
    );

    const files = await fsp.readdir(patchesDir);
    assert.equal(files.includes("9999-stale.patch"), false, "Stale patch should be removed");
    assert.ok(files.includes("0001-chrome-browser-ego-host.patch"), `Files: ${files}`);
    assert.ok(files.includes("0004-sandbox-and-branding.patch"), `Files: ${files}`);
    const patch1 = await fsp.readFile(path.join(patchesDir, "0001-chrome-browser-ego-host.patch"), "utf8");
    const patch4 = await fsp.readFile(path.join(patchesDir, "0004-sandbox-and-branding.patch"), "utf8");
    assert.match(patch1, /ego_chrome_extra_parts\.cc/);
    assert.match(patch4, /sandbox\/policy\/features\.cc/);
    assert.doesNotMatch(patch1 + patch4, /ego_native/);
    assert.match(stdout, /OK: 0001-chrome-browser-ego-host\.patch/);
    assert.match(stdout, /OK: 0004-sandbox-and-branding\.patch/);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test(
  "ego-shim & daemon-worker: Phase 3 snapshotDiff, networkCapture, setSpacePolicy, and smartSubmit helpers",
  { skip: SKIP_NO_SDK },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const { FAST_TAG_CDP, encodeTaggedFrame } = await import("./protocol.mjs");

  const pipeEndpoint = makePipeEndpoint("phase3-shim");
  const runnerEndpoint = makePipeEndpoint("phase3-runner");
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p3-state-"));
  const recordedRpcs = [];
  const recordedCdps = [];
  let cdpSeq = 1;

  const mockServer = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.pushRaw(chunk)) {
        if (raw[0] === FAST_TAG_CDP) {
          const msg = JSON.parse(raw.toString("utf8", 1));
          recordedCdps.push(msg);
          let result = {};
          if (msg.method === "Target.getTargets") {
            result = { targetInfos: [{ targetId: "tgt-1", type: "page", url: "https://example.test/" }] };
          } else if (msg.method === "Target.attachToTarget") {
            result = { sessionId: "sess-1" };
          } else if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression || "");
            if (expr.includes("tagName")) {
              const selArg = expr.match(/"(#[a-zA-Z0-9_-]+)"/)?.[1] || "";
              result = {
                result: {
                  type: "object",
                  value: selArg === "#cat" ? { tag: "select", type: "" } : { tag: "input", type: "text" },
                },
              };
            } else {
              result = { result: { type: "object", value: { ok: true } } };
            }
          } else if (msg.method === "egoAutomated.getActionReceipt") {
            result = {
              navStarted: false,
              navCommitted: false,
              sameDocNav: false,
              popupOpened: false,
              dialogOpened: false,
              seq: cdpSeq++,
              targetId: "tgt-1",
              tagName: "button",
              valueChanged: true,
              urlChanged: false,
              domMutations: 1,
              newDialogs: 0,
              durationMs: 12,
            };
          } else {
            result = { ok: true };
          }
          socket.write(
            encodeTaggedFrame(
              FAST_TAG_CDP,
              JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }),
            ),
          );
          continue;
        }

        const req = JSON.parse(raw.toString("utf8"));
        recordedRpcs.push(req);
        let result = { ok: true };
        if (req.method === "listProfiles") {
          result = { profiles: [{ id: "default", name: "Default" }] };
        } else if (req.method === "createTaskSpace" || req.method === "claimTaskSpace") {
          result = { id: 7, taskId: "task-7", name: req.params?.name || "p3", policyMode: "full" };
        } else if (req.method === "listTaskSpaces") {
          result = { taskSpaces: [{ id: 7, taskId: "task-7", name: "p3", policyMode: "full" }] };
        } else if (req.method === "listTabs") {
          result = { tabs: [{ targetId: "tgt-1", title: "Phase 3", url: "https://example.test/" }] };
        } else if (req.method === "snapshot") {
          result = {
            content: "diff content",
            refs: {},
            unchanged: Boolean(req.params?.options?.diff),
            changedLines: ["@1 button Submit"],
            addedCount: 1,
            removedCount: 0,
          };
        } else if (req.method === "setSpacePolicy") {
          result = { ok: true, taskSpaceId: req.params?.taskSpaceId ?? 7, policyMode: req.params?.policyMode || "full" };
        } else if (req.method === "enableNetworkCapture") {
          result = { ok: true, taskSpaceId: req.params?.taskSpaceId ?? 7, enabled: true, entryCount: 0, totalBytes: 0 };
        } else if (req.method === "getNetworkCaptures") {
          result = {
            taskSpaceId: req.params?.taskSpaceId ?? 7,
            enabled: true,
            entryCount: 1,
            totalBytes: 128,
            evictedCount: 0,
            entries: [{ requestId: "r1", url: "https://example.test/api", method: "GET", status: 200 }],
          };
        } else if (req.method === "clearNetworkCaptures") {
          result = { ok: true, taskSpaceId: req.params?.taskSpaceId ?? 7, clearedCount: 1 };
        }
        socket.write(encodeFrame({ id: req.id, result }));
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(pipeEndpoint, resolve));
  let shim = null;
  let daemon = null;
  const prevStateDir = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = stateDir;

  try {
    shim = await createEgoShim(pipeEndpoint);

    // Sync JS validation checks on ego-shim Phase 3 methods
    assert.throws(
      () => shim.ego.snapshot({ diff: "yes" }),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.setSpacePolicy("invalid_mode"),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.enableNetworkCapture({ maxBodyBytes: -1 }),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );

    const policyRes = await shim.ego.setSpacePolicy("guarded", { taskSpaceId: 7 });
    assert.equal(policyRes.policyMode, "guarded");
    const snapDiffRes = await shim.ego.snapshotDiff({ scope: "full_page", taskSpaceId: 7 });
    assert.equal(snapDiffRes.unchanged, true);
    await shim.ego.enableNetworkCapture({ taskSpaceId: 7, includeBody: true });
    const caps = await shim.ego.getNetworkCaptures({ taskSpaceId: 7 });
    assert.equal(caps.entries.length, 1);
    const clr = await shim.ego.clearNetworkCaptures({ taskSpaceId: 7 });
    assert.equal(clr.clearedCount, 1);

    await shim.close();
    shim = null;

    // Daemon-worker round helpers check
    daemon = await startRunnerDaemon({
      browserPipe: pipeEndpoint,
      runnerPipe: runnerEndpoint,
    });
    const roundRes = await callRunnerPipe(runnerEndpoint, {
      code: `
        const fakePage = {
          spaceId: 7,
          targetId: "tgt-1",
          actions: [],
          async evaluate(fn, sel) {
            return sel === "#cat" ? { tag: "select", type: "" } : { tag: "input", type: "text" };
          },
          async fill(sel, val) { this.actions.push(["fill", sel, val]); },
          async selectOption(sel, val) { this.actions.push(["selectOption", sel, val]); },
          async click(sel) { this.actions.push(["click", sel]); },
          async waitForTimeout() {},
          async cdp(method, params) {
            if (method === "egoAutomated.getActionReceipt") {
              return { navStarted: false, valueChanged: true, domMutations: 2, seq: 9 };
            }
            return { ok: true, method, params };
          },
        };
        const fakeTask = { spaceId: 7 };
        const d = await snapshotDiff(fakePage, { scope: "full_page" });
        const p = await setSpacePolicy(fakeTask, "guarded");
        const e = await enableNetworkCapture(fakeTask, { includeBody: true });
        const g = await getNetworkCaptures(fakeTask);
        const c = await clearNetworkCaptures(fakeTask);
        const s = await smartSubmit(fakePage, {
          fields: { "#name": "Ada", "#cat": "beta" },
          submitSelector: "#go",
          settleMs: 0,
        });
        cliLog(JSON.stringify({ d, p, e, gCount: g.entries.length, c, s, actions: fakePage.actions }));
      `,
    });
    assert.equal(roundRes.exitCode, 0, roundRes.stderr);
    const parsed = JSON.parse(roundRes.stdout.trim());
    assert.equal(parsed.d.unchanged, true);
    assert.equal(parsed.p.policyMode, "guarded");
    assert.equal(parsed.e.enabled, true);
    assert.equal(parsed.gCount, 1);
    assert.equal(parsed.c.clearedCount, 1);
    assert.equal(parsed.s.submitted, true);
    assert.deepEqual(parsed.s.fieldsFilled, ["#name", "#cat"]);
    assert.equal(parsed.s.receipt?.domMutations, 2);
    assert.deepEqual(parsed.actions, [
      ["fill", "#name", "Ada"],
      ["selectOption", "#cat", "beta"],
      ["click", "#go"],
    ]);

    const snapCall = recordedRpcs.find((r) => r.method === "snapshot");
    assert.equal(snapCall?.params?.taskSpaceId, 7);
    assert.equal(snapCall?.params?.options?.diff, true);
  } finally {
    if (prevStateDir === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevStateDir;
    if (shim) await shim.close().catch(() => {});
    if (daemon) await daemon.close().catch(() => {});
    await new Promise((resolve) => mockServer.close(resolve));
    await fsp.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("ego-shim: includeRefs, literal text insertion, and explicit search textarea Enter", async () => {
  const { FAST_TAG_CDP, encodeTaggedFrame } = await import("./protocol.mjs");
  const endpoint = makePipeEndpoint("p5-enter-shim");
  const recordedRpcs = [];
  const recordedCdps = [];
  let activeProbeKind = "single_input";
  let requestSubmitCalled = false;

  const mockServer = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.pushRaw(chunk)) {
        if (raw[0] === FAST_TAG_CDP) {
          const msg = JSON.parse(raw.toString("utf8", 1));
          recordedCdps.push(msg);
          let result = {};
          if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression || "");
            if (expr.includes('Symbol.for("myEgo.enterState")')) {
              if (expr.includes("state.form.requestSubmit")) {
                requestSubmitCalled = true;
                result = { result: { type: "object", value: { fallback: true } } };
              } else {
                result = {
                  result: {
                    type: "object",
                    value: { kind: activeProbeKind },
                  },
                };
              }
            } else {
              result = { result: { type: "object", value: {} } };
            }
          }
          socket.write(
            encodeTaggedFrame(
              FAST_TAG_CDP,
              JSON.stringify({
                id: msg.id,
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
                result,
              }),
            ),
          );
          continue;
        }
        const req = JSON.parse(raw.toString("utf8"));
        recordedRpcs.push(req);
        if (req.method === "snapshot") {
          socket.write(
            encodeFrame({
              id: req.id,
              result: {
                content: "[unchanged]",
                refs: req.params?.options?.includeRefs ? [{ refId: 1, ref: "e1" }] : [],
                refsOmitted: !req.params?.options?.includeRefs,
                unchanged: true,
              },
            }),
          );
          continue;
        }
        socket.write(encodeFrame({ id: req.id, result: { ok: true } }));
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(endpoint, resolve));
  let shim = null;
  try {
    shim = await createEgoShim(endpoint);

    // 1. includeRefs validation and forwarding
    assert.throws(
      () => shim.ego.snapshotDiff({ includeRefs: "yes" }),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );
    const omitRes = await shim.ego.snapshotDiff({ scope: "full_page" });
    assert.equal(omitRes.refsOmitted, true);
    assert.deepEqual(omitRes.refs, []);
    const incRes = await shim.ego.snapshotDiff({
      scope: "full_page",
      includeRefs: true,
    });
    assert.equal(incRes.refs.length, 1);

    // 2. Literal text has no submit intent. Rewriting CR/LF into key events
    // used to send messages from editors that listen for Enter.
    const receivedReplies = [];
    shim.ego.onCDPMessage = (raw) => {
      receivedReplies.push(JSON.parse(raw));
    };
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 101,
        sessionId: "sess-1",
        method: "Input.insertText",
        params: { text: "\r\n" },
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(recordedCdps, [
      { id: 101, sessionId: "sess-1", method: "Input.insertText", params: { text: "\r\n" } },
    ]);
    assert.ok(receivedReplies.some((r) => r.id === 101));

    // 3. Explicit search textarea Enter strips text:"\r" and can use a
    // same-origin GET fallback on keyUp. Ordinary forms stay native.
    recordedCdps.length = 0;
    receivedReplies.length = 0;
    activeProbeKind = "search_textarea";
    requestSubmitCalled = false;
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 201,
        sessionId: "sess-2",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          text: "\r",
          unmodifiedText: "\r",
          modifiers: 0,
        },
      }),
    );
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 202,
        sessionId: "sess-2",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          modifiers: 0,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    const downEvt = recordedCdps.find(
      (c) => c.method === "Input.dispatchKeyEvent" && c.id === 201,
    );
    assert.ok(downEvt, "Expected keyDown id 201");
    assert.equal(downEvt.params.type, "rawKeyDown");
    assert.equal(downEvt.params.text, undefined);
    assert.equal(requestSubmitCalled, true);
    assert.ok(receivedReplies.some((r) => r.id === 202));

    // 4. Regular multi-line textarea ("other") preserves text:"\r" untouched
    recordedCdps.length = 0;
    activeProbeKind = "other";
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 301,
        sessionId: "sess-3",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          text: "\r",
          unmodifiedText: "\r",
          modifiers: 0,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    const regularDown = recordedCdps.find(
      (c) => c.method === "Input.dispatchKeyEvent" && c.id === 301,
    );
    assert.equal(regularDown?.params?.type, "keyDown");
    assert.equal(regularDown?.params?.text, "\r");
  } finally {
    if (shim) await shim.close().catch(() => {});
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("launch-my-ego: resolveBrowserExe priority and single-instance daemon lock", async () => {
  const fs = await import("node:fs");
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const { acquireExclusiveFileLock, getDaemonLockPaths } = await import(
    "./launch-my-ego.mjs"
  );

  // Priority: explicit -> MY_EGO_BROWSER_EXE -> dist/release/chrome.exe -> out/perf/chrome.exe
  const prevEnvExe = process.env.MY_EGO_BROWSER_EXE;
  try {
    process.env.MY_EGO_BROWSER_EXE = process.execPath;
    assert.equal(resolveBrowserExe(import.meta.filename), import.meta.filename);
    assert.equal(resolveBrowserExe(), process.execPath);
    delete process.env.MY_EGO_BROWSER_EXE;

    const releasePath = path.resolve(
      import.meta.dirname,
      "..",
      "dist",
      "release",
      "chrome.exe",
    );
    const perfPath = getChromiumPaths().chromePerfExe;
    const expectedDefault = fs.existsSync(releasePath) ? releasePath : perfPath;
    if (fs.existsSync(expectedDefault)) {
      assert.equal(resolveBrowserExe(), expectedDefault);
    }
  } finally {
    if (prevEnvExe === undefined) delete process.env.MY_EGO_BROWSER_EXE;
    else process.env.MY_EGO_BROWSER_EXE = prevEnvExe;
  }

  // Exclusive lock blocks concurrent acquisition, refuses stealing live PIDs regardless of age,
  // verifies lockToken on release, and recovers dead-PID locks.
  const tmpState = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-lock-"));
  const runnerPipe = makePipeEndpoint("lock-test");
  const { lockPath } = getDaemonLockPaths(runnerPipe, tmpState);
  let lock = null;
  try {
    lock = await acquireExclusiveFileLock(lockPath, { timeoutMs: 1000 });
    assert.ok(lock.lockToken && lock.lockToken.length === 32);
    await assert.rejects(
      () => acquireExclusiveFileLock(lockPath, { timeoutMs: 120, pollMs: 20 }),
      (e) => e?.code === "EGO_LOCK_TIMEOUT",
    );

    // If lockToken in the file belongs to another holder, release() MUST NOT unlink it.
    const originalRaw = await fsp.readFile(lockPath, "utf8");
    const originalInfo = JSON.parse(originalRaw);
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ ...originalInfo, lockToken: "other-holder-token" }),
      "utf8",
    );
    await lock.release();
    lock = null;
    assert.equal(fs.existsSync(lockPath), true, "release() must not delete foreign lockToken");

    // Live-PID lock MUST NEVER be stolen regardless of old createdAt timestamp.
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        lockToken: "live-old-token",
        createdAt: Date.now() - 24 * 60 * 60 * 1000,
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        acquireExclusiveFileLock(lockPath, {
          timeoutMs: 150,
          pollMs: 20,
          staleAgeMs: 1,
        }),
      (e) => e?.code === "EGO_LOCK_TIMEOUT",
    );

    // Stale dead PID lock must be automatically recovered
    await fsp.writeFile(
      lockPath,
      JSON.stringify({ pid: 99999999, createdAt: Date.now() }),
      "utf8",
    );
    lock = await acquireExclusiveFileLock(lockPath, { timeoutMs: 500 });
    assert.ok(lock);
  } finally {
    if (lock) await lock.release().catch(() => {});
    await fsp.rm(tmpState, { recursive: true, force: true }).catch(() => {});
  }
});

test(
  "launch-my-ego: strict *S-1-15-2-2 LPAC ACL check rejects S-1-15-2-1 alone",
  { skip: SKIP_NON_WIN },
  async () => {
  const fs = await import("node:fs");
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const {
    ensureWindowsLpacAcl,
    hasWindowsLpacRxAcl,
    isRestrictedLpacIcaclsText,
  } = await import("./launch-my-ego.mjs");

  // S-1-15-2-1 (ALL APPLICATION PACKAGES) alone MUST fail!
  assert.equal(
    isRestrictedLpacIcaclsText(
      "C:\\app APPLICATION PACKAGE AUTHORITY\\ALL APPLICATION PACKAGES:(OI)(CI)(RX)\n",
    ),
    false,
  );
  assert.equal(
    isRestrictedLpacIcaclsText("C:\\app *S-1-15-2-1:(OI)(CI)(RX)\n"),
    false,
  );
  // S-1-15-2-2 / ALL RESTRICTED APPLICATION PACKAGES / localized must pass!
  assert.equal(
    isRestrictedLpacIcaclsText(
      "C:\\app APPLICATION PACKAGE AUTHORITY\\ALL RESTRICTED APPLICATION PACKAGES:(OI)(CI)(RX)\n",
    ),
    true,
  );
  assert.equal(
    isRestrictedLpacIcaclsText("C:\\app *S-1-15-2-2:(OI)(CI)(RX)\n"),
    true,
  );
  assert.equal(
    isRestrictedLpacIcaclsText(
      "C:\\app APPLICATION PACKAGE AUTHORITY\\所有受限制的应用程序包:(OI)(CI)(RX)\n",
    ),
    true,
  );

  if (process.platform === "win32") {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-lpac-"));
    try {
      assert.equal(hasWindowsLpacRxAcl(tmpDir), false);
      const granted = ensureWindowsLpacAcl(tmpDir);
      assert.equal(granted.granted, true);
      assert.equal(hasWindowsLpacRxAcl(tmpDir), true);
      assert.equal(fs.existsSync(tmpDir), true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test("ego-shim: Phase 6 RPCs (hello, revokeSpace, setDefaultPolicy, openUserWindow, createTaskSpace options) & Enter SPA suppression", async () => {
  const { FAST_TAG_CDP, encodeTaggedFrame } = await import("./protocol.mjs");
  const endpoint = makePipeEndpoint("p6-shim-rpcs");
  const recordedRpcs = [];
  const recordedCdps = [];

  const mockServer = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.pushRaw(chunk)) {
        if (raw[0] === FAST_TAG_CDP) {
          const msg = JSON.parse(raw.toString("utf8", 1));
          recordedCdps.push(msg);
          socket.write(
            encodeTaggedFrame(
              FAST_TAG_CDP,
              JSON.stringify({
                id: msg.id,
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
                result: { result: { type: "object", value: { kind: "single_input" } } },
              }),
            ),
          );
          continue;
        }
        const req = JSON.parse(raw.toString("utf8"));
        recordedRpcs.push(req);
        if (req.method === "createTaskSpace") {
          socket.write(
            encodeFrame({
              id: req.id,
              result: { id: 42, taskId: req.params.name, name: req.params.name },
            }),
          );
        } else {
          socket.write(encodeFrame({ id: req.id, result: { ok: true } }));
        }
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(endpoint, resolve));
  let shim = null;
  try {
    shim = await createEgoShim(endpoint);
    const hRes = await shim.ego.hello({
      agentId: "agent-a",
      agentLabel: "Agent A",
      role: "human",
      humanToken: "deadbeef",
    });
    assert.equal(hRes.ok, true);

    const tsObj = await shim.ego.createTaskSpace("eph-space", {
      profileId: "Default",
      isolation: "ephemeral",
      windowMode: "tabGroup",
    });
    assert.equal(tsObj.id, 42);

    const tsLegacy = await shim.ego.createTaskSpace("legacy-space", "Work");
    assert.equal(tsLegacy.id, 42);

    await shim.ego.setDefaultPolicy("guarded");
    await shim.ego.openUserWindow({ url: "https://example.com", profileId: "Default" });
    await shim.ego.revokeSpace({ all: true, reason: "human_paused" });

    assert.throws(
      () => shim.ego.hello({ role: "admin" }),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.createTaskSpace("bad-iso", { isolation: "bogus" }),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );
    assert.throws(
      () => shim.ego.setDefaultPolicy("invalid"),
      (e) => e instanceof TypeError && e.error_code === "EGO_INVALID_ARGUMENT",
    );

    const revokeCall = recordedRpcs.find((r) => r.method === "revokeSpace");
    assert.equal(revokeCall?.params?.all, true);
    assert.equal(revokeCall?.params?.taskSpaceId, undefined);
    const createObjCall = recordedRpcs.find(
      (r) => r.method === "createTaskSpace" && r.params?.name === "eph-space",
    );
    assert.equal(createObjCall?.params?.isolation, "ephemeral");
    assert.equal(createObjCall?.params?.windowMode, "tabGroup");
    assert.equal(createObjCall?.params?.profileId, "Default");

    // Verify keyDown probe attaches capture+bubble window listeners, uses Symbol.for,
    // and suppresses requestSubmit when SPA calls preventDefault() or starts fetch().
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 501,
        sessionId: "sess-spa",
        method: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          modifiers: 0,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    const probeEval = recordedCdps.find((c) => c.method === "Runtime.evaluate");
    const expr = String(probeEval?.params?.expression || "");
    assert.ok(!expr.includes("__myEgoEnterState"), "Must not touch window.__myEgoEnterState");
    assert.ok(expr.includes('Symbol.for("myEgo.enterState")'));
    assert.ok(expr.includes('window.addEventListener("keydown", onWinKeyDownCapture, { capture: true })'));
    assert.ok(expr.includes('window.addEventListener("keydown", onWinKeyDownBubble, { capture: false })'));
    assert.ok(expr.includes("state.networkInflight"));
  } finally {
    if (shim) await shim.close().catch(() => {});
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test(
  "daemon: per-agent parallel worker pool executes 4 agents concurrently, isolates crashes, and evicts LRU",
  { skip: !HAS_UPSTREAM_SDK && "requires sibling citrolabs/ego-lite SDK build or MY_EGO_SDK_PATH" },
  async () => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-pool-state-"));
  const prevStateDir = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = stateDir;

  const browserEndpoint = makePipeEndpoint("pool-browser");
  const runnerEndpoint = makePipeEndpoint("pool-runner");
  const recordedHellos = [];

  const mockServer = net.createServer((socket) => {
    const decoder = new FrameDecoder();
    socket.on("data", (chunk) => {
      for (const req of decoder.push(chunk)) {
        if (req.method === "hello") {
          recordedHellos.push(req.params);
          socket.write(
            encodeFrame({
              id: req.id,
              result: {
                ok: true,
                principalId: req.params?.agentId || "default",
                role: req.params?.role || "agent",
              },
            }),
          );
          continue;
        }
        socket.write(encodeFrame({ id: req.id, result: { ok: true } }));
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(browserEndpoint, resolve));
  const callRunner = (payload) =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection(runnerEndpoint);
      const dec = new FrameDecoder();
      sock.once("error", reject);
      sock.once("connect", () => sock.write(encodeFrame(payload)));
      sock.on("data", (chunk) => {
        const frames = dec.push(chunk);
        if (frames.length > 0) {
          sock.end();
          resolve(frames[0]);
        }
      });
    });

  let daemon = null;
  try {
    daemon = await startRunnerDaemon({
      browserPipe: browserEndpoint,
      runnerPipe: runnerEndpoint,
      sdkPath: SDK_DIST_PATH,
      maxWorkers: 4,
    });

    // 1. 4 distinct agents run truly in parallel (each sleeps 300ms; total < 900ms vs 1200ms serial)
    const t0 = Date.now();
    const parallelResults = await Promise.all(
      ["alpha", "beta", "gamma", "delta"].map((agentId) =>
        callRunner({
          agentId,
          agentLabel: `Label-${agentId}`,
          code: `
            globalThis.__who = ${JSON.stringify(agentId)};
            await new Promise((r) => setTimeout(r, 300));
            cliLog("AGENT=" + globalThis.__who + " PID=" + process.pid);
          `,
        }),
      ),
    );
    const elapsedMs = Date.now() - t0;
    for (const r of parallelResults) {
      assert.equal(r.exitCode, 0, r.stderr);
    }
    const pids = parallelResults.map((r) => Number(r.stdout.match(/PID=(\d+)/)?.[1]));
    assert.equal(new Set(pids).size, 4, `Expected 4 distinct worker PIDs, got ${pids}`);
    assert.ok(elapsedMs < 950, `Expected parallel 4-agent execution <950ms, took ${elapsedMs}ms`);
    for (const agentId of ["alpha", "beta", "gamma", "delta"]) {
      assert.ok(
        recordedHellos.some((h) => h.agentId === agentId && h.role === "agent"),
        `Expected hello handshake for ${agentId}`,
      );
    }

    // 2. Same agentId runs serially preserving round order & worker PID
    const serialPids = [];
    const serialRes = await Promise.all([
      callRunner({
        agentId: "alpha",
        code: 'await new Promise(r => setTimeout(r, 120)); globalThis.__seq = 1; cliLog("S1=" + process.pid);',
      }),
      callRunner({
        agentId: "alpha",
        code: 'cliLog("S2=" + globalThis.__seq + ":" + process.pid);',
      }),
    ]);
    assert.equal(serialRes[0].exitCode, 0, serialRes[0].stderr);
    assert.equal(serialRes[1].exitCode, 0, serialRes[1].stderr);
    serialPids.push(
      serialRes[0].stdout.match(/S1=(\d+)/)?.[1],
      serialRes[1].stdout.match(/S2=1:(\d+)/)?.[1],
    );
    assert.ok(serialPids[0] && serialPids[0] === serialPids[1], "Same agentId must reuse worker serially");

    // 3. Worker crash in one agent does NOT kill sibling agent
    const crashOutcome = await Promise.all([
      callRunner({
        agentId: "beta",
        code: 'setTimeout(() => process.kill(process.pid, "SIGKILL"), 40); await new Promise(r => setTimeout(r, 500));',
      }),
      callRunner({
        agentId: "gamma",
        code: 'await new Promise(r => setTimeout(r, 200)); cliLog("GAMMA_SURVIVED");',
      }),
    ]);
    assert.notEqual(crashOutcome[0].exitCode, 0);
    assert.equal(crashOutcome[1].exitCode, 0, crashOutcome[1].stderr);
    assert.match(crashOutcome[1].stdout, /GAMMA_SURVIVED/);

    // 4. 5th distinct agent evicts LRU idle worker while keeping liveWorkers <= maxWorkers (4)
    const fifth = await callRunner({
      agentId: "epsilon",
      code: 'cliLog("EPSILON_OK");',
    });
    assert.equal(fifth.exitCode, 0, fifth.stderr);
    assert.match(fifth.stdout, /EPSILON_OK/);
    assert.ok(daemon.getPoolStats().liveWorkers <= 4);
  } finally {
    if (prevStateDir === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevStateDir;
    if (daemon) await daemon.close().catch(() => {});
    await new Promise((resolve) => mockServer.close(resolve));
    await fsp.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});
