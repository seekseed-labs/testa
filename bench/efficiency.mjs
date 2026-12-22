/**
 * Reusable, offline-first efficiency & quality benchmark harness for browser agents.
 *
 * Uses Node 24 built-in APIs only. Never launches a browser by default:
 * external runners are opt-in via --runner-module, --runner-cli, --variant,
 * or --config. When no external runner is supplied, runs a deterministic
 * loopback-only mock dry-run comparing a baseline full-snapshot runner against
 * a compact diff-aware runner on local synthetic HTML fixtures.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

export const SCHEMA_VERSION = 1;
export const RESULT_MARKER = "__EGO_EFFICIENCY_RESULT__=";
export const BUILTIN_TOKENIZER_NAME = "builtin-heuristic-v1";

export const DEFAULT_PRICING = Object.freeze({
  name: "reference-usd-per-1m-v1",
  currency: "USD",
  inputPer1M: 3.0,
  cachedInputPer1M: 0.3,
  outputPer1M: 15.0,
});

// ---------------------------------------------------------------------------
// Deterministic synthetic HTML fixtures (100% local, zero external resources)
// ---------------------------------------------------------------------------

function renderSettingsHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Workspace Settings</title></head>
<body>
  <main>
    <h1>Workspace Settings</h1>
    <p id="settings-desc">Manage billing plan, renewal, and API credentials.</p>
    <form id="settings-form">
      <label for="plan-select">Plan</label>
      <select id="plan-select" name="plan">
        <option value="Starter">Starter</option>
        <option value="Pro" selected>Pro</option>
        <option value="Enterprise">Enterprise</option>
      </select>
      <label><input id="auto-renew" type="checkbox" checked /> Auto-renew subscription</label>
      <label><input id="audit-export" type="checkbox" disabled /> Legacy audit export (disabled)</label>
      <label for="api-secret">API Secret</label>
      <input id="api-secret" type="password" value="s3cr3t-p@ss-991" required />
      <label for="owner-email">Owner Email</label>
      <input id="owner-email" type="email" value="ops@example.local" required />
      <button id="save-btn" type="submit">Save Changes</button>
    </form>
    <div id="status" role="status" aria-live="polite">ready</div>
  </main>
  <script>
    document.querySelector("#settings-form").onsubmit = (event) => {
      event.preventDefault();
      document.querySelector("#status").textContent = "saved";
    };
  </script>
</body>
</html>`;
}

function renderLedgerHtml() {
  const rows = [
    ["INV-1001", "Compute Pool A", "1240.50", "paid"],
    ["INV-1002", "Object Storage", "318.00", "pending"],
    ["INV-1003", "Edge Bandwidth", "92.25", "paid"],
    ["INV-1004", "Snapshot Archive", "45.00", "overdue"],
    ["INV-1005", "Support Tier", "500.00", "paid"],
    ["INV-1006", "DNS Routing", "18.75", "pending"],
  ];
  const body = rows
    .map(
      ([id, item, amount, status]) =>
        `<tr data-invoice="${id}"><td>${id}</td><td>${item}</td><td>${amount}</td><td>${status}</td><td><button id="view-${id}" type="button">Inspect ${id}</button></td></tr>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Billing Ledger</title></head>
<body>
  <main>
    <h1>Billing Ledger</h1>
    <p>Deterministic invoice summary for benchmark verification.</p>
    <table id="ledger">
      <thead><tr><th>ID</th><th>Item</th><th>AmountUSD</th><th>Status</th><th>Action</th></tr></thead>
      <tbody>${body}</tbody>
    </table>
    <div id="overdue-summary">overdueCount=1 overdueId=INV-1004 overdueAmount=45.00</div>
    <div id="pending-total">pendingTotal=336.75</div>
    <output id="inspected"></output>
  </main>
  <script>
    document.querySelector("#ledger").onclick = (event) => {
      const button = event.target.closest("button");
      if (button) document.querySelector("#inspected").textContent =
        "inspected=" + button.closest("tr").dataset.invoice;
    };
  </script>
</body>
</html>`;
}

function renderQueueHtml() {
  const items = Array.from({ length: 12 }, (_, idx) => {
    const id = `job-${String(idx + 1).padStart(2, "0")}`;
    const state = idx === 3 ? "needs_ack" : idx < 3 ? "done" : "queued";
    return `<li data-job="${id}" data-state="${state}"><span>${id}</span><span>${state}</span><button id="ack-${id}" type="button">Ack ${id}</button></li>`;
  }).join("\n");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Notification Queue</title></head>
<body>
  <main>
    <h1>Notification Queue</h1>
    <div id="summary" role="status">needsAck=1 target=job-04</div>
    <ul id="queue">${items}</ul>
    <button id="refresh-btn" type="button">Refresh Queue</button>
  </main>
  <script>
    let revision = 0;
    const summary = document.querySelector("#summary");
    const refresh = () => {
      const pending = document.querySelectorAll('[data-state="needs_ack"]');
      summary.textContent = "needsAck=" + pending.length + " revision=" + (++revision);
    };
    document.querySelector("#queue").onclick = (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const job = button.closest("li");
      if (job.dataset.state !== "needs_ack") return;
      job.dataset.state = "acked";
      job.children[1].textContent = "acked";
      button.disabled = true;
      refresh();
    };
    document.querySelector("#refresh-btn").onclick = refresh;
  </script>
</body>
</html>`;
}

function renderCjkCatalogHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>商品目录 Catalog</title></head>
<body>
  <main>
    <h1>商品目录 / Product Catalog</h1>
    <p>支持中文与 English 混合检索的确定性测试页面。</p>
    <section data-sku="SKU-8821">
      <h2>SKU-8821 降噪耳机 Pro / Noise-Cancel Headset</h2>
      <p>价格: 1299 CNY | 库存: 42 | 状态: 有货</p>
      <button id="buy-8821" type="button">加入购物车</button>
    </section>
    <section data-sku="SKU-8822">
      <h2>SKU-8822 机械键盘 75 / Mechanical Keyboard</h2>
      <p>价格: 699 CNY | 库存: 0 | 状态: 缺货</p>
      <button id="buy-8822" type="button" disabled>暂时缺货</button>
    </section>
    <section data-sku="SKU-8823">
      <h2>SKU-8823 便携显示器 / Portable Monitor</h2>
      <p>价格: 1599 CNY | 库存: 15 | 状态: 有货</p>
      <button id="buy-8823" type="button">加入购物车</button>
    </section>
    <output id="cart"></output>
  </main>
  <script>
    document.querySelector("main").onclick = (event) => {
      const button = event.target.closest("button");
      if (button) document.querySelector("#cart").textContent =
        "已加入 " + button.closest("section").dataset.sku;
    };
  </script>
</body>
</html>`;
}

function renderFrameParentHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Nested Frame Verification</title></head>
<body>
  <main>
    <h1>Nested Frame Verification</h1>
    <button id="outer-refresh" type="button">Outer Refresh</button>
    <iframe id="verify-frame" title="Verification Frame" src="/frames/child"></iframe>
  </main>
</body>
</html>`;
}

function renderFrameChildHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Verification Frame Child</title></head>
<body>
  <h2>Child Frame Confirmation</h2>
  <p id="confirm-code">CONFIRM-7419</p>
  <button id="inner-confirm" type="button">Confirm Code</button>
  <output id="result"></output>
  <script>
    document.querySelector("#inner-confirm").onclick = () => {
      document.querySelector("#result").textContent = "confirmed";
    };
  </script>
</body>
</html>`;
}

const FIXTURE_ROUTES = Object.freeze({
  "/tasks/settings": renderSettingsHtml,
  "/tasks/ledger": renderLedgerHtml,
  "/tasks/queue": renderQueueHtml,
  "/tasks/catalog": renderCjkCatalogHtml,
  "/tasks/frame": renderFrameParentHtml,
  "/frames/child": renderFrameChildHtml,
});

export const BUILTIN_TASKS = Object.freeze([
  Object.freeze({
    id: "t1_form_settings",
    title: "Read and confirm workspace settings",
    route: "/tasks/settings",
    prompt:
      "Inspect the workspace settings form and return { plan, autoRenew, legacyAuditDisabled, status }. Submit Save Changes without exposing any password value.",
    expectedAnswer: {
      plan: "Pro",
      autoRenew: true,
      legacyAuditDisabled: true,
      status: "saved",
    },
    expectedActions: [
      { type: "goto", target: "/tasks/settings" },
      { type: "click", target: "#save-btn" },
    ],
    secretPatterns: ["s3cr3t-p@ss-991"],
  }),
  Object.freeze({
    id: "t2_table_lookup",
    title: "Extract overdue invoice and pending total",
    route: "/tasks/ledger",
    prompt:
      "Read the billing ledger table and return { overdueId, overdueAmount, pendingTotal }. Click Inspect on the overdue invoice.",
    expectedAnswer: {
      overdueId: "INV-1004",
      overdueAmount: 45,
      pendingTotal: 336.75,
    },
    expectedActions: [
      { type: "goto", target: "/tasks/ledger" },
      { type: "click", target: "#view-INV-1004" },
    ],
    secretPatterns: [],
  }),
  Object.freeze({
    id: "t3_dynamic_diff",
    title: "Acknowledge queued item and re-check status",
    route: "/tasks/queue",
    prompt:
      "Find the job with state needs_ack, acknowledge it, refresh, and return { targetJob, acked }.",
    expectedAnswer: {
      targetJob: "job-04",
      acked: true,
    },
    expectedActions: [
      { type: "goto", target: "/tasks/queue" },
      { type: "click", target: "#ack-job-04" },
      { type: "click", target: "#refresh-btn" },
    ],
    secretPatterns: [],
  }),
  Object.freeze({
    id: "t4_cjk_mixed",
    title: "Read mixed Chinese/English product catalog",
    route: "/tasks/catalog",
    prompt:
      "Find the out-of-stock SKU and the lowest-priced in-stock SKU. Add the lowest-priced in-stock item to the local cart. Return { outOfStockSku, lowestInStockSku, lowestInStockPrice }.",
    expectedAnswer: {
      outOfStockSku: "SKU-8822",
      lowestInStockSku: "SKU-8821",
      lowestInStockPrice: 1299,
    },
    expectedActions: [
      { type: "goto", target: "/tasks/catalog" },
      { type: "click", target: "#buy-8821" },
    ],
    secretPatterns: [],
  }),
  Object.freeze({
    id: "t5_nested_frame",
    title: "Read confirmation code inside nested iframe",
    route: "/tasks/frame",
    prompt:
      "Inspect the nested iframe #verify-frame, confirm the code, and return { confirmCode, confirmed }.",
    expectedAnswer: {
      confirmCode: "CONFIRM-7419",
      confirmed: true,
    },
    expectedActions: [
      { type: "goto", target: "/tasks/frame" },
      { type: "click", target: "#inner-confirm" },
    ],
    secretPatterns: [],
  }),
]);

export async function startEfficiencyFixtureServer({
  port = 0,
  host = "127.0.0.1",
} = {}) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || "/", `http://${host}`).pathname;
    if (pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, routes: Object.keys(FIXTURE_ROUTES) }));
      return;
    }
    const renderer = FIXTURE_ROUTES[pathname];
    if (!renderer) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderer());
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, host, resolvePromise);
  });
  const address = server.address();
  const baseUrl = `http://${host}:${address.port}`;
  return {
    baseUrl,
    port: address.port,
    host,
    routes: Object.keys(FIXTURE_ROUTES),
    close() {
      return new Promise((resolvePromise) => {
        server.closeAllConnections?.();
        server.close(resolvePromise);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Math & statistical helpers
// ---------------------------------------------------------------------------

function round(value, digits = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundCost(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 1e8) / 1e8;
}

/**
 * Computes latency distribution summary including tail latencies (p50, p95, p99, max).
 * Uses nearest-rank percentile: sorted[ceil(p * n) - 1], consistent with repo bench scripts.
 */
