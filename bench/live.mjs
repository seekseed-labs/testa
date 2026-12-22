/**
 * Real-browser, local-only paired snapshot benchmark. No task answers are
 * provided to the runner. The test exercises the unmodified public Page API.
 * Run with an explicit Chromium executable on an isolated desktop.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { launchMyEgo } from "../runtime/launch-my-ego.mjs";
import { formatReportText, runEfficiencyBenchmark } from "./efficiency.mjs";
import { runReviewTask, summarizeReviews } from "./rounds.mjs";

// Stringified as a single CLI round. Keep all observations in the trace,
// including failed tasks, so the scorer can check for accidental disclosure.
async function runFixture({ route, url, delta, name }) {
  const task = await taskSpace(name);
  const actions = [];
  const p = task.page("p1");
  const step = async (type, target, fn) => {
    const start = performance.now();
    const entry = { type, target };
    actions.push(entry);
    try {
      const result = await fn();
      if (type === "snapshot") {
        entry.payload = result;
        if (/^\[(diff \+|unchanged\])/m.test(result)) {
          entry.type = "snapshotDiff";
          entry.unchanged = result.includes("[unchanged]");
        }
      }
      return result;
    } catch (e) {
      entry.error = e.message;
      throw e;
    } finally {
      entry.durationMs = performance.now() - start;
    }
  };
  const observe = () => step("snapshot", "full_page", () =>
    delta ? pageDelta(p, { scope: "full_page" }) : p.snapshot({ scope: "full_page" }));
  const click = async (target, locator = target) => {
    await step("click", target, () => p.click(locator));
    // Removed lines are history. Measure their bytes, but never treat their
    // previous values or controls as current observations.
    return (await observe()).split(/\r?\n/).filter((line) => !line.startsWith("- ")).join("\n");
  };
  function read(text, pattern) {
    const match = text.match(pattern);
    if (!match) throw new Error("Observation missing " + pattern);
    return match[1];
  }
  try {
    await step("goto", route, () => p.goto(url));
    const initial = await observe();
    let answer;
    if (route === "/tasks/settings") {
      const plan = read(initial, /comboBox\w* "Plan".*?value="([^"]+)"/i);
      const autoRenew = /checkBox "Auto-renew subscription".*\bchecked\b/i.test(initial);
      const legacyAuditDisabled = /checkBox "Legacy audit export \(disabled\)".*\bdisabled\b/i.test(initial);
      const status = read(await click("#save-btn"), /\b(saved)\b/);
      answer = { plan, autoRenew, legacyAuditDisabled, status };
    } else if (route === "/tasks/ledger") {
      const overdueId = read(initial, /overdueId=(INV-\d+)/);
      const overdueAmount = Number(read(initial, /overdueAmount=([\d.]+)/));
      const pendingTotal = Number(read(initial, /pendingTotal=([\d.]+)/));
      const inspected = read(await click("#view-" + overdueId), /inspected=(INV-\d+)/);
      if (inspected !== overdueId) throw new Error("Wrong invoice opened");
      answer = { overdueId, overdueAmount, pendingTotal };
    } else if (route === "/tasks/queue") {
      const targetJob = read(initial, /target=(job-\d+)/);
      const changed = await click("#ack-" + targetJob);
      const refreshed = await click("#refresh-btn");
      const first = Number(read(changed, /needsAck=0 revision=(\d+)/));
      const second = Number(read(refreshed, /needsAck=0 revision=(\d+)/));
      answer = { targetJob, acked: /\backed\b/.test(changed) && second > first };
    } else if (route === "/tasks/catalog") {
      const items = initial.split(/(?=SKU-\d+)/).slice(1).map((item) => ({
        sku: read(item, /^(SKU-\d+)/),
        price: Number(read(item, /价格:\s*(\d+)/)),
        stock: Number(read(item, /库存:\s*(\d+)/)),
      }));
      const lowest = items.filter((i) => i.stock > 0).sort((a, b) => a.price - b.price)[0];
      const added = read(await click("#buy-" + lowest.sku.slice(4)), /已加入 (SKU-\d+)/);
      if (added !== lowest.sku) throw new Error("Wrong item added");
      answer = { outOfStockSku: items.find((i) => !i.stock).sku,
        lowestInStockSku: added, lowestInStockPrice: lowest.price };
    } else if (route === "/tasks/frame") {
      const confirmCode = read(initial, /(CONFIRM-\d+)/);
      const ref = read(initial, /button "Confirm Code".*?\[ref=(\d+)(?:,|\])/i);
      const after = await click("#inner-confirm", "@" + ref);
      answer = { confirmCode, confirmed: /\bconfirmed\b/.test(after) };
    } else {
      throw new Error("Unknown local task");
    }
    return { actions, answer };
  } catch (err) {
    return { actions, status: "error", error: String(err.message) };
  } finally {
    await task.finish({ keep: [] });
  }
}

function runRound(args, spec) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      windowsHide: true, timeout: 45000, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      const line = stdout.match(/__LIVE_TRACE__=(\{.*\})/);
      if (code !== 0 || !line) {
        reject(new Error("CLI failed (" + code + "): " + (stderr || stdout).slice(-500)));
        return;
      }
      try { resolve(JSON.parse(line[1])); } catch (err) { reject(err); }
    });
    child.stdin.end("const trace = await (" + runFixture.toString() + ")(" +
      JSON.stringify(spec) + "); cliLog('__LIVE_TRACE__=' + JSON.stringify(trace));");
  });
}

const { values } = parseArgs({ options: {
  rounds: { type: "boolean" }, native: { type: "string" },
  "find-first": { type: "boolean" },
  chrome: { type: "string" }, sdk: { type: "string" }, out: { type: "string" },
  repeats: { type: "string", default: "1" }, tokenizer: { type: "string", default: "auto" },
  "delta-first": { type: "boolean" }, help: { type: "boolean" },
} });
const repeats = Number(values.repeats);
if (values.help) {
  console.log("node bench/live.mjs --chrome <chrome.exe> [--sdk <index.js>] [--out <report.json>] [--repeats 3] [--tokenizer auto|builtin|tiktoken] [--delta-first] [--rounds [--find-first] [--native <my-ego.exe>]]");
  process.exit(0);
}
if (!values.chrome || !existsSync(values.chrome) || !Number.isSafeInteger(repeats) || repeats < 1) {
  throw new Error("Pass --chrome <existing my-ego chrome.exe> and a positive integer --repeats");
}
if (values["find-first"] && !values.rounds) throw Error("--find-first requires --rounds");
if (values.native && (!values.rounds || !existsSync(values.native))) {
  throw new Error("--native requires --rounds and an existing my-ego.exe");
}
const temp = path.resolve(os.tmpdir());
const root = await mkdtemp(path.join(temp, "my-ego-live-"));
const pipe = (id) => process.platform === "win32"
  ? "\\\\.\\pipe\\my-ego-" + id + "-" + randomUUID() : path.join(root, id + ".sock");
const browserPipe = pipe("browser"), runnerPipe = pipe("runner");
const stateDir = path.join(root, "state");
const userDataDir = path.join(root, "data");
process.env.EGO_BROWSER_STATE_DIR = path.join(root, "sdk");
process.env.MY_EGO_SDK_STATE_DIR = process.env.EGO_BROWSER_STATE_DIR;
process.env.MY_EGO_STATE_DIR = stateDir;
process.env.MY_EGO_USER_DATA_DIR = userDataDir;
process.env.MY_EGO_RUNNER_PIPE = runnerPipe;
process.env.MY_EGO_PIPE = browserPipe;
const cli = path.resolve(import.meta.dirname, "../runtime/my-ego-cli.mjs");
const args = [cli, "--runner-pipe", runnerPipe, "--browser-pipe", browserPipe,
  "--state-dir", stateDir, "--agent-id", "live-qa", "--no-auto-launch", "nodejs", "-"];
let session;
try {
  session = await launchMyEgo({
    browserMode: "chrome", browserExe: path.resolve(values.chrome),
    sdkPath: values.sdk && path.resolve(values.sdk),
    userDataDir, stateDir, browserPipe, runnerPipe,
    extraBrowserArgs: ["--no-startup-window", "--disable-background-networking", "--disable-sync"],
  });
  const variants = [false, true].map((delta) => ({
    name: delta ? "pageDelta" : "page.snapshot",
    type: "module", kind: "my-ego-chromium",
    runner: { runTask: ({ task, taskUrl }) => runRound(args, {
      url: taskUrl, route: task.route, delta, name: "live-" + randomUUID().slice(0, 12),
    }) },
  }));
  if (values["delta-first"]) variants.reverse();
  const report = await runEfficiencyBenchmark({
    variants, repeats, encoding: "o200k_base", tokenizerMode: values.tokenizer,
  });
  report.browserLaunched = true;
  report.mode = "local-chromium";
  console.log(formatReportText(report));
  for (const variant of report.variants) {
    if (values.tokenizer === "tiktoken" && variant.summary.payload.payloadTokens.isEstimate) {
      console.error("Exact tokenizer requested but unavailable offline");
      process.exitCode = 1;
    }
    for (const task of variant.tasks) {
      if (!task.grade.succeeded || !task.grade.actions.orderedMatch) {
        console.error(variant.variant.name, task.taskId, task.error || "Task validation failed");
        process.exitCode = 1;
      }
    }
  }
  if (values.rounds) {
    const executable = values.native ? path.resolve(values.native) : process.execPath;
    const params = values.native ? ["--runner-pipe", runnerPipe, "--agent-id", "live-qa",
      "--no-auto-launch", ...(values.sdk ? ["--sdk-path", path.resolve(values.sdk)] : []), "nodejs", "-"] : args;
    const execute = ({code, timeoutMs}) => new Promise((resolve, reject) => {
      const child = spawn(executable, params, {
        windowsHide: true, timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", s => { stdout += s; });
      child.stderr.setEncoding("utf8").on("data", s => { stderr += s; });
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.once("close", exitCode => resolve({ exitCode, stdout, stderr }));
      child.stdin.end(code);
    });
    const reviews = { full: [], delta: [], ...(values["find-first"] ? { findFirst: [] } : {}) };
    for (let i = 0; i < repeats; i++) {
      const order = Object.keys(reviews);
      const rotation = i % order.length;
      if ((Math.floor(i / order.length) % 2 === 1 && order.length > 2) !== !!values["delta-first"]) order.reverse();
      order.push(...order.splice(0, rotation));
      for (const mode of order) {
        const run = await runReviewTask({ execute, seed: 19 + 13 * i, delta: mode !== "full", findFirst: mode === "findFirst" });
        reviews[mode].push(run);
      }
    }
    report.reviews = { cli: values.native ? "native" : "node", runs: reviews };
    for (const [name, runs] of Object.entries(reviews)) {
      const summary = summarizeReviews(runs, values.tokenizer);
      report.reviews[name] = summary;
      console.log("Five-round review", name, summary.completed, "cases", summary.writes, "writes",
        summary.tokens, summary.tokenizer, "median CLI turn", summary.latencyMs.p50Ms, "ms");
    }
  }
  if (values.out) {
    await mkdir(path.dirname(path.resolve(values.out)), { recursive: true });
    await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
  }
} finally {
  await session?.close();
  if (path.dirname(root) !== temp || !path.basename(root).startsWith("my-ego-live-")) {
    throw new Error("Unexpected temporary directory");
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
