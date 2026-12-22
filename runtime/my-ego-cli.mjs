/**
 * Unified commercial-grade CLI entrypoint (`runtime/my-ego-cli.mjs`) for `my-ego`.
 *
 * Subcommands:
 *   my-ego skill                        Print self-describing usage guide
 *   my-ego doctor [--json] [--strict] [--discover-profiles]  Inspect binary, pipes, sandbox consistency, codec markers, Widevine, profile state
 *   my-ego start [options]              Start persistent browser + warm daemon
 *   my-ego stop [options]               Gracefully stop running browser + daemon
 *   my-ego status [--json]              Show daemon & browser status
 *   my-ego onboard [options]            Launch graphical Onboarding UI (or CLI wizard)
 *   my-ego dashboard [options]          Launch Human-AI Control Panel Dashboard UI
 *   my-ego [nodejs] -e "<code>"         Execute automation with on-demand auto-launch
 *   my-ego [nodejs] <script.mjs>        Execute script file with on-demand auto-launch
 */

import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import {
  fetchHostPolicyState,
  openNewUserWindow,
  pauseAllAgents,
  redactSensitiveData,
  resolveHumanToken,
  resumeAllAgents,
  setAutoGuardConfig,
  setDefaultSpacePolicy,
  toggleDefaultSpacePolicy,
} from "./dashboard-ui.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import {
  acquireExclusiveFileLock,
  getDaemonLockPaths,
  hasWindowsLpacRxAcl,
  isPipeReachable,
  isProcessAlive,
  readDaemonState,
  resolveBrowserExe,
  resolveUserDataDir,
} from "./launch-my-ego.mjs";
import { getChromiumPaths, REPO_ROOT } from "./local-paths.mjs";
import { runOnboardingCli } from "./onboard.mjs";
import { discoverBrowserProfiles, IMPORT_META_FILENAME } from "./profile-sync.mjs";
import { DEFAULT_BROWSER_PIPE, encodeFrame, FrameDecoder } from "./protocol.mjs";

const execFileAsync = promisify(execFile);

const LAUNCHER_PATH = path.resolve(import.meta.dirname, "launch-my-ego.mjs");
const RELEASE_DIR = path.join(REPO_ROOT, "dist", "release");
const RELEASE_CHROME_EXE = path.join(RELEASE_DIR, "chrome.exe");

const DEFAULT_RUNNER_PIPE =
  process.platform === "win32"
    ? "\\\\.\\pipe\\my-ego-runner"
    : "/tmp/my-ego-runner.sock";

const DEFAULT_AUTO_LAUNCH_TIMEOUT_MS = 10_000;
const MY_EGO_VERSION = "0.3.0";

export function buildSkillGuide() {
  const platform = process.platform;
  return `[my-ego:skill] my-ego usage guide v${MY_EGO_VERSION} (${platform})

# my-ego

\`my-ego\` is a self-hosted human + AI collaborative Chromium browser with a persistent warm Node runner daemon, native Named Pipe IPC, incremental AX \`snapshotDiff\`, one-shot \`smartSubmit\`, per-TaskSpace \`captureNetwork\`, and live \`guarded\`/\`full\` space policies.

Call \`help()\` or \`help("page.click")\` inside a script to inspect core \`ego-browser\` API signatures.

## CLI Commands

- \`my-ego skill\` — Print this full self-describing guide (ends with \`[my-ego:skill] end of guide\`).
- \`my-ego doctor [--json] [--strict]\` — Check installed browser, pipes, process flags, LPAC permissions, codec markers, and local profile status. These diagnostics cannot prove OS isolation or playback.
- \`my-ego start [--open-onboard] [--open-dashboard]\` — Start the browser and warm runner. New agent windows stay behind other windows on Windows. Use \`--ego-visible-tasks\` for normal presentation or \`--no-startup-window\` to skip the initial human window.
- \`my-ego stop\` — Gracefully close the running browser (\`Browser.close\` with human control-plane auth) and stop the daemon.
- \`my-ego status [--json]\` — Check running daemon PID, pipes, browser version, live host policy state vs saved config state, drift warnings, and active TaskSpaces.
- \`my-ego pause [--reason <text>] [--json]\` — Pause all agents at the native host gate (\`pause_all_v1\`), revoking active agent spaces (old spaces remain revoked even after resume). On older hosts without \`pause_all_v1\`, reports honestly that only legacy revocation + \`defaultPolicy=guarded\` was applied.
- \`my-ego resume [--reason <text>] [--json]\` — Explicitly resume agents at the native host gate. Previously revoked spaces remain revoked and \`defaultPolicy\` is unchanged.
- \`my-ego policy [show | set <full|guarded> | toggle | auto-guard <on|off>] [--json]\` — Inspect live vs saved policy state, update default new-space policy, or toggle native sensitive-domain auto-guard.
- \`my-ego policy isolation ephemeral\` — Require a new temporary profile for each future automation task. Existing tasks stay as they are. Use \`my-ego policy isolation shared --confirm-shared\` to allow shared sign-in state again. Check live and saved values with \`my-ego policy show\`.
- \`my-ego window [url] [--profile <id>] [--json]\` — Open a new visible human browser window on the running instance.
- \`my-ego revoke [<taskSpaceId> | --all] [--reason <text>] [--json]\` — Immediately revoke agent control of one or all TaskSpaces (requires human token).
- \`my-ego onboard\` — Open graphical browser onboarding & Chrome profile sync UI (pass \`--non-interactive --browser chrome\` for CLI mode).
- \`my-ego dashboard [--status | --pause-all | --resume-all | --toggle-default-policy | --set-default-policy <full|guarded> | --open-new-window]\` — Open the live Human-AI TaskSpace Control Panel UI or run headless parity controls.
- \`my-ego [--agent-id <id>] -e "<code>"\` / \`my-ego [--agent-id <id>] <script.mjs>\` — Run an automation script (auto-launches \`my-ego\` in the background in <=10s if not already running). Use distinct \`--agent-id\` (or \`MY_EGO_AGENT_ID\`) values to run multiple agents in parallel with isolated TaskSpace ownership and workers.

## Run Browser Scripts

### PowerShell (Windows)

Windows PowerShell 5.1 strips double quotes from native arguments and has no heredoc. Write a UTF-8 \`.mjs\` file (e.g. \`task.mjs\`) and run:

\`\`\`powershell
my-ego task.mjs
# or evaluate a single-quoted import one-liner:
my-ego -e "await import('file:///C:/Users/<name>/my-ego-tasks/round-01.mjs')"
\`\`\`

### Bash / Zsh / Git Bash

\`\`\`bash
my-ego - <<'EOF'
const task = await taskSpace("inspect-example");
const p1 = task.page("p1");
await p1.goto("https://example.com");
console.log({ taskSpaceId: task.spaceId, title: await p1.title() });
console.log(await p1.snapshot());
await task.finish({ keep: [] });
EOF
\`\`\`

Run only trusted scripts. They execute as your local user in Node.js (ESM). Browser restrictions do not sandbox scripts. A shared profile can reuse your sign-ins. For new tasks with independent storage, first enable temporary isolation in the dashboard.

## Built-in my-ego helpers

### 1. Observe changes with \`pageDelta(page, options)\`

Call \`await pageDelta(p1)\` and print its returned string. The first call gives the full page. Later calls can return \`[unchanged]\`, a change list, or a full snapshot. Read "+" lines as additions. Lines starting with "-" describe removed or replaced content. Only use references from current content with Page actions such as \`p1.click("@7")\`. Get a fresh full view with \`await pageDelta(p1, {reset:true})\` if you lose context. The default is full_page. Plain \`p1.snapshot()\` retains the upstream behavior.

If you know a ticket ID, use \`cliLog(await pageFind(p1, "C3021", {exact:true}))\`. This filters one normal full Page snapshot locally. It returns matching excerpts, including table headers and action refs for that row. Check the group count and any truncation before acting. Use a fresh snapshot when uncertain. For a changes-only follow-up, opt in with \`startDelta:true\` and continue with \`pageDelta(p1,{includeStableLocator:false})\`. This starts a new delta series and skips all unchanged content, including earlier rows outside the excerpt.

For lower-level diagnostics, \`snapshotDiff()\` reports native ref IDs in a separate cache. Use Page refs from \`page.snapshot()\`, \`pageFind\` or \`pageDelta\` for actions. Savings depend on how much changed.

\`\`\`js
const base = await snapshotDiff(p1, { scope: "full_page" }); // full baseline on first call
const same = await snapshotDiff(p1, { scope: "full_page" }); // { unchanged: true, content: "[unchanged]", refs: [], refsOmitted: true }
const changed = await snapshotDiff(p1, { scope: "full_page" }); // compact changedLines + filtered refs, refsFiltered: true
// Opt back into full refs whenever needed:
const withRefs = await snapshotDiff(p1, { scope: "full_page", includeRefs: true });
\`\`\`

### 2. One-Shot Form Submission (\`smartSubmit\`) & Action Receipt (\`getActionReceipt\`)

Choose the exact submit control. Pass a read-only \`verify(page, receipt)\` callback and return true only after checking a specific confirmation. The legacy \`submitted\` flag records a dispatched action. Only \`verified === true\` confirms your check. A timeout or missing confirmation must never trigger an automatic retry. Without a submit selector the helper presses Enter on the last supplied field, which may insert a newline.

\`\`\`js
const result = await smartSubmit(p1, {
  fields: {
    "#title": "Quarterly Report",
    "#category": "engineering",
  },
  submitSelector: "#submit-btn", // optional; falls back to clean Enter on last field
  settleMs: 150,
  verify: async (page) => {
    await page.waitForSelector("#saved-receipt", { state: "visible", timeout: 3000 });
    return true;
  },
});
console.log(result.outcome, result.verified, result.receipt);

// Or inspect action receipt after any interaction:
const receipt = await getActionReceipt(p1);
\`\`\`

### 3. Per-TaskSpace Network Capture (\`captureNetwork\`)

The ring buffer belongs to the current TaskSpace. Treat request and response bodies as sensitive. Leave body collection off unless you need it.

\`\`\`js
await enableNetworkCapture(task, { urlPattern: "/api/", includeBody: false });
// ... trigger fetches or navigations ...
const captures = await getNetworkCaptures(task, { urlPattern: "/api/", clear: false });
await clearNetworkCaptures(task);
\`\`\`

### 4. Space Security Policy (\`setSpacePolicy\`) & Isolation

\`guarded\` mode is a **web prompt-injection & untrusted-content CDP guard** (blocking \`Runtime.evaluate\`, \`Runtime.callFunctionOn\`, \`Runtime.compileScript\`, \`Debugger.*\`, \`Fetch.*\`, \`Storage.*Cookies\`, \`Network.*Cookies\`, \`DOM.setFileInputFiles\`, and \`file:\`/\`chrome://\` navigation with \`EGO_POLICY_BLOCKED\`, and stripping sensitive headers from network captures). It protects browser sessions from untrusted page actions—it is **not** an OS-level boundary against trusted local Node.js code running outside the browser.

\`\`\`js
await setSpacePolicy(task, "guarded");
await setSpacePolicy(task, "full"); // requires human role when human token / lock is active
await setSpacePolicy(task, { policyMode: "guarded", allowRuntimeEvaluate: false, allowChromeSettings: false });
\`\`\`

Create an **ephemeral** (off-the-record / incognito-isolated cookie & storage) or **tabGroup** TaskSpace directly via \`ego.createTaskSpace\`:

\`\`\`js
const space = await ego.createTaskSpace("ephemeral-task", {
  isolation: "ephemeral", // "shared" | "ephemeral"
  windowMode: "window",   // "window" | "tabGroup"
});
\`\`\`

### 5. IME CJK Composition (\`imeType\`)

Dispatch real \`Input.imeSetComposition\` + \`Input.insertText\` events for CJK / rich editors:

\`\`\`js
await p1.focus("#editor");
await imeType(p1, "你好世界");
\`\`\`

## Human / AI TaskSpace Collaboration

- \`const task = await taskSpace("goal-name")\` — Create or resume an agent-owned TaskSpace.
- \`await listTaskSpaces()\` — Inspect active spaces (\`ownership: "agent" | "user" | "agentDelegatedToUser"\`).
- \`await claimTaskSpace(spaceId, "new-name")\` — Request user InfoBar approval to attach to a human-opened browser window.
- \`await task.handOff("Login required")\` — Hand control back to the human user cleanly.
- \`const task = await takeOverTaskSpace(spaceId)\` — Resume control after the human finishes.
- \`await task.finish({ keep: [] })\` — Close the TaskSpace cleanly when done (or \`keep: ["p1"]\` to leave a result tab open for the user).

Do not call \`task.finish()\` if the task stops for human \`handOff()\` or an error.

[my-ego:skill] end of guide
`;
}