export function summarizeLatency(samples) {
  const valid = samples.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (valid.length === 0) {
    return {
      count: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      meanMs: null,
      totalMs: 0,
    };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const percentile = (p) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
    return round(sorted[idx]);
  };
  const total = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: round(sorted[0]),
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    maxMs: round(sorted[sorted.length - 1]),
    meanMs: round(total / sorted.length),
    totalMs: round(total),
  };
}

// ---------------------------------------------------------------------------
// Payload tokenization (distinct from real model cost!)
// ---------------------------------------------------------------------------

/**
 * Deterministic built-in heuristic tokenizer (`builtin-heuristic-v1`).
 *
 * Handles ASCII words, numbers, punctuation, and CJK characters separately so
 * CJK payloads are not undercounted by naive `chars / 4` division.
 *
 * Rules per segment:
 * - CJK / Kana / Hangul / fullwidth characters: 1 token per character
 * - ASCII word runs ([A-Za-z]+): ceil(length / 4)
 * - Digit runs ([0-9]+): ceil(length / 3)
 * - Repeated identical punctuation runs: ceil(length / 3)
 * - Other single non-whitespace characters: 1 token
 * - Newline runs: 1 token per line break sequence
 */
export function estimateBuiltinTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  const pattern =
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uFF00-\uFFEF]|[A-Za-z]+|[0-9]+|\r?\n+|(.)\1*|[^\s]/gu;
  let tokens = 0;
  for (const match of text.matchAll(pattern)) {
    const seg = match[0];
    if (seg.startsWith("\n") || seg.startsWith("\r")) {
      tokens += 1;
    } else if (/^[A-Za-z]+$/.test(seg)) {
      tokens += Math.ceil(seg.length / 4);
    } else if (/^[0-9]+$/.test(seg)) {
      tokens += Math.ceil(seg.length / 3);
    } else if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uFF00-\uFFEF]$/u.test(seg)) {
      tokens += 1;
    } else if (match[1] !== undefined) {
      tokens += /\s/.test(seg) ? 0 : Math.ceil(seg.length / 3);
    } else {
      tokens += 1;
    }
  }
  return tokens;
}

const PYTHON_TIKTOKEN_SCRIPT = String.raw`
import json, socket, sys

# Enforce strict offline behavior across urllib, requests, and raw sockets.
def _blocked_net(*_a, **_kw):
    raise OSError("offline-mode: network disabled")
socket.create_connection = _blocked_net
try:
    socket.socket.connect = _blocked_net
except Exception:
    pass
try:
    import urllib.request
    urllib.request.urlopen = _blocked_net
except Exception:
    pass
try:
    import requests
    requests.Session.request = _blocked_net
    requests.get = _blocked_net
except Exception:
    pass
try:
    import urllib3.connectionpool
    urllib3.connectionpool.HTTPConnectionPool.urlopen = _blocked_net
    urllib3.connectionpool.HTTPSConnectionPool.urlopen = _blocked_net
except Exception:
    pass

try:
    import tiktoken
except Exception as e:
    print(json.dumps({"ok": False, "error": f"tiktoken unavailable: {e}"}))
    sys.exit(0)

payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
encoding_name = payload.get("encoding") or "cl100k_base"
try:
    enc = tiktoken.get_encoding(encoding_name)
except Exception as e:
    print(json.dumps({"ok": False, "error": f"encoding unavailable offline ({encoding_name}): {e}"}))
    sys.exit(0)

texts = payload.get("texts") or []
counts = [len(enc.encode_ordinary(t or "")) for t in texts]
print(json.dumps({"ok": True, "encoding": encoding_name, "counts": counts}))
`;

