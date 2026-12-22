import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createEgoShim } from "./ego-shim.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_EXE = path.join(REPO_ROOT, "out", "m1_pipe_server.exe");
const SDK_DIST_PATH = path.resolve(
  REPO_ROOT,
  "../ego-lite/package/ego-browser/dist/out/index.js",
);

function makePipeEndpoint() {
  const rand = crypto.randomBytes(4).toString("hex");
  return `\\\\.\\pipe\\my-ego-cpp-${process.pid}-${rand}`;
}

async function startCppM1Server(pipeEndpoint) {
  assert.ok(
    fs.existsSync(SERVER_EXE),
    `Missing compiled C++ server binary at ${SERVER_EXE}. Run scripts/build-cpp-smoke.ps1 first.`,
  );

  const child = spawn(SERVER_EXE, [pipeEndpoint, "--once"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for C++ server ready line. stderr=${stderr}`));
    }, 5000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes(`MY_EGO_M1_LISTENING ${pipeEndpoint}`)) {
        clearTimeout(timer);
        resolve();
      }
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `m1_pipe_server.exe exited before ready (code=${code}, signal=${signal}, stderr=${stderr})`,
        ),
      );
    });
  });

  return {
    child,
    exitPromise,
    getStderr: () => stderr,
  };
}

test("cpp-interop: unmodified ego-browser SDK drives Win32 C++20 Named Pipe server end-to-end", async () => {
  const endpoint = makePipeEndpoint();
  const proc = await startCppM1Server(endpoint);
  const shim = await createEgoShim(endpoint);
  const originalConsole = globalThis.console;

  try {
    globalThis.ego = shim.ego;
    const sdk = await import(pathToFileURL(SDK_DIST_PATH).href);
    sdk.installEgoSdk(globalThis);

    // 1. profiles()
    const profileList = await globalThis.profiles();
    assert.ok(Array.isArray(profileList));
    assert.equal(profileList.length, 2);
    assert.equal(profileList[0].id, "Default");

    // 2. taskSpace("cpp-demo")
    const task = await globalThis.taskSpace("cpp-demo");
    assert.ok(task);
    const pages = await task.pages();
    assert.ok(Array.isArray(pages) && pages.length >= 1);
    const page = pages[0];

    // 3. page.evaluate(...) via C++ Named Pipe CDP channel -> Runtime.evaluate
    const docTitle = await page.evaluate("document.title");
    assert.equal(docTitle, "Example C++ M1 Page");

    const fnEval = await page.evaluate(() => ({ ok: true }));
    assert.deepEqual(fnEval, {
      ok: true,
      host: "my-ego-cpp-m1",
      title: "Example C++ M1 Page",
      url: "https://example.test/",
    });

    // 4. page.snapshot()
    const snap = await page.snapshot();
    assert.equal(typeof snap, "string");
    assert.match(snap, /RootWebArea "Example C\+\+ M1 Page"/);
    assert.match(snap, /Continue/);

    // 5. task.finish({ keep: [] })
    await task.finish({ keep: [] });

    // 6. disposeEgoSdk()
    await sdk.disposeEgoSdk(globalThis);
  } finally {
    globalThis.console = originalConsole;
    await shim.close();
  }

  // C++ server launched with --once should shut down cleanly with exit code 0.
  let exitTimer;
  const exitStatus = await Promise.race([
    proc.exitPromise,
    new Promise((_, reject) => {
      exitTimer = setTimeout(() => {
        proc.child.kill();
        reject(new Error("Timed out waiting for C++ server clean exit"));
      }, 5000);
    }),
  ]).finally(() => {
    clearTimeout(exitTimer);
  });
  assert.equal(exitStatus.code, 0, `stderr=${proc.getStderr()}`);
  assert.equal(exitStatus.signal, null);
});