function parseSharedFlags(argv) {
  let browserPipe = process.env.MY_EGO_PIPE || DEFAULT_BROWSER_PIPE;
  let runnerPipe = process.env.MY_EGO_RUNNER_PIPE || DEFAULT_RUNNER_PIPE;
  let browserExe = process.env.MY_EGO_BROWSER_EXE || null;
  let browserMode = process.env.MY_EGO_BROWSER_MODE || undefined;
  let userDataDir = process.env.MY_EGO_USER_DATA_DIR || null;
  let sdkPath = process.env.MY_EGO_SDK_PATH || null;
  let stateDir = process.env.MY_EGO_STATE_DIR || undefined;
  let humanToken = process.env.MY_EGO_HUMAN_TOKEN || undefined;
  let agentId = process.env.MY_EGO_AGENT_ID || null;
  let agentLabel = process.env.MY_EGO_AGENT_LABEL || null;
  let maxWorkers = undefined;
  let json = false;
  let noAutoLaunch = false;
  let launchTimeoutMs = DEFAULT_AUTO_LAUNCH_TIMEOUT_MS;
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === "--runner-pipe" || arg === "-r" || arg === "--pipe" || arg === "-p") && i + 1 < argv.length) {
      runnerPipe = argv[++i];
    } else if (arg.startsWith("--pipe=")) {
      runnerPipe = arg.slice("--pipe=".length);
    } else if (arg.startsWith("--runner-pipe=")) {
      runnerPipe = arg.slice("--runner-pipe=".length);
    } else if ((arg === "--browser-pipe" || arg === "-b") && i + 1 < argv.length) {
      browserPipe = argv[++i];
    } else if (arg.startsWith("--browser-pipe=")) {
      browserPipe = arg.slice("--browser-pipe=".length);
    } else if (arg === "--browser-exe" && i + 1 < argv.length) {
      browserExe = argv[++i];
    } else if (arg === "--browser-mode" && i + 1 < argv.length) {
      browserMode = argv[++i];
    } else if (arg === "--user-data-dir" && i + 1 < argv.length) {
      userDataDir = argv[++i];
    } else if ((arg === "--sdk" || arg === "--sdk-path" || arg === "-s") && i + 1 < argv.length) {
      sdkPath = argv[++i];
    } else if (arg.startsWith("--sdk=")) {
      sdkPath = arg.slice("--sdk=".length);
    } else if (arg.startsWith("--sdk-path=")) {
      sdkPath = arg.slice("--sdk-path=".length);
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      stateDir = argv[++i];
    } else if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length);
    } else if (arg === "--human-token" && i + 1 < argv.length) {
      humanToken = argv[++i];
    } else if (arg.startsWith("--human-token=")) {
      humanToken = arg.slice("--human-token=".length);
    } else if (arg === "--agent-id" && i + 1 < argv.length) {
      agentId = argv[++i];
    } else if (arg.startsWith("--agent-id=")) {
      agentId = arg.slice("--agent-id=".length);
    } else if (arg === "--agent-label" && i + 1 < argv.length) {
      agentLabel = argv[++i];
    } else if (arg.startsWith("--agent-label=")) {
      agentLabel = arg.slice("--agent-label=".length);
    } else if (arg === "--max-workers" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed > 0) {
        maxWorkers = parsed;
      }
    } else if ((arg === "-e" || arg === "--eval") && i + 1 < argv.length) {
      rest.push(arg, argv[++i]);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-auto-launch") {
      noAutoLaunch = true;
    } else if (arg === "--launch-timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) {
        launchTimeoutMs = parsed;
      }
    } else {
      rest.push(arg);
    }
  }

  return {
    browserPipe,
    runnerPipe,
    browserExe,
    browserMode,
    userDataDir,
    sdkPath,
    stateDir,
    humanToken,
    agentId,
    agentLabel,
    maxWorkers,
    json,
    noAutoLaunch,
    launchTimeoutMs,
    rest,
  };
}

function sendRunnerRequest(runnerPipe, req) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(runnerPipe);
    const decoder = new FrameDecoder();
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.once("error", finishError);
    socket.once("connect", () => {
      try {
        socket.write(encodeFrame(req));
      } catch (err) {
        finishError(err);
      }
    });
    socket.on("data", (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        finishError(err);
        return;
      }
      if (frames.length > 0) {
        settled = true;
        const reply = frames[0];
        socket.end();
        resolve(reply);
      }
    });
    socket.once("close", () => {
      if (!settled) {
        finishError(new Error("Runner pipe closed before sending a response"));
      }
    });
  });
}

async function readTailIfExists(filePath, maxBytes = 4096) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return raw.length > maxBytes ? raw.slice(-maxBytes).trim() : raw.trim();
  } catch {
    return "";
  }
}

