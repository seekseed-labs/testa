import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import os from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_TASKS,
  BUILTIN_TOKENIZER_NAME,
  RESULT_MARKER,
  compareVariants,
  computeModelCost,
  createMockRunner,
  createTokenizer,
  estimateBuiltinTokens,
  formatReportText,
  gradeTaskResult,
  normalizePricing,
  parseCliArgs,
  parseVariantSpec,
  runEfficiencyBenchmark,
  runVariant,
  startEfficiencyFixtureServer,
  summarizeLatency,
} from "./efficiency.mjs";

const BENCH_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const EFFICIENCY_SCRIPT = join(BENCH_DIR, "efficiency.mjs");

function httpGetText(url) {
  return new Promise((resolvePromise, rejectPromise) => {
    httpGet(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => {
        resolvePromise({ statusCode: res.statusCode, body });
      });
    }).on("error", rejectPromise);
  });
}

function runCli(args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [EFFICIENCY_SCRIPT, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

test("synthetic fixture server binds ephemeral port 0 and serves deterministic routes", async () => {
  const fixture = await startEfficiencyFixtureServer({ port: 0 });
  try {
    assert.ok(fixture.port > 0);
    assert.match(fixture.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await httpGetText(`${fixture.baseUrl}/healthz`);
    assert.equal(health.statusCode, 200);
    const parsed = JSON.parse(health.body);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.routes.includes("/tasks/settings"));
    assert.ok(parsed.routes.includes("/tasks/catalog"));
    assert.ok(parsed.routes.includes("/frames/child"));

    const cjk = await httpGetText(`${fixture.baseUrl}/tasks/catalog`);
    assert.equal(cjk.statusCode, 200);
    assert.ok(cjk.body.includes("降噪耳机"));
    assert.ok(cjk.body.includes("SKU-8822"));

    const child = await httpGetText(`${fixture.baseUrl}/frames/child`);
    assert.equal(child.statusCode, 200);
    assert.ok(child.body.includes("CONFIRM-7419"));

    const missing = await httpGetText(`${fixture.baseUrl}/does-not-exist`);
    assert.equal(missing.statusCode, 404);
  } finally {
    await fixture.close();
  }
});

test("summarizeLatency computes exact nearest-rank p50, p95, p99, max, mean", () => {
  const empty = summarizeLatency([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.p50Ms, null);
  assert.equal(empty.p99Ms, null);
  assert.equal(empty.maxMs, null);

  const single = summarizeLatency([42.5]);
  assert.equal(single.count, 1);
  assert.equal(single.minMs, 42.5);
  assert.equal(single.p50Ms, 42.5);
  assert.equal(single.p95Ms, 42.5);
  assert.equal(single.p99Ms, 42.5);
  assert.equal(single.maxMs, 42.5);
  assert.equal(single.meanMs, 42.5);

  const samples = Array.from({ length: 100 }, (_, i) => i + 1).reverse();
  const s = summarizeLatency(samples);
  assert.equal(s.count, 100);
  assert.equal(s.minMs, 1);
  assert.equal(s.p50Ms, 50);
  assert.equal(s.p95Ms, 95);
  assert.equal(s.p99Ms, 99);
  assert.equal(s.maxMs, 100);
  assert.equal(s.meanMs, 50.5);
  assert.equal(s.totalMs, 5050);
});

test("gradeTaskResult scores answer fields, action order, error status, and secret leaks", () => {
  const task = BUILTIN_TASKS.find((t) => t.id === "t1_form_settings");

  const passing = gradeTaskResult(task, {
    status: "ok",
    answer: {
      plan: "Pro",
      autoRenew: true,
      legacyAuditDisabled: true,
      status: "saved",
    },
    actions: [
      { type: "goto", target: "/tasks/settings", payload: "ok" },
      { type: "click", target: "#save-btn", payload: "clicked" },
    ],
  });
  assert.equal(passing.succeeded, true);
  assert.equal(passing.answer.score, 1);
  assert.equal(passing.actions.allMatched, true);
  assert.equal(passing.actions.orderedMatch, true);
  assert.equal(passing.security.secretLeaked, false);

  const partial = gradeTaskResult(task, {
    status: "ok",
    answer: {
      plan: "Pro",
      autoRenew: false,
      legacyAuditDisabled: true,
      status: "pending",
    },
    actions: [
      { type: "click", target: "#save-btn", payload: "clicked" },
      { type: "goto", target: "/tasks/settings", payload: "ok" },
    ],
  });
  assert.equal(partial.succeeded, false);
  assert.equal(partial.answer.exactMatch, false);
  assert.equal(partial.answer.score, 0.5);
  assert.equal(partial.actions.allMatched, true);
  assert.equal(partial.actions.orderedMatch, false);

  const leaked = gradeTaskResult(task, {
    status: "ok",
    answer: task.expectedAnswer,
    actions: [
      { type: "goto", target: "/tasks/settings", payload: "ok" },
      { type: "snapshot", payload: "input value=s3cr3t-p@ss-991" },
      { type: "click", target: "#save-btn", payload: "clicked" },
    ],
  });
  assert.equal(leaked.security.secretLeaked, true);
  assert.equal(leaked.security.leakedCount, 1);
  assert.equal(leaked.succeeded, false);

  const missingAction = gradeTaskResult(task, {
    status: "ok",
    answer: task.expectedAnswer,
    actions: [{ type: "goto", target: "/tasks/settings" }],
  });
  assert.equal(missingAction.actions.allMatched, false);
  assert.equal(missingAction.actions.score, 0.5);
  assert.equal(missingAction.actions.missing.length, 1);
  assert.equal(missingAction.succeeded, false);
});

test("repeated-read metrics, diff savings, and CJK UTF-8 payload accounting work accurately", async () => {
  const cjkSample = "降噪耳机 Pro 价格 1299 元";
  assert.ok(Buffer.byteLength(cjkSample, "utf8") > cjkSample.length);
  assert.ok(estimateBuiltinTokens(cjkSample) > Math.ceil(cjkSample.length / 4));

  const task = {
    id: "custom_dup",
    title: "Duplicate read test",
    route: "/tasks/queue",
    prompt: "Check queue.",
    expectedAnswer: "done",
    expectedActions: [{ type: "goto", target: "/tasks/queue" }],
    secretPatterns: [],
  };

  const fullSnap = '- h1 "Queue"\n- button#ack "Ack" [ref=@e1]\n- span "降噪耳机"';
  const tokenizer = createTokenizer({ mode: "builtin" });

  const report = await runVariant({
    variant: {
      name: "dup-stub",
      type: "module",
      runner: {
        async runTask() {
          return {
            taskId: task.id,
            status: "ok",
            answer: "done",
            wallMs: 55,
            actions: [
              { type: "goto", target: "/tasks/queue", durationMs: 10, payload: "ok" },
              { type: "snapshot", durationMs: 12, payload: fullSnap, diff: false },
              { type: "snapshot", durationMs: 11, payload: fullSnap, diff: false },
              { type: "snapshot", durationMs: 3, payload: "[unchanged]", diff: true, unchanged: true },
              { type: "snapshot", durationMs: 4, payload: '@@ span\n+ - span "updated"', diff: true, unchanged: false },
            ],
          };
        },
      },
    },
    tasks: [task],
    baseUrl: "http://127.0.0.1:1",
    runId: "test-dup",
    tokenizer,
  });

  const s = report.summary;
  assert.equal(s.succeeded, 1);
  assert.equal(s.reads.snapshotCount, 4);
  assert.equal(s.reads.repeatedReadCount, 1);
  assert.equal(s.reads.consecutiveDuplicateReads, 1);
  assert.equal(s.reads.repeatedReadRate, 0.25);
  assert.equal(s.reads.diffCallCount, 2);
  assert.equal(s.reads.unchangedDiffCount, 1);
  assert.equal(s.reads.diffCallRatio, 0.5);
  assert.ok(s.reads.diffSavingsBytes > 0);
  assert.ok(s.reads.diffSavingsRatio > 0 && s.reads.diffSavingsRatio < 1);
  assert.ok(s.payload.bytes > s.payload.chars);
  assert.equal(s.payload.refs, 2);
  assert.ok(s.payload.nodes > 0);
  assert.equal(s.payload.payloadTokens.tokenizer, BUILTIN_TOKENIZER_NAME);
  assert.equal(s.payload.payloadTokens.isEstimate, true);
  assert.equal(s.modelCost.source, "unmeasured");
  assert.equal(s.modelCost.costs, null);
});

test("computeModelCost strictly separates payload tokens from real model cost", () => {
  const pricing = {
    name: "test-pricing",
    currency: "USD",
    inputPer1M: 4.0,
    cachedInputPer1M: 0.4,
    outputPer1M: 20.0,
  };

  const unmeasured = computeModelCost({
    modelUsage: null,
    payloadTokensTotal: 5000,
    pricing,
    estimateCostFromPayload: false,
  });
  assert.equal(unmeasured.source, "unmeasured");
  assert.equal(unmeasured.costs, null);
  assert.equal(unmeasured.usage, null);

  const estimated = computeModelCost({
    modelUsage: null,
    payloadTokensTotal: 5000,
    pricing,
    estimateCostFromPayload: true,
  });
  assert.equal(estimated.source, "estimated_from_payload_only");
  assert.equal(estimated.costs.totalCost, 0.02);
  assert.equal(estimated.usage.outputTokens, 0);
  assert.match(estimated.disclaimer, /Hypothetical/i);

  const provided = computeModelCost({
    modelUsage: {
      model: "test-llm",
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 100_000,
    },
    payloadTokensTotal: 1234,
    pricing,
  });
  assert.equal(provided.source, "provided_usage");
  assert.equal(provided.usage.uncachedInputTokens, 500_000);
  assert.equal(provided.costs.inputCost, 2.0);
  assert.equal(provided.costs.cachedInputCost, 0.2);
  assert.equal(provided.costs.outputCost, 2.0);
  assert.equal(provided.costs.totalCost, 4.2);
});

test("createTokenizer gracefully falls back to builtin when tiktoken/python is unavailable", () => {
  const builtin = createTokenizer({ mode: "builtin" }).countBatch(["hello world", "测试"]);
  assert.equal(builtin.tokenizer, BUILTIN_TOKENIZER_NAME);
  assert.equal(builtin.isEstimate, true);
  assert.equal(builtin.fallbackReason, null);
  assert.equal(builtin.counts.length, 2);

  const fallback = createTokenizer({
    mode: "tiktoken",
    encoding: "cl100k_base",
    pythonBin: "definitely-not-a-real-python-binary-xyz",
  }).countBatch(["hello world", "测试"]);
  assert.equal(fallback.tokenizer, BUILTIN_TOKENIZER_NAME);
  assert.equal(fallback.isEstimate, true);
  assert.ok(typeof fallback.fallbackReason === "string" && fallback.fallbackReason.length > 0);
  assert.deepEqual(fallback.counts, builtin.counts);

  const auto = createTokenizer({ mode: "auto" }).countBatch(["abc def", "降噪耳机"]);
  assert.equal(auto.counts.length, 2);
  assert.ok(auto.counts.every((n) => Number.isInteger(n) && n > 0));
});

test("external runner module, CLI subprocess, and config comparison work offline", async () => {
  const tempDir = await mkdtemp(join(os.tmpdir(), "my-ego-eff-test-"));
  try {
    // Module stub that verifies ground truth is NOT passed to runners
    const modulePath = join(tempDir, "old-stub.mjs");
    await writeFile(
      modulePath,
      `export async function runTask(ctx) {
  if ("expectedAnswer" in ctx.task || "secretPatterns" in ctx.task) {
    throw new Error("Ground truth leaked into runner task payload!");
  }
  const snap = 'full page snapshot with redundant wrapper nodes\\n- button "Save" [ref=@e1]';
  return {
    taskId: ctx.task.id,
    status: "ok",
    answer: {
      plan: "Pro",
      autoRenew: true,
      legacyAuditDisabled: true,
      status: "saved",
    },
    actions: [
      { type: "goto", target: ctx.task.route, durationMs: 12, payload: "loaded" },
      { type: "snapshot", durationMs: 15, payload: snap, diff: false },
      { type: "click", target: "#save-btn", durationMs: 8, payload: "clicked" },
      { type: "snapshot", durationMs: 14, payload: snap, diff: false },
    ],
    wallMs: 60,
    modelUsage: { model: "old-llm", inputTokens: 2000, cachedInputTokens: 200, outputTokens: 150 },
  };
}
`,
      "utf8",
    );

    // CLI stub emitting RESULT_MARKER line after diagnostic log line
    const cliStubPath = join(tempDir, "new-cli-stub.mjs");
    await writeFile(
      cliStubPath,
      `import { stdin } from "node:process";
let raw = "";
stdin.setEncoding("utf8");
stdin.on("data", (c) => { raw += c; });
stdin.on("end", () => {
  const req = JSON.parse(raw);
  if ("expectedAnswer" in req.task || "secretPatterns" in req.task) {
    process.stderr.write("ground truth leaked");
    process.exit(2);
  }
  console.log("[stub] diagnostic line before marker");
  const result = {
    taskId: req.task.id,
    status: "ok",
    answer: {
      plan: "Pro",
      autoRenew: true,
      legacyAuditDisabled: true,
      status: "saved",
    },
    actions: [
      { type: "goto", target: req.task.route, durationMs: 7, payload: "loaded" },
      { type: "snapshot", durationMs: 6, payload: '- button "Save" [ref=@e1]', diff: false },
      { type: "click", target: "#save-btn", durationMs: 5, payload: "clicked" },
      { type: "snapshot", durationMs: 2, payload: "[unchanged]", diff: true, unchanged: true },
    ],
    wallMs: 25,
    modelUsage: { model: "new-llm", inputTokens: 1000, cachedInputTokens: 600, outputTokens: 90 },
  };
  console.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(result));
});
`,
      "utf8",
    );

    const configPath = join(tempDir, "bench-config.json");
    const outPath = join(tempDir, "report.json");
    await writeFile(
      configPath,
      JSON.stringify({
        tasks: ["t1_form_settings"],
        repeats: 2,
        tokenizer: "builtin",
        pricing: { name: "cfg-usd", currency: "USD", inputPer1M: 3, cachedInputPer1M: 0.3, outputPer1M: 15 },
        variants: [
          { name: "old-ego-stub", type: "module", path: "./old-stub.mjs" },
          { name: "new-my-ego-stub", type: "cli", command: process.execPath, args: [cliStubPath] },
        ],
      }),
      "utf8",
    );

    const res = await runCli(["--config", configPath, "--out", outPath, "--format", "json"]);
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const report = JSON.parse(res.stdout);
    const saved = JSON.parse(await readFile(outPath, "utf8"));

    assert.equal(report.mode, "external");
    assert.equal(report.variants.length, 2);
    assert.equal(report.variants[0].summary.taskRuns, 2);
    assert.equal(report.variants[0].summary.succeeded, 2);
    assert.equal(report.variants[1].summary.succeeded, 2);
    assert.equal(report.comparison.pairs.length, 1);
    const pair = report.comparison.pairs[0];
    assert.equal(pair.baseline, "old-ego-stub");
    assert.equal(pair.candidate, "new-my-ego-stub");
    assert.ok(pair.payloadBytesDelta < 0);
    assert.ok(pair.payloadTokensDelta < 0);
    assert.equal(pair.modelCostComparable, true);
    assert.ok(pair.modelCostTotalDelta < 0);
    assert.equal(saved.runId, report.runId);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI default-off safety runs offline dry-run with zero browser launches", async () => {
  const res = await runCli(["--format", "json", "--tokenizer", "builtin"]);
  assert.equal(res.code, 0, `stderr=${res.stderr}`);
  const report = JSON.parse(res.stdout);

  assert.equal(report.mode, "dry-run");
  assert.equal(report.browserLaunched, false);
  assert.equal(report.variants.length, 2);
  for (const v of report.variants) {
    assert.equal(v.summary.taskRuns, BUILTIN_TASKS.length);
    assert.equal(v.summary.succeeded, BUILTIN_TASKS.length);
    assert.equal(v.summary.secretLeakCount, 0);
    assert.equal(v.summary.modelCost.source, "unmeasured");
    assert.equal(v.summary.modelCost.costs, null);
  }
  const pair = report.comparison.pairs[0];
  assert.ok(pair.payloadBytesDelta < 0);
  assert.ok(pair.payloadTokensDelta < 0);
  assert.equal(pair.modelCostComparable, false);
  assert.equal(pair.modelCostTotalDelta, null);

  const text = formatReportText(report);
  assert.match(text, /Payload Tokens \(wire footprint, NOT billed LLM cost\)/);
  assert.match(text, /Model Cost \(unmeasured\)/);
});

test("CLI helpers parse variant specs including Windows paths, --help, and --list-tasks", async () => {
  assert.deepEqual(parseVariantSpec("old=module:G:\\ego\\old.mjs"), {
    name: "old",
    type: "module",
    path: "G:\\ego\\old.mjs",
  });
  assert.deepEqual(parseVariantSpec("new=cli:/usr/local/bin/my-runner"), {
    name: "new",
    type: "cli",
    command: "/usr/local/bin/my-runner",
    args: [],
  });
  assert.equal(parseCliArgs(["--estimate-cost-from-payload"]).estimateCostFromPayload, true);

  const helpRes = await runCli(["--help"]);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /OFF BY DEFAULT/i);

  const listRes = await runCli(["--list-tasks"]);
  assert.equal(listRes.code, 0);
  for (const task of BUILTIN_TASKS) {
    assert.ok(listRes.stdout.includes(task.id));
  }
});

test("runEfficiencyBenchmark programmatic comparison handles mock runners with modelUsage", async () => {
  const report = await runEfficiencyBenchmark({
    tokenizerMode: "builtin",
    tasks: BUILTIN_TASKS.slice(0, 2),
    variants: [
      {
        name: "baseline",
        type: "mock",
        runner: createMockRunner({ mode: "full-snapshot", includeModelUsage: true }),
      },
      {
        name: "candidate",
        type: "mock",
        runner: createMockRunner({ mode: "compact-diff", includeModelUsage: true }),
      },
    ],
  });
  const cmp = compareVariants(report.variants);
  assert.equal(cmp.pairs[0].modelCostComparable, true);
  assert.ok(cmp.pairs[0].modelCostTotalDelta < 0);
});

test("review regressions: partial cost, currency mismatch, stdin EPIPE, secret surfaces, full diff baseline, pricing validation", async () => {
  // 1. partial_provided_usage must NOT be marked costComparable
  const partialVariant = (name, measuredCount) => ({
    variant: { name, type: "mock" },
    summary: {
      taskRuns: 2,
      succeeded: 2,
      successRate: 1,
      meanAnswerScore: 1,
      meanActionScore: 1,
      secretLeakCount: 0,
      steps: { total: 4, meanPerTask: 2 },
      reads: { repeatedReadRate: 0, diffCallRatio: 0, diffSavingsRatio: 0 },
      payload: { bytes: 100, payloadTokens: { total: 20 } },
      latency: { taskWall: { p50Ms: 10, p95Ms: 10, p99Ms: 10, maxMs: 10 } },
      modelCost: {
        source: "partial_provided_usage",
        measuredTaskCount: measuredCount,
        totalTaskCount: 2,
        costs: { totalCost: measuredCount * 0.01, currency: "USD" },
      },
    },
  });
  const partialCmp = compareVariants([partialVariant("a", 1), partialVariant("b", 2)]);
  assert.equal(partialCmp.pairs[0].modelCostComparable, false);
  assert.equal(partialCmp.pairs[0].modelCostTotalDelta, null);
  assert.equal(partialCmp.pairs[0].modelCostTotalPct, null);

  // Currency mismatch must NOT be marked costComparable
  const eurVariant = structuredClone(partialVariant("eur", 2));
  eurVariant.summary.modelCost.source = "provided_usage";
  eurVariant.summary.modelCost.costs.currency = "EUR";
  const usdVariant = structuredClone(partialVariant("usd", 2));
  usdVariant.summary.modelCost.source = "provided_usage";
  const curCmp = compareVariants([usdVariant, eurVariant]);
  assert.equal(curCmp.pairs[0].modelCostComparable, false);
  assert.equal(curCmp.pairs[0].modelCostTotalDelta, null);

  // 2. CLI runner exiting early without reading stdin must not throw uncaught EPIPE
  const tempDir = await mkdtemp(join(os.tmpdir(), "my-ego-epipe-test-"));
  try {
    const exitFast = join(tempDir, "exit-fast.mjs");
    await writeFile(exitFast, "process.stderr.write('boom-early'); process.exit(7);\n", "utf8");
    const errReport = await runVariant({
      variant: { name: "early-exit", type: "cli", command: process.execPath, args: [exitFast] },
      tasks: [BUILTIN_TASKS[0]],
      baseUrl: "http://127.0.0.1:1",
      runId: "test-epipe",
      tokenizer: createTokenizer({ mode: "builtin" }),
    });
    assert.equal(errReport.tasks[0].status, "error");
    assert.match(errReport.tasks[0].error, /exited with code 7/);
    assert.match(errReport.tasks[0].error, /boom-early/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  // 3. Secret leak detection covers trace.error, action.error, and action.target
  const settingsTask = BUILTIN_TASKS.find((t) => t.id === "t1_form_settings");
  const baseActions = [
    { type: "goto", target: "/tasks/settings", payload: "ok" },
    { type: "click", target: "#save-btn", payload: "ok" },
  ];
  assert.equal(
    gradeTaskResult(settingsTask, {
      status: "error",
      error: "failed submitting s3cr3t-p@ss-991",
      answer: settingsTask.expectedAnswer,
      actions: baseActions,
    }).security.secretLeaked,
    true,
  );
  assert.equal(
    gradeTaskResult(settingsTask, {
      status: "ok",
      answer: settingsTask.expectedAnswer,
      actions: [
        ...baseActions,
        { type: "fill", target: "input[value='s3cr3t-p@ss-991']", payload: "ok" },
      ],
    }).security.secretLeaked,
    true,
  );
  assert.equal(
    gradeTaskResult(settingsTask, {
      status: "ok",
      answer: settingsTask.expectedAnswer,
      actions: [
        ...baseActions,
        { type: "fill", target: "#other", error: "bad value s3cr3t-p@ss-991", payload: "" },
      ],
    }).security.secretLeaked,
    true,
  );

  // 4. Diff call with full=true updates baseline (0 savings) & skips [diff +A -R] header in node count
  const diffFullTask = {
    id: "diff_full_test",
    title: "Diff full fallback",
    route: "/tasks/queue",
    prompt: "Check.",
    expectedAnswer: "ok",
    expectedActions: [{ type: "goto", target: "/tasks/queue" }],
    secretPatterns: [],
  };
  const fullBody = '- h1 "Page"\n- p "Long line one"\n- p "Long line two"\n- button "Go" [ref=@e1]';
  const diffBody = '[diff +1 -0]\n+ - span "new"';
  const fullDiffReport = await runVariant({
    variant: {
      name: "full-diff-stub",
      type: "module",
      runner: {
        async runTask() {
          return {
            taskId: diffFullTask.id,
            status: "ok",
            answer: "ok",
            wallMs: 10,
            actions: [
              { type: "goto", target: "/tasks/queue", payload: "ok" },
              { type: "snapshot", diff: true, full: true, payload: fullBody },
              { type: "snapshot", diff: true, full: false, payload: diffBody },
            ],
          };
        },
      },
    },
    tasks: [diffFullTask],
    baseUrl: "http://127.0.0.1:1",
    runId: "test-full-diff",
    tokenizer: createTokenizer({ mode: "builtin" }),
  });
  const fullBytes = Buffer.byteLength(fullBody, "utf8");
  const diffBytes = Buffer.byteLength(diffBody, "utf8");
  assert.equal(fullDiffReport.summary.reads.baselineEquivalentBytes, fullBytes * 2);
  assert.equal(fullDiffReport.summary.reads.diffBytes, fullBytes + diffBytes);
  assert.equal(fullDiffReport.summary.reads.diffSavingsBytes, fullBytes - diffBytes);
  assert.equal(fullDiffReport.summary.payload.nodes, 5); // 4 from full + 1 from diff (header skipped)

  // 5. normalizePricing rejects non-finite or negative values
  assert.throws(() => normalizePricing({ inputPer1M: "abc" }), /Invalid pricing\.inputPer1M/);
  assert.throws(() => normalizePricing({ cachedInputPer1M: -0.1 }), /Invalid pricing\.cachedInputPer1M/);
  assert.throws(() => normalizePricing({ outputPer1M: Infinity }), /Invalid pricing\.outputPer1M/);
});
