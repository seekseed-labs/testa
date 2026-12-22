import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { startFixtureServer } from "../bench/fixture-server.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import { resolveTestContentShellExe } from "./local-paths.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CONTENT_SHELL_EXE = resolveTestContentShellExe({ preferPerf: true });
const SDK_DIST_PATH = path.resolve(
  REPO_ROOT,
  "../ego-lite/package/ego-browser/dist/out/index.js",
);

function makePipeEndpoint() {
  const rand = crypto.randomBytes(4).toString("hex");
  return `\\\\.\\pipe\\my-ego-cs-m1-${process.pid}-${rand}`;
}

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

async function connectWithRetry(endpoint, child, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `content_shell exited early (code=${child.exitCode}): ${getLogs()}`,
      );
    }
    try {
      return await createEgoShim(endpoint);
    } catch (err) {
      lastError = err;
      if (err && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      throw err;
    }
  }
  throw new Error(
    `Timed out connecting to ${endpoint} after ${timeoutMs}ms (last=${lastError?.message}). Logs:\n${getLogs()}`,
  );
}

test(
  "content-shell-m1: unmodified ego-browser SDK drives real Chromium content_shell via Named Pipe",
  { timeout: 60000 },
  async () => {
    assert.ok(
      fs.existsSync(CONTENT_SHELL_EXE),
      `Missing compiled content_shell.exe at ${CONTENT_SHELL_EXE}`,
    );

    const endpoint = makePipeEndpoint();
    const userDataDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-cs-profile-"),
    );
    const shotPath = path.join(userDataDir, "m1-visual.png");
    const fixture = await startFixtureServer();

    const child = spawn(
      CONTENT_SHELL_EXE,
      [
        `--ego-pipe=${endpoint}`,
        `--user-data-dir=${userDataDir}`,
        "--enable-logging=stderr",
        "--disable-background-networking",
        "--disable-field-trial-config",
        "--disable-gpu",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let logs = "";
    child.stdout.on("data", (d) => {
      logs += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      logs += d.toString("utf8");
    });

    const originalConsole = globalThis.console;
    let shim = null;
    let sdk = null;

    try {
      shim = await connectWithRetry(endpoint, child, () => logs, 15000);
      globalThis.ego = shim.ego;

      sdk = await import(pathToFileURL(SDK_DIST_PATH).href);
      sdk.installEgoSdk(globalThis);

      // 1. profiles()
      const profileList = await globalThis.profiles();
      assert.ok(Array.isArray(profileList));
      assert.equal(profileList[0].id, "Default");

      // 2. taskSpace() opens a live content::Shell window
      const task = await globalThis.taskSpace("m1-real-browser");
      assert.ok(task);
      const page = task.page("p1");
      assert.ok(page);

      // 3. page.goto() loads real HTTP fixture
      await page.goto(`${fixture.baseUrl}/simple`);

      // 4. page.evaluate() runs inside real Blink / V8
      const title = await page.evaluate("document.title");
      assert.equal(title, "Simple Fixture");
      const sum = await page.evaluate("1 + 1");
      assert.equal(sum, 2);

      // 5. page.snapshot() returns real Chromium AXTree text
      const snap = await page.snapshot();
      assert.equal(typeof snap, "string");
      assert.match(snap, /Simple Fixture|Simple Benchmark Page|Primary Action/);

      // 6. page.click() triggers real DOM event handler
      await page.click("#btn-primary");
      const clickCount = await page.evaluate(
        "document.getElementById('count').textContent",
      );
      assert.equal(clickCount, "1");

      // 7. page.screenshot() writes a real PNG frame from visual fixture
      await page.goto(`${fixture.baseUrl}/visual`);
      await page.screenshot({ path: shotPath });
      const pngBytes = await fsp.readFile(shotPath);
      assert.ok(pngBytes.length > 100, `Unexpected PNG size: ${pngBytes.length}`);
      assert.deepEqual(
        [...pngBytes.subarray(0, 4)],
        [0x89, 0x50, 0x4e, 0x47],
        "Screenshot output must have valid PNG magic header",
      );

      // 8. task.finish() closes cleanly
      await task.finish({ keep: [] });
    } finally {
      globalThis.console = originalConsole;
      if (sdk && typeof sdk.disposeEgoSdk === "function") {
        await sdk.disposeEgoSdk(globalThis).catch(() => {});
      }
      if (shim) {
        await shim.close().catch(() => {});
      }
      killProcessTree(child);
      await fixture.close().catch(() => {});
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);