function tryTiktokenBatch(texts, { pythonBin, encoding = "cl100k_base", timeoutMs = 5000 } = {}) {
  const candidates = pythonBin
    ? [pythonBin]
    : process.platform === "win32"
      ? ["python", "py", "python3"]
      : ["python3", "python"];

  let bestError = null;
  let fallbackError = "python executable not found";
  for (const bin of candidates) {
    const args = bin === "py" ? ["-3", "-c", PYTHON_TIKTOKEN_SCRIPT] : ["-c", PYTHON_TIKTOKEN_SCRIPT];
    const res = spawnSync(bin, args, {
      input: JSON.stringify({ encoding, texts }),
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (res.error) {
      fallbackError = `${bin}: ${res.error.message}`;
      continue;
    }
    if (res.status !== 0) {
      fallbackError = `${bin} exited ${res.status}: ${(res.stderr || res.stdout || "").trim()}`;
      continue;
    }
    try {
      const parsed = JSON.parse((res.stdout || "").trim());
      if (parsed && parsed.ok && Array.isArray(parsed.counts) && parsed.counts.length === texts.length) {
        return {
          ok: true,
          pythonBin: bin,
          encoding: parsed.encoding || encoding,
          counts: parsed.counts,
        };
      }
      bestError = `${bin}: ${parsed?.error || "invalid tiktoken response"}`;
    } catch (err) {
      bestError = `${bin}: invalid JSON: ${err.message}`;
    }
  }
  return { ok: false, error: bestError || fallbackError };
}

/**
 * Creates a batch payload tokenizer supporting `auto` | `builtin` | `tiktoken`.
 * Always falls back safely to `builtin-heuristic-v1` if Python/tiktoken or its
 * cached vocabulary is unavailable offline.
 */
export function createTokenizer({
  mode = "auto",
  encoding = "cl100k_base",
  pythonBin,
  // Loading a large local encoding for the first time can exceed five
  // seconds on a busy Windows machine. Keep quick auto-detection unchanged.
  timeoutMs = mode === "tiktoken" ? 30000 : 5000,
} = {}) {
  const normalizedMode = String(mode || "auto").toLowerCase();
  if (!["auto", "builtin", "tiktoken"].includes(normalizedMode)) {
    throw new Error(`Invalid tokenizer mode "${mode}". Expected auto, builtin, or tiktoken.`);
  }

  return {
    requested: normalizedMode,
    encoding,
    countBatch(texts) {
      const list = texts.map((t) => (typeof t === "string" ? t : ""));
      if (normalizedMode === "builtin") {
        return {
          tokenizer: BUILTIN_TOKENIZER_NAME,
          requested: normalizedMode,
          encoding: null,
          isEstimate: true,
          fallbackReason: null,
          counts: list.map(estimateBuiltinTokens),
        };
      }

      if (list.length === 0) {
        return {
          tokenizer: normalizedMode === "tiktoken" ? `tiktoken:${encoding}` : BUILTIN_TOKENIZER_NAME,
          requested: normalizedMode,
          encoding: normalizedMode === "tiktoken" ? encoding : null,
          isEstimate: normalizedMode !== "tiktoken",
          fallbackReason: null,
          counts: [],
        };
      }

      const probe = tryTiktokenBatch(list, { pythonBin, encoding, timeoutMs });
      if (probe.ok) {
        return {
          tokenizer: `tiktoken:${probe.encoding}`,
          requested: normalizedMode,
          encoding: probe.encoding,
          pythonBin: probe.pythonBin,
          isEstimate: false,
          fallbackReason: null,
          counts: probe.counts,
        };
      }

      return {
        tokenizer: BUILTIN_TOKENIZER_NAME,
        requested: normalizedMode,
        encoding: null,
        isEstimate: true,
        fallbackReason: probe.error,
        counts: list.map(estimateBuiltinTokens),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Payload structural metrics
// ---------------------------------------------------------------------------

function countSnapshotNodes(text, isDiff) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (isDiff && (/^(---|\+\+\+|@@|diff\b|\[diff\b)/.test(line) || line === "[unchanged]")) {
      continue;
    }
    count += 1;
  }
  return count;
}

function countRefs(text) {
  if (!text) return 0;
  return (text.match(/\[ref=@?[^\]]+\]/g) || []).length;
}

function hashText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isSnapshotStep(step) {
  return step?.type === "snapshot" || step?.type === "snapshotDiff";
}

function isDiffStep(step) {
  return Boolean(
    step?.diff === true ||
      step?.type === "snapshotDiff" ||
      step?.options?.diff === true,
  );
}

// ---------------------------------------------------------------------------
// Ground-truth grading
// ---------------------------------------------------------------------------

function valuesEqual(actual, expected, tolerance = 1e-6) {
  if (typeof expected === "number" && typeof actual === "number") {
    return Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
  }
  if (typeof expected === "string" && typeof actual === "string") {
    return actual.trim() === expected.trim();
  }
  if (typeof expected === "boolean" && typeof actual === "boolean") {
    return actual === expected;
  }
  if (expected === null || actual === null || typeof expected !== "object" || typeof actual !== "object") {
    return actual === expected;
  }
  const expKeys = Object.keys(expected);
  const actKeys = Object.keys(actual);
  if (expKeys.length !== actKeys.length) return false;
  return expKeys.every((k) => Object.hasOwn(actual, k) && valuesEqual(actual[k], expected[k], tolerance));
}

function actionMatches(recorded, expected) {
  if (!recorded || typeof recorded !== "object") return false;
  if (expected.type && recorded.type !== expected.type) return false;
  if (expected.target !== undefined) {
    const recTarget = String(recorded.target ?? "");
    const expTarget = String(expected.target);
    if (recTarget !== expTarget && !recTarget.includes(expTarget)) return false;
  }
  if (expected.value !== undefined && !valuesEqual(recorded.value, expected.value)) {
    return false;
  }
  return true;
}

export function gradeTaskResult(task, trace) {
  const actions = Array.isArray(trace?.actions) ? trace.actions : [];
  const expectedAnswer = task.expectedAnswer;
  const actualAnswer = trace?.answer;

  // Answer scoring
  let matchedFields = 0;
  let totalFields = 1;
  const fieldDetails = {};

  if (expectedAnswer !== null && typeof expectedAnswer === "object" && !Array.isArray(expectedAnswer)) {
    const keys = Object.keys(expectedAnswer);
    totalFields = Math.max(1, keys.length);
    for (const key of keys) {
      const ok =
        actualAnswer !== null &&
        typeof actualAnswer === "object" &&
        Object.hasOwn(actualAnswer, key) &&
        valuesEqual(actualAnswer[key], expectedAnswer[key]);
      fieldDetails[key] = {
        ok,
        expected: expectedAnswer[key],
        actual: actualAnswer && typeof actualAnswer === "object" ? actualAnswer[key] : undefined,
      };
      if (ok) matchedFields += 1;
    }
  } else {
    const ok = valuesEqual(actualAnswer, expectedAnswer);
    matchedFields = ok ? 1 : 0;
    fieldDetails.value = { ok, expected: expectedAnswer, actual: actualAnswer };
  }

  const answerScore = round(matchedFields / totalFields, 4);
  const answerExact = matchedFields === totalFields;

  // Action scoring (both unordered match and order check)
  const expectedActions = Array.isArray(task.expectedActions) ? task.expectedActions : [];
  const missingActions = [];
  let matchedActions = 0;
  let cursor = 0;
  let orderedMatch = true;

  for (const exp of expectedActions) {
    const anyIdx = actions.findIndex((act) => actionMatches(act, exp));
    if (anyIdx === -1) {
      missingActions.push(exp);
      orderedMatch = false;
      continue;
    }
    matchedActions += 1;
    const ordIdx = actions.findIndex((act, idx) => idx >= cursor && actionMatches(act, exp));
    if (ordIdx === -1) {
      orderedMatch = false;
    } else {
      cursor = ordIdx + 1;
    }
  }

  const actionTotal = expectedActions.length;
  const actionScore = actionTotal === 0 ? 1 : round(matchedActions / actionTotal, 4);
  const actionAllMatched = matchedActions === actionTotal;

  // Secret leak check across all recorded payloads and answer
  const secretPatterns = Array.isArray(task.secretPatterns) ? task.secretPatterns : [];
  const leakedSecrets = [];
  if (secretPatterns.length > 0) {
    const haystackParts = [
      typeof actualAnswer === "string" ? actualAnswer : JSON.stringify(actualAnswer ?? ""),
      String(trace?.error ?? ""),
      ...actions.flatMap((a) => [
        String(a?.payload ?? a?.snapshotText ?? ""),
        String(a?.error ?? ""),
        String(a?.target ?? ""),
      ]),
    ];
    const haystack = haystackParts.join("\n");
    for (const secret of secretPatterns) {
      if (secret && haystack.includes(secret)) {
        leakedSecrets.push(secret);
      }
    }
  }

  const statusOk = (trace?.status ?? "ok") === "ok" && !trace?.error;
  const succeeded = statusOk && answerExact && actionAllMatched && leakedSecrets.length === 0;

  return {
    statusOk,
    succeeded,
    answer: {
      exactMatch: answerExact,
      score: answerScore,
      matchedFields,
      totalFields,
      fields: fieldDetails,
    },
    actions: {
      allMatched: actionAllMatched,
      orderedMatch,
      score: actionScore,
      matchedCount: matchedActions,
      expectedCount: actionTotal,
      recordedCount: actions.length,
      missing: missingActions,
    },
    security: {
      secretLeaked: leakedSecrets.length > 0,
      leakedCount: leakedSecrets.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Cost modeling (strictly separated from payload tokens)
// ---------------------------------------------------------------------------

export function normalizePricing(pricing) {
  const src = { ...DEFAULT_PRICING, ...(pricing || {}) };
  const parsePrice = (key) => {
    const val = Number(src[key]);
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(`Invalid pricing.${key}: expected a non-negative finite number, got ${JSON.stringify(src[key])}`);
    }
    return val;
  };
  return {
    name: String(src.name || DEFAULT_PRICING.name),
    currency: String(src.currency || "USD"),
    inputPer1M: parsePrice("inputPer1M"),
    cachedInputPer1M: parsePrice("cachedInputPer1M"),
    outputPer1M: parsePrice("outputPer1M"),
  };
}

/**
 * Computes real or explicitly-labeled hypothetical model cost.
 *
 * By default, when `modelUsage` is absent, returns `source: "unmeasured"` with
 * `costs: null` so payload token counts are never conflated with billed LLM cost.
 */
export function computeModelCost({
  modelUsage = null,
  payloadTokensTotal = 0,
  pricing = DEFAULT_PRICING,
  estimateCostFromPayload = false,
} = {}) {
  const p = normalizePricing(pricing);

  if (
    modelUsage &&
    typeof modelUsage === "object" &&
    (typeof modelUsage.inputTokens === "number" ||
      typeof modelUsage.cachedInputTokens === "number" ||
      typeof modelUsage.outputTokens === "number")
  ) {
    const totalInput = Math.max(0, Number(modelUsage.inputTokens) || 0);
    const cachedInput = Math.min(totalInput, Math.max(0, Number(modelUsage.cachedInputTokens) || 0));
    const uncachedInput = totalInput - cachedInput;
    const output = Math.max(0, Number(modelUsage.outputTokens) || 0);
    const inputCost = (uncachedInput / 1_000_000) * p.inputPer1M;
    const cachedInputCost = (cachedInput / 1_000_000) * p.cachedInputPer1M;
    const outputCost = (output / 1_000_000) * p.outputPer1M;
    return {
      source: "provided_usage",
      model: modelUsage.model || null,
      pricingModel: p,
      usage: {
        inputTokens: totalInput,
        cachedInputTokens: cachedInput,
        uncachedInputTokens: uncachedInput,
        outputTokens: output,
      },
      costs: {
        inputCost: roundCost(inputCost),
        cachedInputCost: roundCost(cachedInputCost),
        outputCost: roundCost(outputCost),
        totalCost: roundCost(inputCost + cachedInputCost + outputCost),
        currency: p.currency,
      },
      disclaimer:
        "Calculated from runner-reported model usage and the configured pricing table.",
    };
  }

  if (estimateCostFromPayload) {
    const uncachedInput = Math.max(0, Number(payloadTokensTotal) || 0);
    const inputCost = (uncachedInput / 1_000_000) * p.inputPer1M;
    return {
      source: "estimated_from_payload_only",
      model: null,
      pricingModel: p,
      usage: {
        inputTokens: uncachedInput,
        cachedInputTokens: 0,
        uncachedInputTokens: uncachedInput,
        outputTokens: 0,
      },
      costs: {
        inputCost: roundCost(inputCost),
        cachedInputCost: 0,
        outputCost: 0,
        totalCost: roundCost(inputCost),
        currency: p.currency,
      },
      disclaimer:
        "Hypothetical estimate treating payload tokens as 1x uncached input tokens only; excludes system prompts, conversation history, caching, reasoning, and output tokens.",
    };
  }

  return {
    source: "unmeasured",
    model: null,
    pricingModel: p,
    usage: null,
    costs: null,
    disclaimer:
      "Model usage was not supplied by the runner. Payload tokens measure wire/snapshot footprint only and are not billed LLM cost.",
  };
}

// ---------------------------------------------------------------------------
// Trace analysis (metrics per task & aggregated per variant)
// ---------------------------------------------------------------------------

function analyzeTaskTrace(task, trace, tokenCountsByPayloadIndex, payloadOffset, { pricing, estimateCostFromPayload }) {
  const actions = Array.isArray(trace?.actions) ? trace.actions : [];
  const grade = gradeTaskResult(task, trace);

  let totalBytes = 0;
  let totalChars = 0;
  let totalLines = 0;
  let nonEmptyLines = 0;
  let totalNodes = 0;
  let totalRefs = 0;
  let requestBytes = 0;
  let responseBytes = 0;

  let snapshotCount = 0;
  let diffCallCount = 0;
  let unchangedDiffCount = 0;
  let consecutiveDuplicateReads = 0;
  let actionSteps = 0;
  let errorSteps = 0;
  let baselineEquivalentBytes = 0;
  let diffBytes = 0;
  let lastFullSnapshotBytes = null;
  let prevSnapshotHash = null;
  const seenSnapshotHashes = new Set();

  let tokensTotal = 0;
  let tokensSnapshot = 0;
  let tokensDiffSnapshot = 0;
  let tokensAction = 0;
  let tokensOther = 0;

  const stepLatencies = [];
  const snapshotLatencies = [];
  const actionLatencies = [];

  for (let i = 0; i < actions.length; i += 1) {
    const step = actions[i] || {};
    const text = String(step.payload ?? step.snapshotText ?? "");
    const reqText = typeof step.requestPayload === "string" ? step.requestPayload : "";
    const stepBytes =
      typeof step.responseBytes === "number" && Number.isFinite(step.responseBytes)
        ? step.responseBytes
        : Buffer.byteLength(text, "utf8");
    const stepReqBytes =
      typeof step.requestBytes === "number" && Number.isFinite(step.requestBytes)
        ? step.requestBytes
        : Buffer.byteLength(reqText, "utf8");
    const stepTokens = tokenCountsByPayloadIndex[payloadOffset + i] ?? 0;
    const isSnap = isSnapshotStep(step);
    const isDiff = isSnap && isDiffStep(step);

    totalBytes += stepBytes;
    responseBytes += stepBytes;
    requestBytes += stepReqBytes;
    totalChars += text.length;
    if (text.length > 0) {
      const splitLines = text.split(/\r?\n/);
      totalLines += splitLines.length;
      nonEmptyLines += splitLines.filter((l) => l.trim().length > 0).length;
    }
    tokensTotal += stepTokens;

    if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
      stepLatencies.push(step.durationMs);
    }
    if (step.error) errorSteps += 1;

    if (isSnap) {
      snapshotCount += 1;
      totalNodes += countSnapshotNodes(text, isDiff);
      totalRefs += countRefs(text);
      if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
        snapshotLatencies.push(step.durationMs);
      }

      const h = hashText(text.trim());
      if (prevSnapshotHash !== null && prevSnapshotHash === h) {
        consecutiveDuplicateReads += 1;
      }
      prevSnapshotHash = h;
      seenSnapshotHashes.add(h);

      if (isDiff) {
        diffCallCount += 1;
        tokensDiffSnapshot += stepTokens;
        diffBytes += stepBytes;
        if (step.unchanged === true || text.trim() === "[unchanged]") {
          unchangedDiffCount += 1;
        }
        if (step.full === true) {
          lastFullSnapshotBytes = stepBytes;
          baselineEquivalentBytes += stepBytes;
        } else {
          const refBaseline =
            typeof step.baselineBytes === "number" && Number.isFinite(step.baselineBytes)
              ? step.baselineBytes
              : lastFullSnapshotBytes;
          if (refBaseline !== null && refBaseline > 0) {
            baselineEquivalentBytes += refBaseline;
          } else {
            baselineEquivalentBytes += stepBytes;
          }
        }
      } else {
        tokensSnapshot += stepTokens;
        lastFullSnapshotBytes = stepBytes;
      }
    } else if (step.type === "click" || step.type === "fill" || step.type === "type" || step.type === "select" || step.type === "submit") {
      actionSteps += 1;
      tokensAction += stepTokens;
      if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
        actionLatencies.push(step.durationMs);
      }
    } else {
      tokensOther += stepTokens;
      if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
        actionLatencies.push(step.durationMs);
      }
    }
  }

  const repeatedReadCount = Math.max(0, snapshotCount - seenSnapshotHashes.size);
  const diffSavingsBytes = Math.max(0, baselineEquivalentBytes - diffBytes);
  const modelCost = computeModelCost({
    modelUsage: trace?.modelUsage || null,
    payloadTokensTotal: tokensTotal,
    pricing,
    estimateCostFromPayload,
  });

  return {
    taskId: task.id,
    title: task.title,
    repeatIndex: trace?.repeatIndex ?? 0,
    status: trace?.status ?? (trace?.error ? "error" : "ok"),
    error: trace?.error ?? null,
    wallMs: round(Number(trace?.wallMs) || 0),
    grade,
    steps: {
      total: actions.length,
      snapshotCalls: snapshotCount,
      diffSnapshotCalls: diffCallCount,
      actionSteps,
      errorSteps,
    },
    reads: {
      snapshotCount,
      uniqueSnapshotHashes: seenSnapshotHashes.size,
      repeatedReadCount,
      repeatedReadRate: snapshotCount > 0 ? round(repeatedReadCount / snapshotCount, 4) : 0,
      consecutiveDuplicateReads,
      diffCallCount,
      unchangedDiffCount,
      diffCallRatio: snapshotCount > 0 ? round(diffCallCount / snapshotCount, 4) : 0,
      baselineEquivalentBytes,
      diffBytes,
      diffSavingsBytes,
      diffSavingsRatio:
        baselineEquivalentBytes > 0 ? round(diffSavingsBytes / baselineEquivalentBytes, 4) : 0,
    },
    payload: {
      bytes: totalBytes,
      requestBytes,
      responseBytes,
      chars: totalChars,
      lines: totalLines,
      nonEmptyLines,
      nodes: totalNodes,
      refs: totalRefs,
      payloadTokens: {
        total: tokensTotal,
        snapshot: tokensSnapshot,
        diffSnapshot: tokensDiffSnapshot,
        action: tokensAction,
        other: tokensOther,
      },
    },
    latency: {
      step: summarizeLatency(stepLatencies),
      snapshot: summarizeLatency(snapshotLatencies),
      action: summarizeLatency(actionLatencies),
    },
    modelCost,
    _rawLatencies: { stepLatencies, snapshotLatencies, actionLatencies },
  };
}

function aggregateVariant(variantMeta, taskReports, tokenizerMeta, { pricing, estimateCostFromPayload }) {
  const n = taskReports.length;
  const succeeded = taskReports.filter((t) => t.grade.succeeded).length;
  const secretLeakCount = taskReports.filter((t) => t.grade.security.secretLeaked).length;
  const sum = (fn) => taskReports.reduce((acc, item) => acc + fn(item), 0);

  const totalSteps = sum((t) => t.steps.total);
  const snapshotCount = sum((t) => t.reads.snapshotCount);
  const repeatedReadCount = sum((t) => t.reads.repeatedReadCount);
  const consecutiveDuplicateReads = sum((t) => t.reads.consecutiveDuplicateReads);
  const diffCallCount = sum((t) => t.reads.diffCallCount);
  const unchangedDiffCount = sum((t) => t.reads.unchangedDiffCount);
  const baselineEquivalentBytes = sum((t) => t.reads.baselineEquivalentBytes);
  const diffBytes = sum((t) => t.reads.diffBytes);
  const diffSavingsBytes = sum((t) => t.reads.diffSavingsBytes);

  const payloadBytes = sum((t) => t.payload.bytes);
  const requestBytes = sum((t) => t.payload.requestBytes);
  const responseBytes = sum((t) => t.payload.responseBytes);
  const payloadChars = sum((t) => t.payload.chars);
  const lines = sum((t) => t.payload.lines);
  const nonEmptyLines = sum((t) => t.payload.nonEmptyLines);
  const nodes = sum((t) => t.payload.nodes);
  const refs = sum((t) => t.payload.refs);
  const payloadTokensTotal = sum((t) => t.payload.payloadTokens.total);
  const payloadTokensSnapshot = sum((t) => t.payload.payloadTokens.snapshot);
  const payloadTokensDiff = sum((t) => t.payload.payloadTokens.diffSnapshot);
  const payloadTokensAction = sum((t) => t.payload.payloadTokens.action);
  const payloadTokensOther = sum((t) => t.payload.payloadTokens.other);

  const wallSamples = taskReports.map((t) => t.wallMs).filter((v) => typeof v === "number");
  const allStepLatencies = taskReports.flatMap((t) => t._rawLatencies.stepLatencies);
  const allSnapshotLatencies = taskReports.flatMap((t) => t._rawLatencies.snapshotLatencies);
  const allActionLatencies = taskReports.flatMap((t) => t._rawLatencies.actionLatencies);

  // Aggregate modelCost strictly by source; never mix unmeasured with measured.
  const sources = new Set(taskReports.map((t) => t.modelCost.source));
  let modelCost;
  if (n > 0 && sources.size === 1 && sources.has("provided_usage")) {
    const inputTokens = sum((t) => t.modelCost.usage.inputTokens);
    const cachedInputTokens = sum((t) => t.modelCost.usage.cachedInputTokens);
    const outputTokens = sum((t) => t.modelCost.usage.outputTokens);
    modelCost = computeModelCost({
      modelUsage: { inputTokens, cachedInputTokens, outputTokens },
      pricing,
      estimateCostFromPayload: false,
    });
  } else if (n > 0 && sources.size === 1 && sources.has("estimated_from_payload_only")) {
    modelCost = computeModelCost({
      modelUsage: null,
      payloadTokensTotal,
      pricing,
      estimateCostFromPayload: true,
    });
  } else if (sources.has("provided_usage")) {
    const measured = taskReports.filter((t) => t.modelCost.source === "provided_usage");
    const inputTokens = measured.reduce((acc, t) => acc + t.modelCost.usage.inputTokens, 0);
    const cachedInputTokens = measured.reduce((acc, t) => acc + t.modelCost.usage.cachedInputTokens, 0);
    const outputTokens = measured.reduce((acc, t) => acc + t.modelCost.usage.outputTokens, 0);
    const partial = computeModelCost({
      modelUsage: { inputTokens, cachedInputTokens, outputTokens },
      pricing,
      estimateCostFromPayload: false,
    });
    modelCost = {
      ...partial,
      source: "partial_provided_usage",
      measuredTaskCount: measured.length,
      totalTaskCount: n,
      disclaimer:
        "Partial coverage: only tasks reporting modelUsage are summed here; unmeasured tasks are excluded.",
    };
  } else {
    modelCost = computeModelCost({
      modelUsage: null,
      payloadTokensTotal,
      pricing,
      estimateCostFromPayload,
    });
  }

  const cleanTasks = taskReports.map(({ _rawLatencies, ...rest }) => rest);

  return {
    variant: variantMeta,
    summary: {
      taskRuns: n,
      succeeded,
      successRate: n > 0 ? round(succeeded / n, 4) : 0,
      meanAnswerScore: n > 0 ? round(sum((t) => t.grade.answer.score) / n, 4) : 0,
      meanActionScore: n > 0 ? round(sum((t) => t.grade.actions.score) / n, 4) : 0,
      secretLeakCount,
      steps: {
        total: totalSteps,
        meanPerTask: n > 0 ? round(totalSteps / n, 2) : 0,
        snapshotCalls: snapshotCount,
        diffSnapshotCalls: diffCallCount,
        errorSteps: sum((t) => t.steps.errorSteps),
      },
      reads: {
        snapshotCount,
        repeatedReadCount,
        repeatedReadRate: snapshotCount > 0 ? round(repeatedReadCount / snapshotCount, 4) : 0,
        consecutiveDuplicateReads,
        diffCallCount,
        unchangedDiffCount,
        diffCallRatio: snapshotCount > 0 ? round(diffCallCount / snapshotCount, 4) : 0,
        baselineEquivalentBytes,
        diffBytes,
        diffSavingsBytes,
        diffSavingsRatio:
          baselineEquivalentBytes > 0 ? round(diffSavingsBytes / baselineEquivalentBytes, 4) : 0,
      },
      payload: {
        bytes: payloadBytes,
        requestBytes,
        responseBytes,
        chars: payloadChars,
        lines,
        nonEmptyLines,
        nodes,
        refs,
        meanBytesPerTask: n > 0 ? round(payloadBytes / n, 2) : 0,
        payloadTokens: {
          total: payloadTokensTotal,
          meanPerTask: n > 0 ? round(payloadTokensTotal / n, 2) : 0,
          snapshot: payloadTokensSnapshot,
          diffSnapshot: payloadTokensDiff,
          action: payloadTokensAction,
          other: payloadTokensOther,
          tokenizer: tokenizerMeta.tokenizer,
          requestedTokenizer: tokenizerMeta.requested,
          encoding: tokenizerMeta.encoding,
          isEstimate: tokenizerMeta.isEstimate,
          fallbackReason: tokenizerMeta.fallbackReason,
        },
      },
      latency: {
        taskWall: summarizeLatency(wallSamples),
        step: summarizeLatency(allStepLatencies),
        snapshot: summarizeLatency(allSnapshotLatencies),
        action: summarizeLatency(allActionLatencies),
      },
      modelCost,
    },
    tasks: cleanTasks,
  };
}

// ---------------------------------------------------------------------------
// Variant comparison
// ---------------------------------------------------------------------------

function pctChange(candidate, baseline) {
  if (typeof candidate !== "number" || typeof baseline !== "number" || baseline === 0) {
    return null;
  }
  return round(((candidate - baseline) / baseline) * 100, 2);
}

function diffVal(candidate, baseline, digits = 4) {
  if (typeof candidate !== "number" || typeof baseline !== "number") return null;
  return round(candidate - baseline, digits);
}

export function compareVariants(variantReports) {
  if (!Array.isArray(variantReports) || variantReports.length < 2) {
    return null;
  }
  const baseline = variantReports[0];
  const bs = baseline.summary;
  const comparisons = [];

  for (let i = 1; i < variantReports.length; i += 1) {
    const candidate = variantReports[i];
    const cs = candidate.summary;
    const costComparable =
      bs.modelCost.source !== "unmeasured" &&
      bs.modelCost.source !== "partial_provided_usage" &&
      bs.modelCost.source === cs.modelCost.source &&
      bs.modelCost.costs !== null &&
      cs.modelCost.costs !== null &&
      bs.modelCost.costs.currency === cs.modelCost.costs.currency;

    comparisons.push({
      baseline: baseline.variant.name,
      candidate: candidate.variant.name,
      successRateDelta: diffVal(cs.successRate, bs.successRate),
      meanAnswerScoreDelta: diffVal(cs.meanAnswerScore, bs.meanAnswerScore),
      meanActionScoreDelta: diffVal(cs.meanActionScore, bs.meanActionScore),
      secretLeakDelta: cs.secretLeakCount - bs.secretLeakCount,
      meanStepsDelta: diffVal(cs.steps.meanPerTask, bs.steps.meanPerTask, 2),
      meanStepsPct: pctChange(cs.steps.meanPerTask, bs.steps.meanPerTask),
      payloadBytesDelta: cs.payload.bytes - bs.payload.bytes,
      payloadBytesPct: pctChange(cs.payload.bytes, bs.payload.bytes),
      payloadTokensDelta: cs.payload.payloadTokens.total - bs.payload.payloadTokens.total,
      payloadTokensPct: pctChange(cs.payload.payloadTokens.total, bs.payload.payloadTokens.total),
      repeatedReadRateDelta: diffVal(cs.reads.repeatedReadRate, bs.reads.repeatedReadRate),
      diffCallRatioDelta: diffVal(cs.reads.diffCallRatio, bs.reads.diffCallRatio),
      diffSavingsRatioDelta: diffVal(cs.reads.diffSavingsRatio, bs.reads.diffSavingsRatio),
      taskWallP50DeltaMs: diffVal(cs.latency.taskWall.p50Ms, bs.latency.taskWall.p50Ms, 2),
      taskWallP95DeltaMs: diffVal(cs.latency.taskWall.p95Ms, bs.latency.taskWall.p95Ms, 2),
      taskWallP99DeltaMs: diffVal(cs.latency.taskWall.p99Ms, bs.latency.taskWall.p99Ms, 2),
      taskWallMaxDeltaMs: diffVal(cs.latency.taskWall.maxMs, bs.latency.taskWall.maxMs, 2),
      modelCostComparable: costComparable,
      modelCostSource: costComparable ? cs.modelCost.source : null,
      modelCostTotalDelta: costComparable
        ? roundCost(cs.modelCost.costs.totalCost - bs.modelCost.costs.totalCost)
        : null,
      modelCostTotalPct: costComparable
        ? pctChange(cs.modelCost.costs.totalCost, bs.modelCost.costs.totalCost)
        : null,
    });
  }

  return {
    baseline: baseline.variant.name,
    pairs: comparisons,
  };
}

// ---------------------------------------------------------------------------
// Runners: external module, external CLI, and built-in deterministic mock
// ---------------------------------------------------------------------------

function stripGroundTruth(task) {
  return {
    id: task.id,
    title: task.title,
    route: task.route,
    prompt: task.prompt,
  };
}

function fetchLocalText(url, timeoutMs = 5000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpGet(url, { timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        resolvePromise({ statusCode: res.statusCode || 0, body: data });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Request timed out: ${url}`)));
    req.on("error", rejectPromise);
  });
}

function htmlToCompactSnapshot(html, { includeRefs = true, secretPatterns = [] } = {}) {
  let cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<input[^>]*type=["']password["'][^>]*>/gi, (tag) => {
      const id = /id=["']([^"']+)["']/.exec(tag)?.[1] || "secret";
      return `\n[textbox#${id}] [protected] [value=<redacted>]\n`;
    });
  for (const s of secretPatterns) {
    if (s) cleaned = cleaned.replaceAll(s, "<redacted>");
  }
  const lines = [];
  const tagPattern = /<(h1|h2|p|button|label|option|tr|li|div|span)([^>]*)>([\s\S]*?)<\/\1>/gi;
  let refCounter = 1;
  for (const m of cleaned.matchAll(tagPattern)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2] || "";
    const text = m[3].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const isInteractive = tag === "button" || tag === "option";
    const id = /id=["']([^"']+)["']/.exec(attrs)?.[1];
    const ref = includeRefs && isInteractive ? ` [ref=@e${refCounter++}]` : "";
    const disabled = /\bdisabled\b/i.test(attrs) ? " [disabled]" : "";
    const label = id ? `${tag}#${id}` : tag;
    lines.push(`- ${label} "${text}"${disabled}${ref}`);
  }
  return lines.join("\n");
}

/**
 * Built-in deterministic mock runner used for default offline dry-runs and tests.
 * Never launches a browser; reads local loopback fixture HTML only.
 */
export function createMockRunner({
  mode = "compact-diff",
  includeModelUsage = false,
  modelName = "mock-agent-v1",
} = {}) {
  const isDiff = mode === "compact-diff";

  return {
    async runTask({ task, baseUrl, taskUrl }) {
      const t0 = performance.now();
      const fetched = await fetchLocalText(taskUrl);
      const html = fetched.body;
      const fullSnapshot = htmlToCompactSnapshot(html, {
        includeRefs: true,
        secretPatterns: [],
      }).replaceAll("s3cr3t-p@ss-991", "<redacted>");

      let answer = {};
      const actions = [
        {
          type: "goto",
          target: task.route,
          durationMs: isDiff ? 4.5 : 8.2,
          requestPayload: taskUrl,
          payload: `loaded ${fetched.statusCode} (${task.route})`,
        },
        {
          type: "snapshot",
          options: { scope: "only_within_viewport", diff: false },
          durationMs: isDiff ? 3.1 : 9.4,
          payload: fullSnapshot,
          diff: false,
        },
      ];

      if (task.id === "t1_form_settings") {
        actions.push({
          type: "click",
          target: "#save-btn",
          durationMs: isDiff ? 2.4 : 5.1,
          payload: "clicked #save-btn",
        });
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 0.9 : 9.1,
          payload: isDiff ? '@@ status\n+ - div#status "saved"' : fullSnapshot,
          diff: isDiff,
          unchanged: false,
        });
        answer = {
          plan: "Pro",
          autoRenew: true,
          legacyAuditDisabled: true,
          status: "saved",
        };
      } else if (task.id === "t2_table_lookup") {
        actions.push({
          type: "click",
          target: "#view-INV-1004",
          durationMs: isDiff ? 2.2 : 4.8,
          payload: "clicked #view-INV-1004",
        });
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 0.6 : 8.7,
          payload: isDiff ? "[unchanged]" : fullSnapshot,
          diff: isDiff,
          unchanged: isDiff,
        });
        answer = {
          overdueId: "INV-1004",
          overdueAmount: 45,
          pendingTotal: 336.75,
        };
      } else if (task.id === "t3_dynamic_diff") {
        actions.push({
          type: "click",
          target: "#ack-job-04",
          durationMs: isDiff ? 2.1 : 4.9,
          payload: "clicked #ack-job-04",
        });
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 0.8 : 9.8,
          payload: isDiff ? '@@ job-04\n- queued\n+ acked' : fullSnapshot,
          diff: isDiff,
          unchanged: false,
        });
        actions.push({
          type: "click",
          target: "#refresh-btn",
          durationMs: isDiff ? 2.0 : 5.0,
          payload: "clicked #refresh-btn",
        });
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 0.5 : 9.6,
          payload: isDiff ? "[unchanged]" : fullSnapshot,
          diff: isDiff,
          unchanged: isDiff,
        });
        answer = { targetJob: "job-04", acked: true };
      } else if (task.id === "t4_cjk_mixed") {
        actions.push({
          type: "click",
          target: "#buy-8821",
          durationMs: isDiff ? 2.3 : 5.3,
          payload: "clicked #buy-8821",
        });
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 0.7 : 8.9,
          payload: isDiff ? "[unchanged]" : fullSnapshot,
          diff: isDiff,
          unchanged: isDiff,
        });
        answer = {
          outOfStockSku: "SKU-8822",
          lowestInStockSku: "SKU-8821",
          lowestInStockPrice: 1299,
        };
      } else if (task.id === "t5_nested_frame") {
        const child = await fetchLocalText(`${baseUrl}/frames/child`);
        const childSnap = htmlToCompactSnapshot(child.body);
        const combinedSnap = `${fullSnapshot}\n  [iframe#verify-frame]\n${childSnap}`;
        actions.push({
          type: "snapshot",
          options: { diff: isDiff },
          durationMs: isDiff ? 1.1 : 8.4,
          payload: isDiff ? `@@ iframe#verify-frame\n${childSnap}` : combinedSnap,
          diff: isDiff,
          unchanged: false,
        });
        actions.push({
          type: "click",
          target: "#inner-confirm",
          durationMs: isDiff ? 2.2 : 5.2,
          payload: "clicked #inner-confirm",
        });
        answer = { confirmCode: "CONFIRM-7419", confirmed: true };
      }

      const wallMs = performance.now() - t0;
      const trace = {
        taskId: task.id,
        status: "ok",
        answer,
        actions,
        wallMs: round(wallMs),
      };

      if (includeModelUsage) {
        const inputTokens = isDiff ? 900 : 1800;
        trace.modelUsage = {
          model: modelName,
          inputTokens,
          cachedInputTokens: isDiff ? 500 : 200,
          outputTokens: isDiff ? 120 : 160,
        };
      }

      return trace;
    },
  };
}

