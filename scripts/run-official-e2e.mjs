/**
 * Runs ego-lite's official `real-browser-e2e/runner.mjs` against our own
 * self-hosted development build or an extracted portable distribution.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { pathToFileURL } from "node:url";
import { resolveTestChromeExe } from "../runtime/local-paths.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const portable = process.env.MY_EGO_E2E_ROOT;
const distribution = portable ? path.resolve(portable) : REPO_ROOT;
const { launchMyEgo } = await import(pathToFileURL(path.join(distribution, "runtime/launch-my-ego.mjs")));
const CHROME_EXE = portable ? path.join(distribution, "dist/release/chrome.exe")
  : resolveTestChromeExe({ preferRelease: false });
const MY_EGO_CLI = path.join(distribution, portable ? "my-ego.exe" : "out/my-ego.exe");
const OFFICIAL_RUNNER = path.resolve(
  REPO_ROOT,
  "..",
  "ego-lite",
  "package",
  "ego-browser",
  "scripts",
  "run-real-browser-e2e.mjs",
);
// The upstream runner always builds and passes its own absolute --sdk-path.
// Trust just that file for this isolated test session. A portable pass also
// requires the upstream rebuild to match the SDK shipped in the archive.
const runnerSdk = path.resolve(path.dirname(OFFICIAL_RUNNER), "../dist/out/index.js");
const bundledSdk = path.join(distribution, "vendor/ego-browser/dist/out/index.js");
async function sdkDigest(file) {
  return crypto.createHash("sha256").update(await fsp.readFile(file)).digest("hex");
}

function runOfficialRunner(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OFFICIAL_RUNNER], {
      cwd: path.dirname(OFFICIAL_RUNNER),
      env: { ...process.env, ...env },
      stdio: "inherit",
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code: code ?? (signal ? 1 : 0), signal });
    });
  });
}

for (const file of [OFFICIAL_RUNNER, CHROME_EXE, MY_EGO_CLI, ...(portable ? [bundledSdk] : [])]) {
  if (!(await fsp.stat(file)).isFile()) throw new Error("Missing test dependency: " + file);
}
const rand = crypto.randomBytes(6).toString("hex");
const root = await fsp.mkdtemp(
  path.join(os.tmpdir(), "my-ego-official-e2e-"),
);
const userDataDir = path.join(root, "profile");
const stateDir = path.join(root, "state");
process.env.EGO_BROWSER_STATE_DIR = path.join(root, "sdk");
process.env.MY_EGO_SDK_STATE_DIR = process.env.EGO_BROWSER_STATE_DIR;
process.env.MY_EGO_STATE_DIR = stateDir;
process.env.MY_EGO_USER_DATA_DIR = userDataDir;
const browserPipe = `\\\\.\\pipe\\my-ego-official-b-${process.pid}-${rand}`;
const runnerPipe = `\\\\.\\pipe\\my-ego-official-r-${process.pid}-${rand}`;

let session = null;
let exitCode = 1;
try {
  session = await launchMyEgo({
    browserExe: CHROME_EXE,
    sdkPath: runnerSdk,
    userDataDir,
    stateDir,
    browserPipe,
    runnerPipe,
    extraBrowserArgs: [
      "--no-startup-window",
      "--disable-background-networking",
      "--disable-sync",
    ],
  });

  const onlyArg = process.argv.slice(2).join(",").trim();
  const env = {
    EGO_BROWSER_REAL_E2E_CLI: MY_EGO_CLI,
    EGO_BROWSER_REAL_E2E_FORCE: "1",
    MY_EGO_RUNNER_PIPE: runnerPipe,
    MY_EGO_PIPE: browserPipe,
  };
  if (onlyArg) {
    env.EGO_BROWSER_REAL_E2E_ONLY = onlyArg;
  } else if (process.env.EGO_BROWSER_REAL_E2E_ONLY) {
    env.EGO_BROWSER_REAL_E2E_ONLY = process.env.EGO_BROWSER_REAL_E2E_ONLY;
  }

  const res = await runOfficialRunner(env);
  if (portable && res.code === 0) {
    const digest = await sdkDigest(runnerSdk);
    if (digest !== await sdkDigest(bundledSdk)) {
      throw new Error("Upstream E2E rebuilt a different SDK than the portable bundle");
    }
    console.log("Verified portable SDK SHA-256", digest);
  }
  exitCode = res.code;
} finally {
  await session?.close();
  if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) ||
      !path.basename(root).startsWith("my-ego-official-e2e-")) throw new Error("Unexpected test root");
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

process.exit(exitCode);