export async function ensureDaemonRunning({
  browserPipe = DEFAULT_BROWSER_PIPE,
  runnerPipe = DEFAULT_RUNNER_PIPE,
  browserExe = null,
  browserMode = undefined,
  userDataDir = null,
  sdkPath = null,
  stateDir = undefined,
  maxWorkers = undefined,
  openOnboard = false,
  openDashboard = false,
  launchTimeoutMs = DEFAULT_AUTO_LAUNCH_TIMEOUT_MS,
  extraBrowserArgs = [],
} = {}) {
  if (await isPipeReachable(runnerPipe, 250)) {
    const state = await readDaemonState(runnerPipe, stateDir);
    return {
      ok: true,
      alreadyRunning: true,
      autoLaunched: false,
      runnerPipe,
      browserPipe: state?.browserPipe || browserPipe,
      state,
    };
  }

  const lockPaths = getDaemonLockPaths(runnerPipe, stateDir);
  const startupLock = await acquireExclusiveFileLock(lockPaths.startupLockPath, {
    timeoutMs: launchTimeoutMs,
    metadata: { purpose: "auto-launch", runnerPipe, browserPipe },
  });

  try {
    // Re-check inside lock in case a concurrent invocation just finished launching.
    if (await isPipeReachable(runnerPipe, 250)) {
      const state = await readDaemonState(runnerPipe, stateDir);
      return {
        ok: true,
        alreadyRunning: true,
        autoLaunched: false,
        runnerPipe,
        browserPipe: state?.browserPipe || browserPipe,
        state,
      };
    }

    await fsp.mkdir(lockPaths.stateDir, { recursive: true });
    const logPath = path.join(
      lockPaths.stateDir,
      `launch-${process.pid}-${Date.now()}.log`,
    );
    const outFd = fs.openSync(logPath, "w");

    const launchArgs = [
      LAUNCHER_PATH,
      "--browser-pipe",
      browserPipe,
      "--runner-pipe",
      runnerPipe,
    ];
    if (browserExe) {
      launchArgs.push("--browser-exe", browserExe);
    }
    if (browserMode) {
      launchArgs.push("--browser-mode", browserMode);
    }
    if (userDataDir) {
      launchArgs.push("--user-data-dir", userDataDir);
    }
    if (sdkPath) {
      launchArgs.push("--sdk", sdkPath);
    }
    if (maxWorkers) {
      launchArgs.push("--max-workers", String(maxWorkers));
    }
    if (openOnboard) {
      launchArgs.push("--open-onboard");
    }
    if (openDashboard) {
      launchArgs.push("--open-dashboard");
    }
    if (extraBrowserArgs.length > 0) {
      launchArgs.push(...extraBrowserArgs);
    }

    const childEnv = { ...process.env };
    if (stateDir) {
      childEnv.MY_EGO_STATE_DIR = path.resolve(stateDir);
    }

    let child;
    let exitedEarly = false;
    let earlyExitCode = null;
    try {
      child = spawn(process.execPath, launchArgs, {
        detached: true,
        stdio: ["ignore", outFd, outFd],
        windowsHide: true,
        env: childEnv,
      });
      child.once("exit", (code) => {
        exitedEarly = true;
        earlyExitCode = code;
      });
      child.unref();
    } finally {
      try {
        fs.closeSync(outFd);
      } catch {
        // Ignore close error.
      }
    }

    const deadline = Date.now() + launchTimeoutMs;
    while (Date.now() < deadline) {
      if (await isPipeReachable(runnerPipe, 200)) {
        const state = await readDaemonState(runnerPipe, stateDir);
        await fsp.rm(logPath, { force: true }).catch(() => {});
        return {
          ok: true,
          alreadyRunning: false,
          autoLaunched: true,
          pid: child.pid ?? null,
          runnerPipe,
          browserPipe: state?.browserPipe || browserPipe,
          state,
        };
      }
      if (exitedEarly) {
        const logTail = await readTailIfExists(logPath);
        await fsp.rm(logPath, { force: true }).catch(() => {});
        // If another instance won the race right as this exited, re-probe pipe once.
        if (await isPipeReachable(runnerPipe, 250)) {
          const state = await readDaemonState(runnerPipe, stateDir);
          return {
            ok: true,
            alreadyRunning: true,
            autoLaunched: false,
            runnerPipe,
            browserPipe: state?.browserPipe || browserPipe,
            state,
          };
        }
        throw new Error(
          `my-ego background launcher exited prematurely (code=${earlyExitCode})${logTail ? `\n${logTail}` : ""}`,
        );
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    const logTail = await readTailIfExists(logPath);
    throw new Error(
      `Timed out after ${launchTimeoutMs}ms waiting for my-ego runner pipe ${runnerPipe}${logTail ? `\n${logTail}` : ""}`,
    );
  } finally {
    await startupLock.release().catch(() => {});
  }
}

async function queryWindowsSandboxProcesses(browserPipe, expectedRootPid = null) {
  if (process.platform !== "win32") {
    return { supported: false, rootPids: [], processes: [] };
  }
  const psScript = `
    $procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='content_shell.exe'" -ErrorAction SilentlyContinue |
      Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine
    @($procs) | ConvertTo-Json -Compress
  `;
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { timeout: 5000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === "null") {
      return { supported: true, rootPids: [], processes: [] };
    }
    const parsed = JSON.parse(trimmed);
    const allProcs = Array.isArray(parsed) ? parsed : [parsed];
    const pipeFlag = browserPipe ? `--ego-pipe=${browserPipe}` : "";
    const hasExactPipe = (cmd) => {
      if (!pipeFlag) return String(cmd || "").includes("--ego-pipe=");
      return (
        String(cmd || "").includes(`${pipeFlag} `) ||
        String(cmd || "").includes(`${pipeFlag}"`) ||
        String(cmd || "").endsWith(pipeFlag)
      );
    };

    const byParent = new Map();
    for (const p of allProcs) {
      const ppid = Number(p.ParentProcessId);
      if (!byParent.has(ppid)) byParent.set(ppid, []);
      byParent.get(ppid).push(p);
    }

    const roots = allProcs.filter((p) => {
      const cmd = String(p.CommandLine || "");
      if (cmd.includes("--type=")) return false;
      if (expectedRootPid && Number(p.ProcessId) === Number(expectedRootPid)) {
        return !browserPipe || hasExactPipe(cmd);
      }
      return hasExactPipe(cmd);
    });

    const seenPids = new Set();
    const tree = [];
    const queue = [...roots];
    while (queue.length > 0) {
      const cur = queue.shift();
      const pid = Number(cur.ProcessId);
      if (!Number.isInteger(pid) || seenPids.has(pid)) continue;
      seenPids.add(pid);
      tree.push(cur);
      const children = byParent.get(pid) || [];
      for (const ch of children) {
        if (!seenPids.has(Number(ch.ProcessId))) {
          queue.push(ch);
        }
      }
    }

    return {
      supported: true,
      rootPids: roots.map((r) => r.ProcessId),
      processes: tree,
    };
  } catch {
    return {
      supported: true,
      rootPids: [],
      processes: [],
      error: "Failed to query Windows sandbox processes",
    };
  }
}

function summarizeSandboxProcesses(procs) {
  const details = procs.map((p) => {
    const cmd = String(p.CommandLine || "");
    const typeMatch = cmd.match(/--type=([^\s"]+)/);
    const subMatch = cmd.match(/--service-sandbox-type=([^\s"]+)/);
    const utilSubMatch = cmd.match(/--utility-sub-type=([^\s"]+)/);
    return {
      pid: p.ProcessId,
      ppid: p.ParentProcessId,
      type: typeMatch ? typeMatch[1] : "browser",
      sandboxType: subMatch ? subMatch[1] : null,
      utilitySubType: utilSubMatch ? utilSubMatch[1] : null,
      hasNoSandbox: cmd.includes("--no-sandbox"),
      hasDisableGpuSandbox: cmd.includes("--disable-gpu-sandbox"),
    };
  });

  const noSandboxCount = details.filter((d) => d.hasNoSandbox).length;
  const disableGpuSandboxCount = details.filter((d) => d.hasDisableGpuSandbox).length;
  const renderer = details.some((d) => d.type === "renderer" && !d.hasNoSandbox);
  const gpu = details.some((d) => d.type === "gpu-process" && !d.hasDisableGpuSandbox);
  // A generic service process (e.g. Unzipper) is not evidence for storage.
  // Do not let a healthy process hide another instance in fallback mode.
  const utilities = type => details.filter(d => d.type === "utility" &&
    d.utilitySubType?.split(".").at(-1) === type);
  const storageServices = utilities("StorageService");
  const storage = storageServices.length > 0 &&
    storageServices.every(d => d.sandboxType === "service");
  const audioProc = details.find(
    (d) =>
      d.type === "utility" &&
      (d.utilitySubType?.includes("AudioService") || d.sandboxType === "audio"),
  );
  const audioSandboxType = audioProc ? audioProc.sandboxType : null;
  const audio = Boolean(audioProc && audioSandboxType === "audio");
  const networkServices = utilities("NetworkService");
  const network = networkServices.length > 0 &&
    networkServices.every(d => d.sandboxType === "network");
  const networkSandboxType = network ? "network" :
    networkServices.find(d => d.sandboxType !== "network")?.sandboxType ?? null;

  const activeFlags = [
    renderer ? "renderer" : null,
    gpu ? "gpu" : null,
    storage ? "storage" : null,
    network ? "network" : null,
  ].filter(Boolean);

  return {
    liveProcessCount: details.length,
    noSandboxCount,
    disableGpuSandboxCount,
    sandboxes: {
      renderer,
      gpu,
      storage,
      network,
      networkSandboxType,
      networkServiceCount: networkServices.length,
      networkFallbackCount: networkServices.filter(d => d.sandboxType === "none").length,
      audio,
      audioSandboxType,
    },
    score: `${activeFlags.length}/4`,
    passed4of4:
      details.length > 0 &&
      noSandboxCount === 0 &&
      disableGpuSandboxCount === 0 &&
      renderer &&
      gpu &&
      storage &&
      network,
    processes: details,
  };
}

async function readTextIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

function scanBinaryForMarkers(filePath, markers) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { found: Object.fromEntries(markers.map((m) => [m, false])), scanned: false };
  }
  const found = Object.fromEntries(markers.map((m) => [m, false]));
  const chunkBytes = 4 * 1024 * 1024;
  const overlap = 64;
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const buf = Buffer.allocUnsafe(chunkBytes + overlap);
    let pos = 0;
    let carry = 0;
    while (pos < stat.size) {
      const readLen = fs.readSync(fd, buf, carry, chunkBytes, pos);
      if (readLen <= 0) break;
      const view = buf.subarray(0, carry + readLen);
      let allFound = true;
      for (const marker of markers) {
        if (!found[marker]) {
          if (view.includes(marker)) {
            found[marker] = true;
          } else {
            allFound = false;
          }
        }
      }
      if (allFound) break;
      pos += readLen;
      if (carry + readLen >= overlap) {
        view.copy(buf, 0, view.length - overlap, view.length);
        carry = overlap;
      } else {
        carry = 0;
      }
    }
    return { found, scanned: true, sizeBytes: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

const DOCTOR_CMDLINE_KEYS = new Set([
  "commandline",
  "cmdline",
  "rawcommandline",
  "argv",
  "args",
  "launchargs",
  "url",
  "baseurl",
  "uiurl",
]);

function sanitizeDoctorString(raw, secretValues = []) {
  let out = String(raw);
  for (const secret of secretValues) {
    if (secret && typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  out = out.replace(
    /(--(?:ego-)?(?:human-token|auth-token|token|secret|password)[=\s]+)("[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /\b(?:https?|wss?|file):\/\/[^\s"'<>)}\]]+/gi,
    "[URL_REDACTED]",
  );
  out = out.replace(/(Command failed:\s*).*/gi, "$1[CMDLINE_REDACTED]");
  return out;
}

function sanitizeDoctorOutput(input, secretValues = [], seen = new WeakSet()) {
  if (typeof input === "string") {
    return sanitizeDoctorString(input, secretValues);
  }
  if (input === null || typeof input !== "object") {
    return input;
  }
  if (seen.has(input)) {
    return null;
  }
  seen.add(input);
  if (Array.isArray(input)) {
    return input.map((item) => sanitizeDoctorOutput(item, secretValues, seen));
  }
  const out = {};
  for (const [key, val] of Object.entries(input)) {
    if (DOCTOR_CMDLINE_KEYS.has(key.toLowerCase())) {
      continue;
    }
    out[key] = sanitizeDoctorOutput(val, secretValues, seen);
  }
  return out;
}

function inspectMigrationMetaObject(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return { valid: false, status: "invalid" };
  }
  if (meta.ok === false || meta.error) {
    return { valid: false, status: "incomplete_or_failed" };
  }
  if (
    typeof meta.status === "string" &&
    /^(?:failed|error|partial|incomplete|pending|skipped)$/i.test(meta.status)
  ) {
    return { valid: false, status: "incomplete_or_failed" };
  }
  const browser =
    typeof meta.browser === "string" ? meta.browser.trim() : "";
  const sourceProfileDir =
    typeof meta.sourceProfileDir === "string" ? meta.sourceProfileDir.trim() : "";
  const strategy =
    typeof meta.strategy === "string" ? meta.strategy.trim() : "";
  const importedAt =
    typeof meta.importedAt === "string" ? meta.importedAt.trim() : "";
  const importedMs = importedAt ? Date.parse(importedAt) : Number.NaN;
  if (
    !browser ||
    !sourceProfileDir ||
    !strategy ||
    /^(?:failed|skip|skipped)$/i.test(strategy) ||
    !Number.isFinite(importedMs)
  ) {
    return { valid: false, status: "invalid" };
  }
  return {
    valid: true,
    status: "verified",
    browser,
    importedAt,
    importedMs,
  };
}

function inspectOwnProfileMigration(resolvedUserDataDir) {
  const defaultProfileDir = path.join(resolvedUserDataDir, "Default");
  const userDataExists = fs.existsSync(resolvedUserDataDir);
  const defaultProfileExists = userDataExists && fs.existsSync(defaultProfileDir);
  const hasBookmarks =
    defaultProfileExists && fs.existsSync(path.join(defaultProfileDir, "Bookmarks"));
  const hasPreferences =
    defaultProfileExists && fs.existsSync(path.join(defaultProfileDir, "Preferences"));
  const defaultMetaPath = path.join(defaultProfileDir, IMPORT_META_FILENAME);
  const hasImportMeta = defaultProfileExists && fs.existsSync(defaultMetaPath);

  const candidateMetaPaths = [];
  if (userDataExists) {
    try {
      const entries = fs.readdirSync(resolvedUserDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const metaPath = path.join(
          resolvedUserDataDir,
          entry.name,
          IMPORT_META_FILENAME,
        );
        if (fs.existsSync(metaPath)) {
          candidateMetaPaths.push(metaPath);
        }
      }
    } catch {
      // Ignore unreadable userDataDir.
    }
  }

  let verifiedProfileCount = 0;
  let invalidMetaCount = 0;
  let incompleteMetaCount = 0;
  let latestImportedAt = null;
  let latestImportedMs = -Infinity;
  const verifiedBrowsers = new Set();

  for (const metaPath of candidateMetaPaths) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const check = inspectMigrationMetaObject(parsed);
      if (check.valid) {
        verifiedProfileCount += 1;
        verifiedBrowsers.add(check.browser);
        if (check.importedMs > latestImportedMs) {
          latestImportedMs = check.importedMs;
          latestImportedAt = check.importedAt;
        }
      } else if (check.status === "incomplete_or_failed") {
        incompleteMetaCount += 1;
      } else {
        invalidMetaCount += 1;
      }
    } catch {
      invalidMetaCount += 1;
    }
  }

  const verified = verifiedProfileCount > 0;
  const status = verified
    ? "verified"
    : incompleteMetaCount > 0
      ? "incomplete_or_failed"
      : invalidMetaCount > 0
        ? "invalid"
        : "missing";

  return {
    ownFiles: {
      userDataExists,
      defaultProfileExists,
      hasBookmarks,
      hasPreferences,
      hasImportMeta,
    },
    migrationMeta: {
      status,
      verified,
      verifiedProfileCount,
      invalidMetaCount,
      incompleteMetaCount,
      importedAt: latestImportedAt,
      browsers: [...verifiedBrowsers],
    },
  };
}

export async function runDoctor({
  browserPipe = DEFAULT_BROWSER_PIPE,
  runnerPipe = DEFAULT_RUNNER_PIPE,
  browserExe = null,
  userDataDir = null,
  stateDir = undefined,
  humanToken = undefined,
  discoverProfiles = false,
  discoverProfilesFn = discoverBrowserProfiles,
  queryProcessesFn = queryWindowsSandboxProcesses,
  checkLpacAclFn = hasWindowsLpacRxAcl,
  createShimFn = createEgoShim,
} = {}) {
  const {
    chromePerfExe: perfChromeExe,
    perfArgsGn,
    sandboxFeaturesCc,
  } = getChromiumPaths();

  // 1. Pipe connectivity & daemon state (read first so selected exe/profile reflect live daemon)
  const [runnerReachable, directBrowserReachable, daemonState] = await Promise.all([
    isPipeReachable(runnerPipe, 300),
    isPipeReachable(browserPipe, 300),
    readDaemonState(runnerPipe, stateDir),
  ]);
  const secretValues = [humanToken, daemonState?.humanToken].filter(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
  const selectedProfileSource = userDataDir
    ? "cli_flag_or_env"
    : daemonState?.userDataDir
      ? "running_daemon"
      : "default";
  const resolvedUserDataDir = resolveUserDataDir(
    userDataDir || daemonState?.userDataDir || null,
  );

  // 2. Release binary & selected executable check
  const releaseExists = fs.existsSync(RELEASE_CHROME_EXE);
  const perfExists = fs.existsSync(perfChromeExe);
  const releaseStat = releaseExists ? fs.statSync(RELEASE_CHROME_EXE) : null;
  const releaseDllExists = fs.existsSync(path.join(RELEASE_DIR, "chrome.dll"));
  const icudtlExists = fs.existsSync(path.join(RELEASE_DIR, "icudtl.dat"));
  let resolvedDefault = null;
  try {
    resolvedDefault = resolveBrowserExe();
  } catch {
    resolvedDefault = null;
  }
  const activeExe = daemonState?.browserExe || browserExe || resolvedDefault;
  const activeExeExists = Boolean(activeExe && fs.existsSync(activeExe));
  const selectedExeSource = daemonState?.browserExe
    ? "running_daemon"
    : browserExe
      ? "cli_flag_or_env"
      : resolvedDefault
        ? "default_resolved"
        : "none";
  const releaseBinary = {
    ok: releaseExists && releaseDllExists && icudtlExists,
    releaseExe: RELEASE_CHROME_EXE,
    releaseExists,
    releaseSizeBytes: releaseStat ? releaseStat.size : 0,
    releaseDllExists,
    icudtlExists,
    perfExe: perfChromeExe,
    perfExists,
    resolvedDefault,
    selectedExe: activeExe || null,
    selectedExeExists: activeExeExists,
    selectedExeSource,
  };

  const activeBrowserPipe = daemonState?.browserPipe || browserPipe;
  const browserReachable =
    directBrowserReachable ||
    (activeBrowserPipe !== browserPipe &&
      (await isPipeReachable(activeBrowserPipe, 300)));
  let browserVersion = null;
  let taskSpaceCount = null;
  if (browserReachable) {
    let shim = null;
    try {
      shim = await createShimFn(activeBrowserPipe);
      browserVersion = await shim.ego.getBrowserVersion();
      const spaces = await shim.ego.listTaskSpaces();
      taskSpaceCount = Array.isArray(spaces?.taskSpaces)
        ? spaces.taskSpaces.length
        : 0;
    } catch {
      // Ignore transient RPC errors.
    } finally {
      await shim?.close().catch(() => {});
    }
  }
  const pipeConnectivity = {
    ok: runnerReachable && browserReachable,
    runnerPipe,
    runnerReachable,
    browserPipe: activeBrowserPipe,
    browserReachable,
    daemonPid: daemonState?.pid ?? null,
    daemonAlive: daemonState?.pid ? isProcessAlive(daemonState.pid) : false,
    browserPid: daemonState?.browserPid ?? null,
    browserVersion,
    taskSpaceCount,
  };

  // 3. Sandbox switch/ACL consistency audit (heuristic, NOT cryptographic or OS boundary proof)
  const featuresText = await readTextIfExists(sandboxFeaturesCc);
  const networkSandboxEnabledInSource =
    featuresText.includes("kNetworkServiceSandbox") &&
    featuresText.includes("FEATURE_ENABLED_BY_DEFAULT");
  const activeDir = activeExe ? path.dirname(activeExe) : RELEASE_DIR;
  const activeIsComponentBuild = activeExe
    ? fs.existsSync(path.join(activeDir, "base.dll"))
    : false;
  const releaseLpacAclOk =
    process.platform === "win32" && releaseExists
      ? checkLpacAclFn(RELEASE_DIR)
      : process.platform !== "win32";
  const activeLpacAclOk =
    process.platform !== "win32"
      ? true
      : activeIsComponentBuild
        ? true
        : activeExe && fs.existsSync(activeDir)
          ? checkLpacAclFn(activeDir)
          : releaseLpacAclOk;
  const activeLpacAclStatus =
    process.platform !== "win32"
      ? "non_windows"
      : activeIsComponentBuild
        ? "skipped_component_build"
        : activeLpacAclOk
          ? "present"
          : "missing";
  const lpacAclOk = releaseExists
    ? releaseLpacAclOk && activeLpacAclOk
    : activeLpacAclOk;
  const lpacAclLabel =
    activeIsComponentBuild && (!releaseExists || releaseLpacAclOk)
      ? "COMPONENT_BUILD_SKIPPED"
      : lpacAclOk
        ? "PRESENT"
        : "MISSING";

  const liveProcInfo = await queryProcessesFn(
    activeBrowserPipe,
    daemonState?.browserPid ?? null,
  );
  const liveSummary = summarizeSandboxProcesses(liveProcInfo.processes || []);
  const sandboxReady =
    liveSummary.liveProcessCount > 0 &&
    liveSummary.passed4of4 &&
    (process.platform !== "win32" || activeIsComponentBuild || lpacAclOk);
  const sandboxStatus =
    liveSummary.liveProcessCount === 0
      ? "offline_unverified"
      : sandboxReady
        ? "switches_consistent"
        : "inconsistent";
  const sandboxInterpretation =
    liveSummary.liveProcessCount === 0
      ? "Offline: no live browser processes inspected; static ACL check only (NOT runtime sandbox verification)."
      : sandboxReady
        ? `${liveSummary.score} process-type switches and ACL checks are consistent (heuristic only; NOT cryptographic proof or guaranteed OS boundary).`
        : liveSummary.passed4of4 && !lpacAclOk
          ? `${liveSummary.score} process-type switches appear consistent, but *S-1-15-2-2 LPAC ACL check failed (NOT a guaranteed OS boundary).`
          : `Live sandbox switch/ACL consistency check is partial or failed (${liveSummary.score}; noSandbox=${liveSummary.noSandboxCount}, disableGpuSandbox=${liveSummary.disableGpuSandboxCount}).`;
  const sandbox = {
    ok: sandboxReady,
    sandboxReady,
    status: sandboxStatus,
    mode: liveSummary.liveProcessCount > 0 ? "live" : "offline",
    checkLevel: "switch_and_acl_consistency",
    proofStrength: "heuristic_not_cryptographic_proof",
    osBoundaryVerified: false,
    flagsOnlyWarning:
      "Missing --no-sandbox or --disable-gpu-sandbox flags alone do NOT prove an active OS sandbox boundary.",
    interpretation: sandboxInterpretation,
    lpacAclOk,
    releaseLpacAclOk,
    activeLpacAclStatus,
    lpacAclDir: activeDir,
    activeIsComponentBuild,
    networkSandboxEnabledInSource,
    rootPids: liveProcInfo.rootPids || [],
    ...(liveProcInfo.error ? { queryError: liveProcInfo.error } : {}),
    ...liveSummary,
  };

  // 4. H.264 / AAC codec binary string marker scan (NOT playback proof)
  const perfArgsText = await readTextIfExists(perfArgsGn);
  const perfProprietaryCodecs =
    /proprietary_codecs\s*=\s*true/.test(perfArgsText) &&
    /ffmpeg_branding\s*=\s*"Chrome"/.test(perfArgsText);
  let codecTargetBin = null;
  if (activeExe && fs.existsSync(activeDir)) {
    const ffmpegDll = path.join(activeDir, "ffmpeg.dll");
    const chromeDll = path.join(activeDir, "chrome.dll");
    if (activeIsComponentBuild && fs.existsSync(ffmpegDll)) {
      codecTargetBin = ffmpegDll;
    } else if (fs.existsSync(chromeDll)) {
      codecTargetBin = chromeDll;
    }
  } else if (releaseDllExists) {
    codecTargetBin = path.join(RELEASE_DIR, "chrome.dll");
  }
  const codecScan = codecTargetBin
    ? scanBinaryForMarkers(codecTargetBin, [
        "H.264 / AVC",
        "AAC (Advanced Audio Coding)",
      ])
    : { found: { "H.264 / AVC": false, "AAC (Advanced Audio Coding)": false }, scanned: false };
  const h264Supported = Boolean(codecScan.found["H.264 / AVC"]);
  const aacSupported = Boolean(codecScan.found["AAC (Advanced Audio Coding)"]);
  const codecsOk = codecScan.scanned && h264Supported && aacSupported;
  const codecsStatus = codecsOk
    ? "markers_found_unverified_playback"
    : codecScan.scanned
      ? "markers_missing"
      : "not_inspected";
  const codecs = {
    ok: codecsOk,
    status: codecsStatus,
    markersFound: codecsOk,
    playbackVerified: false,
    checkLevel: "binary_string_marker_scan",
    h264Supported,
    aacSupported,
    h264AacLikelyCapable: codecsOk,
    inspectedBinary: codecTargetBin,
    releaseStaticChromeBuild: releaseExists && releaseDllExists,
    perfArgsProprietaryCodecs: perfProprietaryCodecs,
    note: codecsOk
      ? `Found H.264 + AAC string markers in ${path.basename(codecTargetBin)}; binary marker presence is NOT playback proof.`
      : codecTargetBin
        ? `H.264/AAC string markers missing in ${path.basename(codecTargetBin)} (binary scan only; playback not tested).`
        : "No chrome.dll or ffmpeg.dll found to scan for codec markers (playback not tested).",
  };

  // 5. Widevine CDM status (do not scan external browser installs unless --discover-profiles is set)
  let widevine;
  try {
    const { checkWidevineStatus } = await import("./onboard-ui.mjs");
    const rawWidevine = await checkWidevineStatus({
      releaseDir: RELEASE_DIR,
      userDataDir: resolvedUserDataDir,
      ...(discoverProfiles ? {} : { searchRoots: [] }),
    });
    const hasSources =
      discoverProfiles &&
      Array.isArray(rawWidevine.sources) &&
      rawWidevine.sources.length > 0;
    widevine = {
      ok: Boolean(rawWidevine.installedInMyEgo || hasSources),
      ready: Boolean(rawWidevine.installedInMyEgo),
      externalDiscoveryEnabled: Boolean(discoverProfiles),
      ...rawWidevine,
    };
  } catch (err) {
    widevine = {
      ok: false,
      ready: false,
      installedInMyEgo: false,
      externalDiscoveryEnabled: Boolean(discoverProfiles),
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 6. Own profile & migration metadata status (NO external discovery unless --discover-profiles)
  const discoveredProfiles = discoverProfiles
    ? await discoverProfilesFn().catch(() => [])
    : null;
  const { ownFiles, migrationMeta } = inspectOwnProfileMigration(resolvedUserDataDir);
  const syncVerified = migrationMeta.verified;
  const syncStatus = syncVerified ? "verified" : "unknown";
  const discoveryNote = discoverProfiles
    ? "External browser profile discovery explicitly enabled (--discover-profiles)."
    : "External browser profile discovery skipped by default. Pass --discover-profiles to opt in.";
  const profileSync = {
    ok: syncVerified,
    syncStatus,
    syncVerified,
    userDataDir: resolvedUserDataDir,
    userDataExists: ownFiles.userDataExists,
    profileSource: selectedProfileSource,
    ownFiles,
    migrationMeta,
    // Compatibility keys: never claim synced based solely on local Preferences/Bookmarks presence.
    hasSyncedBookmarks: Boolean(syncVerified && ownFiles.hasBookmarks),
    hasSyncedPreferences: Boolean(syncVerified && ownFiles.hasPreferences),
    discoveryEnabled: Boolean(discoverProfiles),
    discoveryNote,
    discoveredSourceProfilesCount: Array.isArray(discoveredProfiles)
      ? discoveredProfiles.length
      : null,
    discoveredBrowsers: Array.isArray(discoveredProfiles)
      ? [...new Set(discoveredProfiles.map((p) => p.browser))]
      : [],
    note: syncVerified
      ? `Verified migration metadata found for ${migrationMeta.verifiedProfileCount} profile(s).`
      : "Sync status is unknown: no valid migration metadata found. Presence of local Preferences/Bookmarks files alone does NOT prove migration or sync succeeded.",
  };

  // 7. Live host vs saved policy state (redacted, never leaks tokens)
  const policyState = await fetchHostPolicyState({
    createShimFn: () => createShimFn(activeBrowserPipe),
    humanToken,
    browserPipe: activeBrowserPipe,
    runnerPipe,
    stateDir,
    targetUserDataDir: resolvedUserDataDir,
  }).catch((err) => ({
    ok: false,
    connected: false,
    connectionError: err instanceof Error ? err.message : String(err),
    live: { connected: false },
    saved: { configStatus: "unknown" },
    drift: { any: false },
    driftWarnings: [],
    recoveryHints: [],
  }));

  const checks = {
    releaseBinary,
    pipeConnectivity,
    sandbox,
    codecs,
    widevine,
    profileSync,
    policyState,
  };
  const recoveryHints = [];
  if (sandbox.sandboxes.networkFallbackCount) {
    recoveryHints.push(
      "NetworkService reports --service-sandbox-type=none. Avoid sensitive browsing. Check Windows LocalApplicationData and installation permissions, then test the static release in a new my-ego profile. Chromium may remember a failed launch for this version. Keep the original profile intact.",
    );
  }
  if (!pipeConnectivity.ok) {
    recoveryHints.push(
      "Offline check completed. Run `my-ego start` to launch the browser and daemon, then re-run `my-ego doctor --strict` for live checks.",
    );
  }
  if (!releaseBinary.ok && !activeExeExists) {
    recoveryHints.push(
      "Release chrome.exe is missing. Pass --browser-exe or install/unpack the full release package.",
    );
  }
  if (!discoverProfiles) {
    recoveryHints.push(
      "External browser discovery is disabled by default; pass `--discover-profiles` only if you want doctor to scan other browsers' profiles.",
    );
  }
  if (Array.isArray(policyState?.recoveryHints)) {
    for (const h of policyState.recoveryHints) {
      if (h && !recoveryHints.includes(h)) recoveryHints.push(h);
    }
  }
  const liveConnectivity = pipeConnectivity.ok;
  const binaryReady = releaseBinary.ok || activeExeExists;
  const ok = binaryReady && codecs.ok && sandboxReady && liveConnectivity;
  const policySummary = policyState?.connected
    ? policyState.live?.nativePauseSupported
      ? `LIVE (paused=${Boolean(policyState.live.paused)}, default=${policyState.live.defaultPolicy || "?"}) / SAVED (paused=${Boolean(policyState.saved?.paused)}, default=${policyState.saved?.defaultPolicy || "?"})`
      : `LIVE_LEGACY (no pause_all_v1, default=${policyState.live?.defaultPolicy || "?"}) / SAVED (default=${policyState.saved?.defaultPolicy || "?"})`
    : `OFFLINE / SAVED (config=${policyState?.saved?.configStatus || "unknown"}, paused=${Boolean(policyState?.saved?.paused)}, default=${policyState?.saved?.defaultPolicy || "?"})`;

  const localFilesPresent = [
    ownFiles.hasPreferences ? "Preferences" : null,
    ownFiles.hasBookmarks ? "Bookmarks" : null,
    ownFiles.hasImportMeta ? IMPORT_META_FILENAME : null,
  ].filter(Boolean);
  const discoverySummarySuffix = discoverProfiles
    ? `${profileSync.discoveredSourceProfilesCount ?? 0} source profile(s) discovered`
    : "external discovery disabled";
  const profileSyncSummary = syncVerified
    ? `VERIFIED_META (${migrationMeta.verifiedProfileCount} profile(s), ${discoverySummarySuffix})`
    : `UNKNOWN (no verified migration meta${localFilesPresent.length > 0 ? `; localFiles=${localFilesPresent.join(",")}` : ""}; ${discoverySummarySuffix})`;
  const selectedExeSummary = activeExe
    ? `${activeExe} (${activeExeExists ? "EXISTS" : "MISSING"}, source=${selectedExeSource})`
    : "NONE";
  const selectedProfileSummary = `${resolvedUserDataDir} (${ownFiles.userDataExists ? "EXISTS" : "MISSING"}, source=${selectedProfileSource})`;

  return sanitizeDoctorOutput(
    redactSensitiveData({
      ok,
      sandboxReady,
      liveConnectivity,
      diagnosticsMode: liveConnectivity ? "live" : "offline",
      version: MY_EGO_VERSION,
      checks,
      recoveryHints,
      summary: {
        releaseBinary: releaseBinary.ok ? "OK" : activeExeExists ? "DEV_ONLY" : "MISSING",
        selectedExecutable: selectedExeSummary,
        selectedProfile: selectedProfileSummary,
        pipeConnectivity: liveConnectivity ? "CONNECTED" : "OFFLINE",
        sandbox:
          sandbox.mode === "live"
            ? `${sandbox.score} (${sandbox.passed4of4 ? "SWITCHES_CONSISTENT [not OS proof]" : "INCONSISTENT"}, *S-1-15-2-2=${lpacAclLabel})`
            : `OFFLINE_UNVERIFIED (*S-1-15-2-2=${lpacAclLabel})`,
        codecs: codecs.ok
          ? "MARKERS_FOUND (playback unverified)"
          : codecScan.scanned
            ? "MARKERS_MISSING"
            : "NOT_INSPECTED",
        widevine: widevine.installedInMyEgo
          ? `PRESENT (${widevine.version || "installed"})`
          : discoverProfiles && widevine.ok
            ? `AVAILABLE_IN_HOST_BROWSER (${widevine.sources?.length || 0} read-only source(s))`
            : discoverProfiles
              ? "NOT_INSTALLED_LOCAL"
              : "NOT_INSTALLED_LOCAL (external discovery disabled)",
        profileSync: profileSyncSummary,
        policyState: policySummary,
      },
    }),
    secretValues,
  );
}

function isOfflineError(err) {
  if (!err || typeof err !== "object") return false;
  const code = err.errorCode || err.error_code || err.code;
  if (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EGO_BROWSER_UNAVAILABLE"
  ) {
    return true;
  }
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("enoent") ||
    msg.includes("econnrefused") ||
    msg.includes("browser ipc channel is unavailable")
  );
}

async function authenticateCliHuman(shim, flags, activeBrowserPipe, agentLabel) {
  if (typeof shim.ego.hello !== "function") {
    return { supported: false, role: null };
  }
  const token = await resolveHumanToken({
    humanToken: flags.humanToken,
    runnerPipe: flags.runnerPipe,
    browserPipe: activeBrowserPipe,
    stateDir: flags.stateDir,
    targetUserDataDir: flags.userDataDir || undefined,
  });
  const res = await shim.ego.hello({
    role: "human",
    agentLabel,
    ...(token ? { humanToken: token } : {}),
  });
  if (res && typeof res === "object" && typeof res.error === "string") {
    if (/unknown method/i.test(res.error)) {
      return { supported: false, role: null };
    }
    const err = new Error(res.error);
    err.errorCode = res.error_code || "EGO_POLICY_BLOCKED";
    throw err;
  }
  if (res && res.ok === false) {
    const err = new Error(res.error || "Human authentication failed");
    err.errorCode = res.error_code || "EGO_POLICY_BLOCKED";
    throw err;
  }
  if (res && typeof res.role === "string" && res.role !== "human") {
    const err = new Error(
      `Human authentication rejected (assigned role "${res.role}"; check MY_EGO_HUMAN_TOKEN)`,
    );
    err.errorCode = "EGO_POLICY_BLOCKED";
    throw err;
  }
  return { supported: true, role: res?.role || "human" };
}

function writeJsonOut(data) {
  process.stdout.write(`${JSON.stringify(redactSensitiveData(data), null, 2)}\n`);
}

function formatPolicyLine(label, policy) {
  if (!policy) return `${label}: unavailable`;
  const pausedStr =
    policy.paused === true
      ? `PAUSED (${policy.pauseReason || "human_paused"})`
      : policy.paused === false
        ? "running"
        : "unknown";
  const defStr = policy.defaultPolicy || "unknown";
  const guardStr =
    policy.autoGuardEnabled === true
      ? "on"
      : policy.autoGuardEnabled === false
        ? "off"
        : "unknown";
  const isolation = policy.requireEphemeral === true ? "ephemeral"
    : policy.requireEphemeral === false ? "shared-allowed" : "unknown";
  return `${label}: paused=${pausedStr} defaultPolicy=${defStr} autoGuard=${guardStr} newTaskIsolation=${isolation}`;
}

async function handleStop(flags) {
  const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
  const browserPipe = state?.browserPipe || flags.browserPipe;
  const force = flags.rest.includes("--force");
  let closedGracefully = false;
  let authError = null;

  if (await isPipeReachable(browserPipe, 300)) {
    let shim = null;
    try {
      shim = await createEgoShim(browserPipe);
      await Promise.race([
        authenticateCliHuman(shim, flags, browserPipe, "my-ego-cli-stop"),
        new Promise((resolve) => setTimeout(resolve, 600)),
      ]);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        shim.ego.onCDPMessage = (raw) => {
          try {
            const msg = JSON.parse(raw);
            if (msg?.id === 1) {
              clearTimeout(timer);
              resolve();
            }
          } catch {
            // Ignore malformed CDP message during shutdown.
          }
        };
        shim.ego.sendCDPMessage(
          JSON.stringify({ id: 1, method: "Browser.close", params: {} }),
        );
      });
      closedGracefully = true;
    } catch (err) {
      closedGracefully = false;
      authError = err instanceof Error ? err.message : String(err);
    } finally {
      await shim?.close().catch(() => {});
    }
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const pipeUp = await isPipeReachable(flags.runnerPipe, 150);
    const daemonUp = state?.pid ? isProcessAlive(state.pid) : false;
    if (!pipeUp && !daemonUp) {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (force && state?.pid && isProcessAlive(state.pid)) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(state.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      try {
        process.kill(state.pid, "SIGKILL");
      } catch {
        // Ignore already exited.
      }
    }
  }

  const lockPaths = getDaemonLockPaths(flags.runnerPipe, flags.stateDir);
  if (!(await isPipeReachable(flags.runnerPipe, 150))) {
    await fsp.rm(lockPaths.statePath, { force: true }).catch(() => {});
    await fsp.rm(lockPaths.lockPath, { force: true }).catch(() => {});
  }

  const ok = !(await isPipeReachable(flags.runnerPipe, 150));
  const result = {
    ok,
    closedGracefully,
    runnerPipe: flags.runnerPipe,
    browserPipe,
    ...(authError ? { error: authError } : {}),
    ...(!ok
      ? {
          recoveryHints: [
            "Retry with `my-ego stop --force` or check MY_EGO_HUMAN_TOKEN if graceful close was rejected.",
          ],
        }
      : {}),
  };
  if (flags.json) {
    writeJsonOut(result);
  } else {
    process.stdout.write(
      result.ok
        ? `my-ego stopped (${flags.runnerPipe})\n`
        : `my-ego stop timed out (${flags.runnerPipe})${authError ? `: ${authError}` : ""}\n`,
    );
  }
  return result.ok ? 0 : 1;
}

async function handleStatus(flags) {
  const [runnerReachable, browserReachable, state] = await Promise.all([
    isPipeReachable(flags.runnerPipe, 250),
    isPipeReachable(flags.browserPipe, 250),
    readDaemonState(flags.runnerPipe, flags.stateDir),
  ]);
  const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
  const resolvedDir = resolveUserDataDir(flags.userDataDir || state?.userDataDir || null);
  let browserVersion = null;
  let taskSpaces = null;
  if (
    browserReachable ||
    (state?.browserPipe && (await isPipeReachable(state.browserPipe, 250)))
  ) {
    let shim = null;
    try {
      shim = await createEgoShim(activeBrowserPipe);
      browserVersion = await shim.ego.getBrowserVersion();
      const spacesRes = await shim.ego.listTaskSpaces();
      taskSpaces = Array.isArray(spacesRes?.taskSpaces)
        ? spacesRes.taskSpaces
        : [];
    } catch {
      // Ignore transient probe errors.
    } finally {
      await shim?.close().catch(() => {});
    }
  }

  const policyState = await fetchHostPolicyState({
    createShimFn: () => createEgoShim(activeBrowserPipe),
    humanToken: flags.humanToken,
    browserPipe: activeBrowserPipe,
    runnerPipe: flags.runnerPipe,
    stateDir: flags.stateDir,
    targetUserDataDir: resolvedDir,
  });

  const status = redactSensitiveData({
    running: runnerReachable,
    runnerPipe: flags.runnerPipe,
    browserPipe: activeBrowserPipe,
    browserReachable: Boolean(browserVersion || browserReachable),
    pid: state?.pid ?? null,
    browserPid: state?.browserPid ?? null,
    browserExe: state?.browserExe ?? null,
    userDataDir: state?.userDataDir ?? resolvedDir,
    startedAt: state?.startedAt ?? null,
    hasHumanToken: Boolean(state?.humanToken || flags.humanToken),
    browserVersion,
    liveHostState: policyState.live,
    savedPolicyState: policyState.saved,
    drift: policyState.drift,
    driftWarnings: policyState.driftWarnings,
    recoveryHints: policyState.recoveryHints,
    taskSpaces,
  });
  if (flags.json) {
    writeJsonOut(status);
  } else {
    process.stdout.write(
      `running=${status.running} browserReachable=${status.browserReachable} runnerPipe=${status.runnerPipe} browserPipe=${status.browserPipe} pid=${status.pid ?? "none"}\n`,
    );
    process.stdout.write(
      `  ${formatPolicyLine("live ", status.liveHostState?.connected ? status.liveHostState : { paused: null, defaultPolicy: "offline", autoGuardEnabled: null })}\n`,
    );
    process.stdout.write(
      `  ${formatPolicyLine("saved", status.savedPolicyState)} (config=${status.savedPolicyState?.configStatus || "unknown"})\n`,
    );
    for (const w of status.driftWarnings || []) {
      process.stdout.write(`  [warn] ${w}\n`);
    }
    for (const h of status.recoveryHints || []) {
      process.stdout.write(`  [hint] ${h}\n`);
    }
  }
  return 0;
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleExec(flags, execArgv) {
  let evalCode = null;
  let scriptFile = null;
  let forceStdin = false;

  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i];
    if ((arg === "-e" || arg === "--eval") && i + 1 < execArgv.length) {
      evalCode = execArgv[++i];
    } else if (arg === "-") {
      forceStdin = true;
    } else if (!arg.startsWith("-")) {
      scriptFile = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const req = {};
  if (evalCode !== null) {
    req.code = evalCode;
  } else if (!forceStdin && scriptFile) {
    req.scriptPath = path.resolve(scriptFile);
  } else if (!process.stdin.isTTY || forceStdin) {
    req.code = await readAllStdin();
  } else {
    throw new Error(
      "Provide -e <code>, a script file path, stdin, or a subcommand (`skill`, `doctor`, `start`, `stop`, `status`, `onboard`, `dashboard`).",
    );
  }

  if (flags.sdkPath) {
    req.sdkPath = path.resolve(flags.sdkPath);
  }
  if (flags.agentId && flags.agentId.trim()) {
    req.agentId = flags.agentId.trim();
  }
  if (flags.agentLabel && flags.agentLabel.trim()) {
    req.agentLabel = flags.agentLabel.trim();
  }

  if (!(await isPipeReachable(flags.runnerPipe, 250))) {
    if (flags.noAutoLaunch) {
      throw new Error(
        `Runner pipe ${flags.runnerPipe} is not reachable and --no-auto-launch was specified`,
      );
    }
    await ensureDaemonRunning({
      browserPipe: flags.browserPipe,
      runnerPipe: flags.runnerPipe,
      browserExe: flags.browserExe,
      browserMode: flags.browserMode,
      userDataDir: flags.userDataDir,
      sdkPath: flags.sdkPath,
      stateDir: flags.stateDir,
      maxWorkers: flags.maxWorkers,
      launchTimeoutMs: flags.launchTimeoutMs,
      extraBrowserArgs: ["--no-startup-window"],
    });
  }

  const res = await sendRunnerRequest(flags.runnerPipe, req);
  if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) {
    process.stderr.write(res.stderr);
  }
  return typeof res.exitCode === "number" ? res.exitCode : 0;
}

export async function runMyEgoCli(argv = process.argv.slice(2)) {
  const flags = parseSharedFlags(argv);
  const rest = flags.rest;
  const cmd = rest[0] || "";

  if (cmd === "skill") {
    process.stdout.write(buildSkillGuide());
    return 0;
  }

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    process.stdout.write(`my-ego ${MY_EGO_VERSION}\n`);
    return 0;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(
      [
        `my-ego ${MY_EGO_VERSION}`,
        "",
        "Commands:",
        "  skill                  Print self-describing usage guide",
        "  doctor [--json] [--strict] [--discover-profiles]  Check binary, pipes, sandbox consistency, codec markers, Widevine, profile state",
        "  start [options]        Start background browser + warm daemon",
        "  stop [--force]         Gracefully close running browser + daemon",
        "  status [--json]        Show daemon, browser, live vs saved policy state, and TaskSpaces",
        "  pause [--reason <t>]   Pause all agents natively and revoke active spaces",
        "  resume [--reason <t>]  Explicitly resume agents (revoked spaces stay revoked)",
        "  policy [cmd] [--json]  show | set <full|guarded> | toggle | auto-guard <on|off>",
        "                         isolation ephemeral | isolation shared --confirm-shared",
        "  window [url] [options] Open a new visible human browser window",
        "  revoke [id | --all]    Revoke agent control of TaskSpace(s)",
        "  onboard [options]      Open graphical Onboarding UI (or CLI wizard)",
        "  dashboard [options]    Open Human-AI Control Panel UI or run parity controls",
        "  [--agent-id <id>] -e <code>  Run JS automation as isolated agent principal",
        "  [--agent-id <id>] <script.mjs>  Run ESM/script file as isolated agent principal",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "doctor") {
    const strict = rest.includes("--strict");
    const discoverProfiles = rest.includes("--discover-profiles");
    const report = await runDoctor({
      browserPipe: flags.browserPipe,
      runnerPipe: flags.runnerPipe,
      browserExe: flags.browserExe,
      userDataDir: flags.userDataDir,
      stateDir: flags.stateDir,
      humanToken: flags.humanToken,
      discoverProfiles,
    });
    if (flags.json) {
      writeJsonOut(report);
    } else {
      const modeLabel = report.liveConnectivity ? "LIVE" : "OFFLINE";
      process.stdout.write(`=== my-ego doctor v${report.version} (${modeLabel}) ===\n`);
      for (const [key, val] of Object.entries(report.summary)) {
        process.stdout.write(`  ${key.padEnd(20)} ${val}\n`);
      }
      if (!report.liveConnectivity) {
        process.stdout.write(
          "  [note] Offline diagnostics only; live pipe and runtime sandbox checks were not performed.\n",
        );
      }
      for (const h of report.recoveryHints || []) {
        process.stdout.write(`  [hint] ${h}\n`);
      }
    }
    return strict && !report.ok ? 1 : 0;
  }

  if (cmd === "start") {
    const openOnboard = rest.includes("--open-onboard");
    const openDashboard = rest.includes("--open-dashboard");
    const extraBrowserArgs = rest.filter(
      (a) => a !== "start" && a !== "--open-onboard" && a !== "--open-dashboard",
    );
    const result = await ensureDaemonRunning({
      browserPipe: flags.browserPipe,
      runnerPipe: flags.runnerPipe,
      browserExe: flags.browserExe,
      browserMode: flags.browserMode,
      userDataDir: flags.userDataDir,
      sdkPath: flags.sdkPath,
      stateDir: flags.stateDir,
      maxWorkers: flags.maxWorkers,
      openOnboard,
      openDashboard,
      launchTimeoutMs: flags.launchTimeoutMs,
      extraBrowserArgs,
    });
    if (flags.json) {
      writeJsonOut(result);
    } else {
      process.stdout.write(
        result.alreadyRunning
          ? `my-ego already running (runnerPipe=${result.runnerPipe})\n`
          : `my-ego started (pid=${result.pid}, runnerPipe=${result.runnerPipe}, browserPipe=${result.browserPipe})\n`,
      );
    }
    return 0;
  }

  if (cmd === "stop") {
    return await handleStop(flags);
  }

  if (cmd === "status") {
    return await handleStatus(flags);
  }

  if (cmd === "pause") {
    const subRest = rest.slice(1);
    let reason = undefined;
    for (let i = 0; i < subRest.length; i += 1) {
      const a = subRest[i];
      if (a === "--reason" && i + 1 < subRest.length) {
        reason = subRest[++i];
      } else {
        throw new Error(`Unknown pause argument: ${a}`);
      }
    }
    const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    const resolvedDir = resolveUserDataDir(flags.userDataDir || state?.userDataDir || null);
    try {
      const out = await pauseAllAgents({
        createShimFn: () => createEgoShim(activeBrowserPipe),
        reason,
        humanToken: flags.humanToken,
        browserPipe: activeBrowserPipe,
        runnerPipe: flags.runnerPipe,
        stateDir: flags.stateDir,
        targetUserDataDir: resolvedDir,
      });
      if (flags.json) {
        writeJsonOut(out);
      } else if (out.ok && out.nativePauseSupported) {
        process.stdout.write(
          `Agents paused natively (gen=${out.pauseGeneration}, revoked=${out.pausedCount}). Default policy unchanged (${out.defaultPolicy ?? "unknown"}).\n`,
        );
      } else if (out.ok) {
        process.stdout.write(
          `Legacy pause fallback: revoked=${out.pausedCount}, defaultPolicy=${out.defaultPolicy ?? "unknown"}. ${out.warning || ""}\n`,
        );
      } else {
        process.stderr.write(`Pause failed: ${out.error || "unknown error"}\n`);
      }
      return out.ok ? 0 : 1;
    } catch (err) {
      const offline = isOfflineError(err);
      const payload = {
        ok: false,
        browserOffline: offline,
        paused: false,
        pauseGateActive: false,
        pausedCount: 0,
        revokedIds: [],
        error: err instanceof Error ? err.message : String(err),
        errorCode: err?.errorCode || err?.code || null,
        recoveryHints: offline
          ? ["Start my-ego first (`my-ego start`) before issuing live pause."]
          : ["Verify MY_EGO_HUMAN_TOKEN and run `my-ego status`."],
      };
      if (flags.json) {
        writeJsonOut(payload);
      } else {
        process.stderr.write(`Pause failed: ${payload.error}\n`);
      }
      return offline ? 2 : 1;
    }
  }

  if (cmd === "resume") {
    const subRest = rest.slice(1);
    let reason = undefined;
    for (let i = 0; i < subRest.length; i += 1) {
      const a = subRest[i];
      if (a === "--reason" && i + 1 < subRest.length) {
        reason = subRest[++i];
      } else {
        throw new Error(`Unknown resume argument: ${a}`);
      }
    }
    const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    const resolvedDir = resolveUserDataDir(flags.userDataDir || state?.userDataDir || null);
    try {
      const out = await resumeAllAgents({
        createShimFn: () => createEgoShim(activeBrowserPipe),
        reason,
        humanToken: flags.humanToken,
        browserPipe: activeBrowserPipe,
        runnerPipe: flags.runnerPipe,
        stateDir: flags.stateDir,
        targetUserDataDir: resolvedDir,
      });
      if (flags.json) {
        writeJsonOut(out);
      } else if (out.ok) {
        process.stdout.write(`${out.note || "Agents resumed."}\n`);
      } else {
        process.stderr.write(`Resume failed: ${out.error || "unknown error"}\n`);
      }
      return out.ok ? 0 : 1;
    } catch (err) {
      const offline = isOfflineError(err);
      const payload = {
        ok: false,
        browserOffline: offline,
        error: err instanceof Error ? err.message : String(err),
        errorCode: err?.errorCode || err?.code || null,
        recoveryHints: offline
          ? ["Start my-ego first (`my-ego start`) before issuing live resume."]
          : ["Verify MY_EGO_HUMAN_TOKEN and run `my-ego status`."],
      };
      if (flags.json) {
        writeJsonOut(payload);
      } else {
        process.stderr.write(`Resume failed: ${payload.error}\n`);
      }
      return offline ? 2 : 1;
    }
  }

  if (cmd === "policy") {
    const subRest = rest.slice(1);
    const subCmd = subRest[0] || "show";
    const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    const resolvedDir = resolveUserDataDir(flags.userDataDir || state?.userDataDir || null);
    const commonOpts = {
      createShimFn: () => createEgoShim(activeBrowserPipe),
      humanToken: flags.humanToken,
      browserPipe: activeBrowserPipe,
      runnerPipe: flags.runnerPipe,
      stateDir: flags.stateDir,
      targetUserDataDir: resolvedDir,
    };

    if (subCmd === "show" || subCmd === "status" || subCmd === "get") {
      const out = await fetchHostPolicyState(commonOpts);
      if (flags.json) {
        writeJsonOut(out);
      } else {
        process.stdout.write(
          `${formatPolicyLine("live ", out.connected ? out.live : { paused: null, defaultPolicy: "offline", autoGuardEnabled: null })}\n`,
        );
        process.stdout.write(
          `${formatPolicyLine("saved", out.saved)} (config=${out.saved?.configStatus || "unknown"})\n`,
        );
        for (const w of out.driftWarnings || []) {
          process.stdout.write(`[warn] ${w}\n`);
        }
        for (const h of out.recoveryHints || []) {
          process.stdout.write(`[hint] ${h}\n`);
        }
      }
      return 0;
    }

    if (subCmd === "toggle") {
      const out = await toggleDefaultSpacePolicy(commonOpts);
      if (flags.json) {
        writeJsonOut(out);
      } else {
        const mode = out.browserOffline ? "saved locally; browser offline" : "applied live";
        process.stdout.write(`defaultPolicy=${out.defaultPolicy} (${mode})\n`);
      }
      return 0;
    }

    if (subCmd === "set") {
      const policyMode = subRest[1];
      if (policyMode !== "full" && policyMode !== "guarded") {
        throw new Error('Usage: my-ego policy set <full|guarded>');
      }
      const out = await setDefaultSpacePolicy({ ...commonOpts, policyMode });
      if (flags.json) {
        writeJsonOut(out);
      } else {
        const mode = out.browserOffline ? "saved locally; browser offline" : "applied live";
        process.stdout.write(`defaultPolicy=${out.defaultPolicy} (${mode})\n`);
      }
      return 0;
    }

    if (subCmd === "isolation") {
      const requireEphemeral = subRest[1] === "ephemeral";
      if (!requireEphemeral && subRest[1] !== "shared") {
        throw new Error("Usage: my-ego policy isolation ephemeral | shared --confirm-shared");
      }
      if (!requireEphemeral && !subRest.includes("--confirm-shared")) {
        throw new Error("Shared profiles allow future tasks to reuse sign-ins. Pass --confirm-shared to enable this.");
      }
      const out = await setAutoGuardConfig({ ...commonOpts, requireEphemeral });
      if (flags.json) {
        writeJsonOut(out);
      } else {
        process.stdout.write(
          `New tasks: ${requireEphemeral ? "temporary profile required" : "shared profile allowed"} (${out.enforcementMode}). Existing tasks are unchanged.\n`,
        );
      }
      return 0;
    }

    if (subCmd === "auto-guard" || subCmd === "autoguard") {
      const val = String(subRest[1] || "").toLowerCase();
      if (val !== "on" && val !== "off" && val !== "true" && val !== "false" && val !== "1" && val !== "0") {
        throw new Error("Usage: my-ego policy auto-guard <on|off>");
      }
      const enabled = val === "on" || val === "true" || val === "1";
      const out = await setAutoGuardConfig({ ...commonOpts, autoGuardEnabled: enabled });
      if (flags.json) {
        writeJsonOut(out);
      } else {
        process.stdout.write(
          `autoGuardEnabled=${out.autoGuardEnabled} (enforcement=${out.enforcementMode})\n`,
        );
      }
      return 0;
    }

    throw new Error(`Unknown policy subcommand: ${subCmd}`);
  }

  if (cmd === "window") {
    const subRest = rest.slice(1);
    let url = undefined;
    let profileId = undefined;
    for (let i = 0; i < subRest.length; i += 1) {
      const a = subRest[i];
      if ((a === "--url" || a === "-u") && i + 1 < subRest.length) {
        url = subRest[++i];
      } else if (a === "--profile" && i + 1 < subRest.length) {
        profileId = subRest[++i];
      } else if (a === "open") {
        // Optional verb alias: `my-ego window open [url]`
      } else if (!a.startsWith("-") && url === undefined) {
        url = a;
      } else {
        throw new Error(`Unknown window argument: ${a}`);
      }
    }
    let state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    let activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    if (!(await isPipeReachable(activeBrowserPipe, 250))) {
      if (flags.noAutoLaunch) {
        throw new Error(
          `Browser pipe ${activeBrowserPipe} is not reachable and --no-auto-launch was specified`,
        );
      }
      const launched = await ensureDaemonRunning({
        browserPipe: flags.browserPipe,
        runnerPipe: flags.runnerPipe,
        browserExe: flags.browserExe,
        browserMode: flags.browserMode,
        userDataDir: flags.userDataDir,
        sdkPath: flags.sdkPath,
        stateDir: flags.stateDir,
        maxWorkers: flags.maxWorkers,
        launchTimeoutMs: flags.launchTimeoutMs,
        extraBrowserArgs: ["--no-startup-window"],
      });
      state = launched.state || (await readDaemonState(flags.runnerPipe, flags.stateDir));
      activeBrowserPipe = state?.browserPipe || launched.browserPipe || flags.browserPipe;
    }
    const shim = await createEgoShim(activeBrowserPipe);
    try {
      await authenticateCliHuman(shim, flags, activeBrowserPipe, "my-ego-cli-window");
      const res = await shim.ego.openUserWindow({
        ...(url ? { url } : {}),
        ...(profileId ? { profileId } : {}),
      });
      if (flags.json) {
        writeJsonOut(res);
      } else if (res?.error) {
        process.stderr.write(`${res.error} (${res.error_code || "ERR"})\n`);
      } else {
        process.stdout.write(`Opened user window${url ? `: ${url}` : ""}\n`);
      }
      return res?.error ? 1 : 0;
    } finally {
      await shim.close().catch(() => {});
    }
  }

  if (cmd === "revoke") {
    const subRest = rest.slice(1);
    let taskSpaceId = undefined;
    let all = false;
    let reason = undefined;
    for (let i = 0; i < subRest.length; i += 1) {
      const a = subRest[i];
      if (a === "--all") {
        all = true;
      } else if (a === "--reason" && i + 1 < subRest.length) {
        reason = subRest[++i];
      } else if (a === "--space" && i + 1 < subRest.length) {
        taskSpaceId = Number(subRest[++i]);
      } else if (!a.startsWith("-") && taskSpaceId === undefined) {
        const parsed = Number(a);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid taskSpaceId for revoke: ${a}`);
        }
        taskSpaceId = parsed;
      } else {
        throw new Error(`Unknown revoke argument: ${a}`);
      }
    }
    if (!all && taskSpaceId === undefined) {
      all = true;
    }
    const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    if (!(await isPipeReachable(activeBrowserPipe, 250))) {
      throw new Error(`Browser pipe ${activeBrowserPipe} is not reachable`);
    }
    const shim = await createEgoShim(activeBrowserPipe);
    try {
      await authenticateCliHuman(shim, flags, activeBrowserPipe, "my-ego-cli-revoke");
      const res = await shim.ego.revokeSpace({
        ...(taskSpaceId !== undefined ? { taskSpaceId } : {}),
        ...(all ? { all: true } : {}),
        ...(reason ? { reason } : {}),
      });
      if (flags.json) {
        writeJsonOut(res);
      } else if (res?.error) {
        process.stderr.write(`${res.error} (${res.error_code || "ERR"})\n`);
      } else {
        process.stdout.write(
          `Revoked TaskSpaces: ${JSON.stringify(res?.revokedIds || [])}\n`,
        );
      }
      return res?.error ? 1 : 0;
    } finally {
      await shim.close().catch(() => {});
    }
  }

  if (cmd === "onboard") {
    const subRest = rest.slice(1);
    const wantsCli =
      !subRest.includes("--ui") &&
      (subRest.includes("--cli") ||
        subRest.includes("--non-interactive") ||
        subRest.includes("--yes") ||
        subRest.includes("-y") ||
        subRest.includes("--dry-run") ||
        subRest.includes("--browser") ||
        subRest.includes("--install-shortcut") ||
        flags.json);
    if (wantsCli) {
      return await runOnboardingCli([
        ...subRest.filter((a) => a !== "--cli"),
        ...(flags.json ? ["--json"] : []),
        ...(flags.userDataDir
          ? ["--target-user-data-dir", flags.userDataDir]
          : []),
      ]);
    }
    const noOpen = subRest.includes("--no-open");
    const dryRun = subRest.includes("--dry-run");
    const { handoffUiUrl, startOnboardUiServer } = await import(
      "./onboard-ui.mjs"
    );
    const ui = await startOnboardUiServer({
      targetUserDataDir: resolveUserDataDir(flags.userDataDir),
      browserPipe: flags.browserPipe,
      runnerPipe: flags.runnerPipe,
      stateDir: flags.stateDir,
      browserExe: flags.browserExe,
      sdkPath: flags.sdkPath,
      dryRun,
    });
    await handoffUiUrl({
      label: "MY_EGO_ONBOARD_UI",
      ui,
      open: true,
      noOpen,
      json: flags.json,
      dryRun,
      jsonIndent: 2,
      jsonPayload: {
        ok: true,
        authRequired: true,
        targetUserDataDir: ui.targetUserDataDir,
      },
    });
    if (dryRun) {
      await ui.close();
      return 0;
    }
    const shutdown = () => {
      ui.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return 0;
  }

  if (cmd === "dashboard") {
    const subRest = rest.slice(1);
    const { startDashboardUiServer } = await import("./dashboard-ui.mjs");
    const state = await readDaemonState(flags.runnerPipe, flags.stateDir);
    const activeBrowserPipe = state?.browserPipe || flags.browserPipe;
    const resolvedDir = resolveUserDataDir(flags.userDataDir || state?.userDataDir || null);
    let reasonArg;
    let setPolicyArg;
    let windowUrl;
    let windowProfileId;
    for (let i = 0; i < subRest.length; i += 1) {
      const a = subRest[i];
      if (a === "--reason" && i + 1 < subRest.length) reasonArg = subRest[++i];
      else if (a === "--set-default-policy" && i + 1 < subRest.length) setPolicyArg = subRest[++i];
      else if (a === "--url" && i + 1 < subRest.length) windowUrl = subRest[++i];
      else if (a === "--profile-id" && i + 1 < subRest.length) windowProfileId = subRest[++i];
    }
    const commonOpts = {
      createShimFn: () => createEgoShim(activeBrowserPipe),
      humanToken: flags.humanToken,
      browserPipe: activeBrowserPipe,
      runnerPipe: flags.runnerPipe,
      stateDir: flags.stateDir,
      targetUserDataDir: resolvedDir,
    };

    if (subRest.includes("--status")) {
      const status = await fetchHostPolicyState(commonOpts);
      writeJsonOut(status);
      return 0;
    }
    if (subRest.includes("--open-new-window")) {
      try {
        const out = await openNewUserWindow({
          ...commonOpts,
          url: windowUrl,
          profileId: windowProfileId,
        });
        writeJsonOut(out);
        return 0;
      } catch (err) {
        const offline = isOfflineError(err);
        writeJsonOut({
          ok: false,
          browserOffline: offline,
          error: err instanceof Error ? err.message : String(err),
          errorCode: err?.errorCode || err?.code || null,
        });
        return offline ? 2 : 1;
      }
    }
    if (setPolicyArg !== undefined) {
      try {
        const saved = await setDefaultSpacePolicy({
          ...commonOpts,
          policyMode: setPolicyArg,
        });
        writeJsonOut(saved);
        return 0;
      } catch (err) {
        const offline = isOfflineError(err);
        writeJsonOut({
          ok: false,
          browserOffline: offline,
          error: err instanceof Error ? err.message : String(err),
          errorCode: err?.errorCode || err?.code || null,
        });
        return offline ? 2 : 1;
      }
    }
    if (subRest.includes("--toggle-default-policy")) {
      try {
        const saved = await toggleDefaultSpacePolicy(commonOpts);
        writeJsonOut(saved);
        return 0;
      } catch (err) {
        const offline = isOfflineError(err);
        writeJsonOut({
          ok: false,
          browserOffline: offline,
          error: err instanceof Error ? err.message : String(err),
          errorCode: err?.errorCode || err?.code || null,
        });
        return offline ? 2 : 1;
      }
    }
    if (subRest.includes("--pause-all")) {
      try {
        const out = await pauseAllAgents({ ...commonOpts, reason: reasonArg });
        writeJsonOut(out);
        return out.ok ? 0 : 1;
      } catch (err) {
        const offline = isOfflineError(err);
        writeJsonOut({
          ok: false,
          browserOffline: offline,
          paused: false,
          pauseGateActive: false,
          pausedCount: 0,
          revokedIds: [],
          error: err instanceof Error ? err.message : String(err),
          errorCode: err?.errorCode || err?.code || null,
        });
        return offline ? 2 : 1;
      }
    }
    if (subRest.includes("--resume-all")) {
      try {
        const out = await resumeAllAgents({ ...commonOpts, reason: reasonArg });
        writeJsonOut(out);
        return out.ok ? 0 : 1;
      } catch (err) {
        const offline = isOfflineError(err);
        writeJsonOut({
          ok: false,
          browserOffline: offline,
          error: err instanceof Error ? err.message : String(err),
          errorCode: err?.errorCode || err?.code || null,
        });
        return offline ? 2 : 1;
      }
    }
    const noOpen = subRest.includes("--no-open");
    const dryRun = subRest.includes("--dry-run");
    const { handoffUiUrl } = await import("./onboard-ui.mjs");
    const ui = await startDashboardUiServer({
      targetUserDataDir: resolvedDir,
      browserPipe: activeBrowserPipe,
      runnerPipe: flags.runnerPipe,
      stateDir: flags.stateDir,
      humanToken: flags.humanToken,
    });
    await handoffUiUrl({
      label: "MY_EGO_DASHBOARD_UI",
      ui,
      open: true,
      noOpen,
      json: flags.json,
      dryRun,
      jsonIndent: 2,
      jsonPayload: {
        ok: true,
        authRequired: true,
        targetUserDataDir: ui.targetUserDataDir,
        browserPipe: ui.browserPipe,
      },
    });
    if (dryRun) {
      await ui.close();
      return 0;
    }
    const shutdown = () => {
      ui.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return 0;
  }

  const execArgv = cmd === "nodejs" ? rest.slice(1) : rest;
  return await handleExec(flags, execArgv);
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  runMyEgoCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(
        `${err instanceof Error ? err.stack || err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