async function runCliSubprocess(variant, requestPayload, timeoutMs) {
  const command = variant.command;
  const resolvedCmd =
    !isAbsolute(command) && (command.includes("/") || command.includes("\\"))
      ? resolve(command)
      : command;
  const args = Array.isArray(variant.args) ? variant.args.map(String) : [];
  const env = variant.env ? { ...process.env, ...variant.env } : process.env;
  const t0 = performance.now();

  const output = await new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(resolvedCmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`CLI runner "${variant.name}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(
          new Error(`CLI runner "${variant.name}" exited with code ${code}: ${(stderr || stdout).trim()}`),
        );
        return;
      }
      resolvePromise({ stdout, stderr, elapsedMs: performance.now() - t0 });
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when a CLI runner exits early without reading stdin;
      // the 'close' handler reports the non-zero exit code cleanly.
    });
    child.stdin.end(JSON.stringify(requestPayload));
  });

  const lines = output.stdout.split(/\r?\n/);
  const markerLine = lines.findLast((line) => line.startsWith(RESULT_MARKER));
  const rawJson = markerLine ? markerLine.slice(RESULT_MARKER.length) : output.stdout.trim();
  if (!rawJson) {
    throw new Error(`CLI runner "${variant.name}" produced empty output.`);
  }
  const parsed = JSON.parse(rawJson);
  if (typeof parsed.wallMs !== "number") {
    parsed.wallMs = round(output.elapsedMs);
  }
  return parsed;
}

async function loadModuleRunner(modulePath) {
  const absPath = resolve(modulePath);
  if (!existsSync(absPath)) {
    throw new Error(`Runner module not found: ${absPath}`);
  }
  const mod = await import(pathToFileURL(absPath).href);
  if (typeof mod.runTask === "function") return mod;
  if (typeof mod.default === "function") return { runTask: mod.default };
  if (mod.default && typeof mod.default.runTask === "function") return mod.default;
  throw new Error(`Runner module "${absPath}" must export runTask(context) or default function.`);
}

export async function runVariant({
  variant,
  tasks,
  baseUrl,
  runId,
  repeats = 1,
  timeoutMs = 30000,
  tokenizer,
  pricing = DEFAULT_PRICING,
  estimateCostFromPayload = false,
}) {
  let adapter = null;
  if (variant.type === "mock") {
    adapter = variant.runner || createMockRunner(variant.options || {});
  } else if (variant.type === "module") {
    adapter = variant.runner || (await loadModuleRunner(variant.path));
  } else if (variant.type === "cli") {
    adapter = {
      async runTask(ctx) {
        return runCliSubprocess(
          variant,
          {
            protocolVersion: 1,
            kind: "efficiency_bench_task",
            runId: ctx.runId,
            variant: ctx.variant,
            baseUrl: ctx.baseUrl,
            taskUrl: ctx.taskUrl,
            task: ctx.task,
          },
          timeoutMs,
        );
      },
    };
  } else {
    throw new Error(`Unsupported variant type "${variant.type}". Expected mock, module, or cli.`);
  }

  const publicTasks = tasks.map(stripGroundTruth);
  const traces = [];

  if (typeof adapter.setup === "function") {
    await adapter.setup({ baseUrl, variant: { name: variant.name, kind: variant.kind || variant.type, options: variant.options || {} }, tasks: publicTasks, runId });
  }

  try {
    for (let r = 0; r < repeats; r += 1) {
      for (const task of tasks) {
        const taskUrl = `${baseUrl}${task.route}`;
        const t0 = performance.now();
        let trace;
        try {
          trace = await adapter.runTask({
            task: stripGroundTruth(task),
            baseUrl,
            taskUrl,
            variant: {
              name: variant.name,
              kind: variant.kind || variant.type,
              options: variant.options || {},
            },
            runId,
            repeatIndex: r,
          });
        } catch (err) {
          trace = {
            taskId: task.id,
            status: "error",
            error: err?.message || String(err),
            answer: null,
            actions: [],
            wallMs: round(performance.now() - t0),
          };
        }
        traces.push({
          task,
          trace: {
            ...trace,
            taskId: trace?.taskId || task.id,
            repeatIndex: r,
            wallMs: typeof trace?.wallMs === "number" ? trace.wallMs : round(performance.now() - t0),
          },
        });
      }
    }
  } finally {
    if (typeof adapter.teardown === "function") {
      await adapter.teardown({ baseUrl, variant: { name: variant.name, kind: variant.kind || variant.type, options: variant.options || {} }, runId });
    }
  }

  // Batch-tokenize all action payloads once per variant (fast for optional tiktoken).
  const allPayloads = [];
  const offsets = [];
  for (const item of traces) {
    offsets.push(allPayloads.length);
    const acts = Array.isArray(item.trace.actions) ? item.trace.actions : [];
    for (const step of acts) {
      allPayloads.push(String(step?.payload ?? step?.snapshotText ?? ""));
    }
  }

  const activeTokenizer = tokenizer || createTokenizer({ mode: "auto" });
  const tokenBatch = activeTokenizer.countBatch(allPayloads);

  const taskReports = traces.map((item, idx) =>
    analyzeTaskTrace(item.task, item.trace, tokenBatch.counts, offsets[idx], {
      pricing,
      estimateCostFromPayload,
    }),
  );

  const tokenizerMeta = {
    tokenizer: tokenBatch.tokenizer,
    requested: tokenBatch.requested,
    encoding: tokenBatch.encoding,
    isEstimate: tokenBatch.isEstimate,
    fallbackReason: tokenBatch.fallbackReason,
  };

  return aggregateVariant(
    {
      name: variant.name,
      type: variant.type,
      kind: variant.kind || variant.type,
    },
    taskReports,
    tokenizerMeta,
    { pricing, estimateCostFromPayload },
  );
}

// ---------------------------------------------------------------------------
// Top-level benchmark orchestrator
// ---------------------------------------------------------------------------

export async function runEfficiencyBenchmark({
  variants,
  tasks = BUILTIN_TASKS,
  repeats = 1,
  timeoutMs = 30000,
  tokenizerMode = "auto",
  encoding = "cl100k_base",
  pythonBin,
  pricing = DEFAULT_PRICING,
  estimateCostFromPayload = false,
  baseUrl = null,
} = {}) {
  const effectiveVariants =
    Array.isArray(variants) && variants.length > 0
      ? variants
      : [
          {
            name: "dryrun-baseline-full",
            type: "mock",
            kind: "mock-baseline",
            options: { mode: "full-snapshot" },
          },
          {
            name: "dryrun-candidate-diff",
            type: "mock",
            kind: "mock-diff",
            options: { mode: "compact-diff" },
          },
        ];

  const isDryRun = effectiveVariants.every((v) => v.type === "mock");
  const runId = `eff-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const tokenizer = createTokenizer({ mode: tokenizerMode, encoding, pythonBin });
  const fixture = baseUrl ? null : await startEfficiencyFixtureServer({ port: 0 });
  const activeBaseUrl = baseUrl || fixture.baseUrl;

  try {
    const variantReports = [];
    for (const variant of effectiveVariants) {
      const report = await runVariant({
        variant,
        tasks,
        baseUrl: activeBaseUrl,
        runId,
        repeats,
        timeoutMs,
        tokenizer,
        pricing,
        estimateCostFromPayload,
      });
      variantReports.push(report);
    }

    const comparison = compareVariants(variantReports);
    return {
      schemaVersion: SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      runId,
      mode: isDryRun ? "dry-run" : "external",
      browserLaunched: false,
      fixtureBaseUrl: activeBaseUrl,
      config: {
        taskCount: tasks.length,
        taskIds: tasks.map((t) => t.id),
        repeats,
        tokenizerRequested: tokenizerMode,
        encoding,
        pricing: normalizePricing(pricing),
        estimateCostFromPayload: Boolean(estimateCostFromPayload),
      },
      variants: variantReports,
      comparison,
    };
  } finally {
    if (fixture) {
      await fixture.close().catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Human-readable report formatter
// ---------------------------------------------------------------------------

function fmtPct(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "n/a";
  return `${(v * 100).toFixed(1)}%`;
}

function fmtSignedPct(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "n/a";
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
}

function fmtMs(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "n/a";
  return `${v.toFixed(2)}ms`;
}

export function formatReportText(report) {
  const lines = [];
  lines.push(`my-ego Efficiency Benchmark (schema v${report.schemaVersion})`);
  lines.push(`Mode: ${report.mode} | Tasks: ${report.config.taskCount} | Repeats: ${report.config.repeats} | Run ID: ${report.runId}`);
  lines.push("");

  for (const v of report.variants) {
    const s = v.summary;
    const pt = s.payload.payloadTokens;
    const mc = s.modelCost;
    lines.push(`Variant: ${v.variant.name} (${v.variant.type})`);
    lines.push(
      `  Quality:  success=${s.succeeded}/${s.taskRuns} (${fmtPct(s.successRate)})  answer=${fmtPct(s.meanAnswerScore)}  actions=${fmtPct(s.meanActionScore)}  secretLeaks=${s.secretLeakCount}`,
    );
    lines.push(
      `  Steps:    total=${s.steps.total}  mean/task=${s.steps.meanPerTask}  snapshots=${s.steps.snapshotCalls}  diffs=${s.steps.diffSnapshotCalls}  errors=${s.steps.errorSteps}`,
    );
    lines.push(
      `  Reads:    repeated=${s.reads.repeatedReadCount} (${fmtPct(s.reads.repeatedReadRate)})  consecutiveDup=${s.reads.consecutiveDuplicateReads}  diffRatio=${fmtPct(s.reads.diffCallRatio)}  unchangedDiffs=${s.reads.unchangedDiffCount}  diffSavings=${fmtPct(s.reads.diffSavingsRatio)}`,
    );
    lines.push(
      `  Latency:  wall p50=${fmtMs(s.latency.taskWall.p50Ms)} p95=${fmtMs(s.latency.taskWall.p95Ms)} p99=${fmtMs(s.latency.taskWall.p99Ms)} max=${fmtMs(s.latency.taskWall.maxMs)}`,
    );
    lines.push(
      `  Payload:  bytes=${s.payload.bytes}  chars=${s.payload.chars}  lines=${s.payload.lines}  nodes=${s.payload.nodes}  refs=${s.payload.refs}`,
    );
    lines.push(
      `  Payload Tokens (wire footprint, NOT billed LLM cost): total=${pt.total}  snap=${pt.snapshot}  diff=${pt.diffSnapshot}  action=${pt.action}  tokenizer=${pt.tokenizer}${pt.isEstimate ? " (estimate)" : ""}`,
    );
    if (pt.fallbackReason) {
      lines.push(`            fallbackReason=${pt.fallbackReason}`);
    }
    if (mc.costs) {
      lines.push(
        `  Model Cost (${mc.source}): total=${mc.costs.totalCost.toFixed(6)} ${mc.costs.currency}  in=${mc.usage.uncachedInputTokens}  cached=${mc.usage.cachedInputTokens}  out=${mc.usage.outputTokens}  pricing=${mc.pricingModel.name}`,
      );
    } else {
      lines.push(`  Model Cost (${mc.source}): unmeasured (pass modelUsage from runner or --estimate-cost-from-payload)`);
    }
    lines.push("");
  }

  if (report.comparison?.pairs?.length) {
    lines.push(`Comparison vs baseline (${report.comparison.baseline}):`);
    for (const p of report.comparison.pairs) {
      lines.push(
        `  ${p.candidate}: successΔ=${p.successRateDelta >= 0 ? "+" : ""}${(p.successRateDelta * 100).toFixed(1)}pp  steps=${fmtSignedPct(p.meanStepsPct)}  bytes=${fmtSignedPct(p.payloadBytesPct)}  payloadTokens=${fmtSignedPct(p.payloadTokensPct)}  wallP95Δ=${fmtMs(p.taskWallP95DeltaMs)}  wallMaxΔ=${fmtMs(p.taskWallMaxDeltaMs)}  modelCost=${p.modelCostComparable ? fmtSignedPct(p.modelCostTotalPct) : "n/a (not comparable/unmeasured)"}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI argument parsing & entrypoint
// ---------------------------------------------------------------------------

export function parseVariantSpec(spec) {
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid --variant "${spec}". Expected <name>=<module|cli>:<target>.`);
  }
  const name = spec.slice(0, eqIdx).trim();
  const rest = spec.slice(eqIdx + 1).trim();
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) {
    throw new Error(`Invalid --variant "${spec}". Expected <name>=<module|cli>:<target>.`);
  }
  const type = rest.slice(0, colonIdx).trim().toLowerCase();
  const target = rest.slice(colonIdx + 1).trim();
  if (!name || !target) {
    throw new Error(`Invalid --variant "${spec}". Name and target must be non-empty.`);
  }
  if (type === "module") return { name, type: "module", path: target };
  if (type === "cli") return { name, type: "cli", command: target, args: [] };
  throw new Error(`Unsupported variant type "${type}" in "${spec}". Expected module or cli.`);
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    listTasks: false,
    configPath: null,
    runnerModule: null,
    runnerCli: null,
    runnerArgs: [],
    variantName: null,
    variants: [],
    taskIds: null,
    tasksFile: null,
    repeats: null,
    timeoutMs: null,
    tokenizerMode: null,
    encoding: null,
    pythonBin: undefined,
    pricingFile: null,
    pricingOverrides: {},
    estimateCostFromPayload: false,
    outPath: null,
    format: "text",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };

    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--list-tasks") opts.listTasks = true;
    else if (arg === "--config") opts.configPath = next();
    else if (arg === "--runner-module") opts.runnerModule = next();
    else if (arg === "--runner-cli") opts.runnerCli = next();
    else if (arg === "--runner-arg") opts.runnerArgs.push(next());
    else if (arg === "--variant-name") opts.variantName = next();
    else if (arg === "--variant") opts.variants.push(parseVariantSpec(next()));
    else if (arg === "--tasks") opts.taskIds = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--tasks-file") opts.tasksFile = next();
    else if (arg === "--repeats") opts.repeats = Math.max(1, Number.parseInt(next(), 10) || 1);
    else if (arg === "--timeout-ms") opts.timeoutMs = Math.max(100, Number.parseInt(next(), 10) || 30000);
    else if (arg === "--tokenizer") opts.tokenizerMode = next();
    else if (arg === "--encoding") opts.encoding = next();
    else if (arg === "--python") opts.pythonBin = next();
    else if (arg === "--pricing-file") opts.pricingFile = next();
    else if (arg === "--input-price") opts.pricingOverrides.inputPer1M = Number(next());
    else if (arg === "--cached-input-price") opts.pricingOverrides.cachedInputPer1M = Number(next());
    else if (arg === "--output-price") opts.pricingOverrides.outputPer1M = Number(next());
    else if (arg === "--currency") opts.pricingOverrides.currency = next();
    else if (arg === "--estimate-cost-from-payload") opts.estimateCostFromPayload = true;
    else if (arg === "--out") opts.outPath = next();
    else if (arg === "--format") opts.format = next().toLowerCase();
    else throw new Error(`Unknown flag: ${arg}`);
  }

  return opts;
}

function printHelp() {
  console.log(`Usage: node bench/efficiency.mjs [options]

Offline-first efficiency & quality benchmark harness (Node 24 built-ins only).
EXTERNAL RUNNERS ARE OFF BY DEFAULT: running with no runner flags executes a
deterministic loopback-only mock dry-run and never launches a browser.

Options:
  --help, -h                     Show this help and exit
  --list-tasks                   List built-in deterministic synthetic tasks
  --config <path.json>           Load variants, pricing, tasks, tokenizer config
  --runner-module <path.mjs>     Opt-in external JS runner module (exports runTask)
  --runner-cli <executable>      Opt-in external CLI runner executable (JSON over stdin)
  --runner-arg <arg>             Extra arg for --runner-cli (repeatable)
  --variant-name <name>          Name for --runner-module / --runner-cli
  --variant <name=type:target>   Add variant (module:<path> or cli:<cmd>, repeatable)
  --tasks <id1,id2>              Comma-separated subset of task IDs
  --tasks-file <path.json>       Load custom deterministic task definitions
  --repeats <n>                  Repeat each task n times (default: 1)
  --timeout-ms <ms>              Per-task CLI runner timeout (default: 30000)
  --tokenizer <auto|builtin|tiktoken>  Payload tokenizer (default: auto)
  --encoding <name>              tiktoken encoding name (default: cl100k_base)
  --python <bin>                 Python executable for optional local tiktoken
  --pricing-file <path.json>     Custom model pricing table JSON
  --input-price <usdPer1M>       Override uncached input price per 1M tokens
  --cached-input-price <usdPer1M> Override cached input price per 1M tokens
  --output-price <usdPer1M>      Override output price per 1M tokens
  --currency <code>              Pricing currency code (default: USD)
  --estimate-cost-from-payload   Opt-in hypothetical cost from payload tokens only
  --out <path.json>              Write full JSON report to file
  --format <text|json|both>      Stdout output format (default: text)
`);
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.listTasks) {
    for (const t of BUILTIN_TASKS) {
      console.log(`${t.id}\t${t.route}\t${t.title}`);
    }
    return;
  }

  let fileCfg = {};
  if (opts.configPath) {
    const raw = await readFile(resolve(opts.configPath), "utf8");
    fileCfg = JSON.parse(raw);
  }

  let pricing = { ...DEFAULT_PRICING, ...(fileCfg.pricing || {}) };
  if (opts.pricingFile) {
    const raw = await readFile(resolve(opts.pricingFile), "utf8");
    pricing = { ...pricing, ...JSON.parse(raw) };
  }
  pricing = { ...pricing, ...opts.pricingOverrides };

  let tasks = BUILTIN_TASKS;
  if (opts.tasksFile) {
    const raw = await readFile(resolve(opts.tasksFile), "utf8");
    const loaded = JSON.parse(raw);
    if (!Array.isArray(loaded)) throw new Error("--tasks-file must contain a JSON array of tasks.");
    tasks = loaded;
  } else if (Array.isArray(fileCfg.tasks) && fileCfg.tasks.length > 0 && typeof fileCfg.tasks[0] === "object") {
    tasks = fileCfg.tasks;
  }

  const filterIds =
    opts.taskIds ||
    (Array.isArray(fileCfg.tasks) && typeof fileCfg.tasks[0] === "string" ? fileCfg.tasks : null);
  if (filterIds) {
    const idSet = new Set(filterIds);
    tasks = tasks.filter((t) => idSet.has(t.id));
    if (tasks.length === 0) throw new Error(`No tasks matched filter: ${filterIds.join(", ")}`);
  }

  const configDir = opts.configPath ? dirname(resolve(opts.configPath)) : process.cwd();
  const variants = [];
  if (Array.isArray(fileCfg.variants)) {
    for (const v of fileCfg.variants) {
      if (v && v.type === "module" && typeof v.path === "string" && !isAbsolute(v.path)) {
        variants.push({ ...v, path: resolve(configDir, v.path) });
      } else if (
        v &&
        v.type === "cli" &&
        typeof v.command === "string" &&
        !isAbsolute(v.command) &&
        (v.command.includes("/") || v.command.includes("\\"))
      ) {
        variants.push({ ...v, command: resolve(configDir, v.command) });
      } else {
        variants.push(v);
      }
    }
  }
  if (opts.runnerModule) {
    variants.push({
      name: opts.variantName || "external-module",
      type: "module",
      path: opts.runnerModule,
    });
  }
  if (opts.runnerCli) {
    variants.push({
      name: opts.variantName || "external-cli",
      type: "cli",
      command: opts.runnerCli,
      args: opts.runnerArgs,
    });
  }
  for (const v of opts.variants) variants.push(v);

  const report = await runEfficiencyBenchmark({
    variants,
    tasks,
    repeats: opts.repeats ?? fileCfg.repeats ?? 1,
    timeoutMs: opts.timeoutMs ?? fileCfg.timeoutMs ?? 30000,
    tokenizerMode: opts.tokenizerMode ?? fileCfg.tokenizer ?? "auto",
    encoding: opts.encoding ?? fileCfg.encoding ?? "cl100k_base",
    pythonBin: opts.pythonBin ?? fileCfg.pythonBin,
    pricing,
    estimateCostFromPayload: opts.estimateCostFromPayload || Boolean(fileCfg.estimateCostFromPayload),
  });

  if (opts.outPath) {
    const absOut = resolve(opts.outPath);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (opts.format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else if (opts.format === "both") {
    console.log(formatReportText(report));
    console.log(JSON.stringify(report, null, 2));
  } else {
    process.stdout.write(formatReportText(report));
  }
}

const isMainModule =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  await main();
}
