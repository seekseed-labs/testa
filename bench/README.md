# my-ego Efficiency Benchmark (`efficiency.mjs`)

Reusable, offline-first Node 24 benchmark harness for measuring browser-agent task **cost and quality** across browser/runtime variants (for example, legacy `ego-browser` vs. new `my-ego`), completely independent of blind tests, personal logins, or developer machine paths.

## Goals

- **100% deterministic local synthetic fixtures**: self-contained loopback HTTP server on ephemeral port `0` (`127.0.0.1`), zero external network requests, zero personal accounts/profiles.
- **Zero accidental browser launches**: external runners are **OFF by default**. Running `node bench/efficiency.mjs` with no runner flags executes a built-in loopback-only mock dry-run comparing full-snapshot vs. compact-diff behavior.
- **Honest separation of metrics**: **payload tokens** (wire/snapshot/response token footprint) are always kept distinct from **real model cost** (explicit pricing applied to runner-reported LLM usage).
- **Zero third-party dependencies**: uses Node 24 built-in APIs only (`node:http`, `node:child_process`, `node:crypto`, `node:fs`, `node:perf_hooks`, `node:test`). Optional local Python `tiktoken` is detected safely with automatic offline fallback.

## Quick Start

```bash
# Default safe dry-run (never launches a browser)
node bench/efficiency.mjs

# JSON output saved to a file
node bench/efficiency.mjs --format json --out bench/results/dryrun.json

# List built-in synthetic tasks
node bench/efficiency.mjs --list-tasks

# Run unit & contract tests (100% offline)
node --test bench/efficiency.test.mjs

# Syntax check
node --check bench/efficiency.mjs
```

## Run with a real browser

From a source checkout with the matching patched browser and an upstream SDK build, run both orders to expose warm-up effects. The commands below use the adjacent SDK checkout. Pass the path to a portable bundle's `vendor/ego-browser/dist/out/index.js` instead if needed.

```powershell
node bench/live.mjs --chrome dist/release/chrome.exe --sdk ../ego-lite/package/ego-browser/dist/out/index.js --repeats 3 --out full-first.json
node bench/live.mjs --chrome dist/release/chrome.exe --sdk ../ego-lite/package/ego-browser/dist/out/index.js --repeats 3 --delta-first --out delta-first.json
```

This starts a real my-ego instance with fresh profile, pipes and temporary SDK state. Each variant operates on local fixtures through the same Node CLI. Task windows can be visible. It uses no personal accounts and makes no model calls. Compare completed actions and redaction before comparing tokens. Use `--tokenizer tiktoken` to require an installed Python tokenizer with an offline `o200k_base` cache. The built-in estimate is approximate.

`pageDelta` keeps the Page reference registry current across observations. The first read is full. Later reads can return additions and removals, an unchanged marker, or a full replacement. Do not act on a removed reference. These measurements compare two observation modes in my-ego. They do not measure the cost of an LLM or test another product.

### Five interactive rounds

Pass `--rounds` to add a local review queue. One trial uses five separate CLI calls plus cleanup. The controller reads a ticket list, opens one record, enters its note, reviews and saves. Each action uses a ref from the previous observation. All trials use the same `full_page` scope with stable locators disabled. The server checks the record, exact text, unique receipt and a single write. A cancelled task stops the run. The order of full and delta trials alternates across repetitions.

Add `--find-first` for a third mode. This uses `pageFind` with the known ticket ID on the first turn. It measures the entire serialized result including its coverage indicators. The call sets `startDelta:true` to establish a fresh baseline. All following turns use `pageDelta` with the same scope and stable locators disabled. Use six repetitions for a balanced ordering of the three modes. The script fails on partial coverage, ambiguous results or missing column headers. This tests the cost of returning excerpts to an agent. The runtime still reads a normal accessibility snapshot locally.

```powershell
node bench/live.mjs --chrome dist/release/chrome.exe --rounds --native out/my-ego.exe --repeats 4 --out rounds.json
node --test bench/rounds.test.mjs
```

Without `--native` the review uses the Node CLI. The original five fixture tasks always use Node. The extra review cases are under `reviews` in the JSON. Their timing excludes setup and the final cleanup command. These cases keep most page content stable, which favors incrementals. Results may change on pages with frequent navigation or wholesale re-rendering.

## Built-in Synthetic Tasks

| Task ID | Route | What It Checks |
| --- | --- | --- |
| `t1_form_settings` | `/tasks/settings` | Form state (`select`, checked/disabled checkbox, live status), submit action, and **secret redaction** (`password` value must never appear in payloads or answer) |
| `t2_table_lookup` | `/tasks/ledger` | Tabular extraction (overdue invoice ID, amount, pending sum) and row action |
| `t3_dynamic_diff` | `/tasks/queue` | Multi-step acknowledge/refresh flow measuring repeated reads and diff savings |
| `t4_cjk_mixed` | `/tasks/catalog` | Mixed Chinese/English UTF-8 page testing byte vs. char vs. token accounting |
| `t5_nested_frame` | `/tasks/frame` (+ `/frames/child`) | Same-origin nested `<iframe>` text lookup and inner-frame action |

Ground truth (`expectedAnswer`, `expectedActions`, `secretPatterns`) is **stripped** before invoking any external runner.

## CLI Reference

```text
node bench/efficiency.mjs [options]
```

| Flag | Description |
| --- | --- |
| `--help`, `-h` | Show usage and exit |
| `--list-tasks` | Print built-in synthetic task IDs, routes, and titles |
| `--config <path.json>` | Load `variants`, `pricing`, `tasks`, `repeats`, `timeoutMs`, `tokenizer`, `encoding`, `pythonBin`, `estimateCostFromPayload` |
| `--runner-module <path.mjs>` | Opt-in external JS runner module exporting `runTask(context)` |
| `--runner-cli <executable>` | Opt-in external CLI executable invoked via JSON on `stdin` (`shell: false`) |
| `--runner-arg <arg>` | Additional argument for `--runner-cli` (repeatable) |
| `--variant-name <name>` | Label for `--runner-module` or `--runner-cli` |
| `--variant <name=type:target>` | Add a variant inline (`module:<path>` or `cli:<command>`, repeatable) |
| `--tasks <id1,id2>` | Comma-separated filter of task IDs |
| `--tasks-file <path.json>` | Load custom task array JSON |
| `--repeats <n>` | Run each task `n` times (default: `1`; useful for `p95`/`p99`/`max` tail latency) |
| `--timeout-ms <ms>` | Per-task timeout for CLI runners (default: `30000`) |
| `--tokenizer <auto\|builtin\|tiktoken>` | Payload tokenizer mode (default: `auto`) |
| `--encoding <name>` | `tiktoken` encoding name (default: `cl100k_base`) |
| `--python <bin>` | Python binary path for optional local `tiktoken` |
| `--pricing-file <path.json>` | Custom pricing JSON (`{ name, currency, inputPer1M, cachedInputPer1M, outputPer1M }`) |
| `--input-price <num>` | Override uncached input price per 1M tokens |
| `--cached-input-price <num>` | Override cached input price per 1M tokens |
| `--output-price <num>` | Override output price per 1M tokens |
| `--currency <code>` | Pricing currency code (default: `USD`) |
| `--estimate-cost-from-payload` | Opt-in hypothetical lower-bound cost assuming 1x uncached read of payload tokens |
| `--out <path.json>` | Write full JSON report to file |
| `--format <text\|json\|both>` | Stdout format (default: `text`) |

## Comparing Old vs. New Variants

### Option A: Config JSON (recommended)

```json
{
  "tasks": ["t1_form_settings", "t2_table_lookup", "t3_dynamic_diff", "t4_cjk_mixed", "t5_nested_frame"],
  "repeats": 3,
  "tokenizer": "auto",
  "encoding": "cl100k_base",
  "pricing": {
    "name": "my-model-usd",
    "currency": "USD",
    "inputPer1M": 3.0,
    "cachedInputPer1M": 0.3,
    "outputPer1M": 15.0
  },
  "variants": [
    { "name": "old-ego", "type": "cli", "command": "/path/to/old-adapter", "args": [] },
    { "name": "new-my-ego", "type": "module", "path": "./adapters/new-my-ego.mjs" }
  ]
}
```

Run:

```bash
node bench/efficiency.mjs --config ./compare.json --out ./results/compare.json
```

Relative `module` paths (and relative `cli` commands containing `/` or `\`) inside `--config` resolve relative to the config file's directory. The first variant is treated as the baseline in `comparison.pairs`.

### Option B: Inline `--variant` flags

```bash
node bench/efficiency.mjs \
  --variant "old-ego=module:./adapters/old.mjs" \
  --variant "new-my-ego=module:./adapters/new.mjs"
```

## External Runner Contract

### 1. Module Runner (`--runner-module` / `type: "module"`)

Exports `async function runTask(context)` (or default export function / object with `runTask`). Optional `setup(ctx)` and `teardown(ctx)` hooks run once per variant.

```js
export async function runTask({ task, baseUrl, taskUrl, variant, runId, repeatIndex }) {
  // task = { id, title, route, prompt } (no ground truth)
  return {
    taskId: task.id,
    status: "ok", // or "error"
    error: null,
    answer: { /* task-specific JSON answer */ },
    wallMs: 123.4,
    actions: [
      {
        type: "goto",
        target: task.route,
        durationMs: 25.0,
        requestPayload: taskUrl,
        payload: "loaded 200",
      },
      {
        type: "snapshot",
        options: { scope: "only_within_viewport", diff: false },
        durationMs: 12.5,
        payload: "- h1 \"Workspace Settings\"\n- button#save-btn \"Save Changes\" [ref=@e1]",
        diff: false,
      },
      {
        type: "click",
        target: "#save-btn",
        durationMs: 8.1,
        payload: "ok",
      },
      {
        type: "snapshot",
        options: { diff: true },
        durationMs: 2.3,
        payload: "[unchanged]",
        diff: true,
        unchanged: true,
      },
    ],
    // Optional: include real LLM token usage when running with an actual model.
    modelUsage: {
      model: "example-model",
      inputTokens: 1200,
      cachedInputTokens: 600,
      outputTokens: 140,
    },
  };
}
```

### 2. CLI Runner (`--runner-cli` / `type: "cli"`)

Spawned with `shell: false` and `windowsHide: true`. Receives one JSON object on `stdin`:

```json
{
  "protocolVersion": 1,
  "kind": "efficiency_bench_task",
  "runId": "eff-...",
  "variant": { "name": "...", "kind": "cli", "options": {} },
  "baseUrl": "http://127.0.0.1:12345",
  "taskUrl": "http://127.0.0.1:12345/tasks/settings",
  "task": { "id": "...", "title": "...", "route": "...", "prompt": "..." }
}
```

Responds on `stdout` with either pure JSON matching the TaskTrace shape above, or a final line prefixed with `__EGO_EFFICIENCY_RESULT__=` followed by JSON (allowing diagnostic log lines on preceding lines).

## Metric Definitions

- **Quality / Accuracy**
  - `answer.score`: matched ground-truth fields / total fields (`answer.exactMatch` when all match).
  - `actions.score`: matched required actions / expected actions (`allMatched`, plus `orderedMatch` and `missing`).
  - `security.secretLeaked`: `true` if any `secretPatterns` substring appears in any recorded action payload or answer.
  - `succeeded`: `statusOk && answer.exactMatch && actions.allMatched && !secretLeaked`.
- **Latency & Tail Latency (`summarizeLatency`)**
  - Reports `count`, `minMs`, `p50Ms`, `p95Ms`, `p99Ms`, `maxMs`, `meanMs`, `totalMs` for `taskWall`, `step`, `snapshot`, and `action`.
  - Uses nearest-rank percentile: `sorted[min(n - 1, max(0, ceil(p * n) - 1))]` (consistent with `run-ego-baseline.mjs` and `run-my-ego-bench.mjs`).
- **Repeated Reads & Diff Ratio**
  - `snapshotCount`: total `snapshot` / `snapshotDiff` steps.
  - `repeatedReadCount`: `snapshotCount - uniqueSnapshotHashes` (SHA-256 of trimmed snapshot text).
  - `consecutiveDuplicateReads`: snapshots identical to the immediately preceding snapshot.
  - `diffCallCount` / `diffCallRatio`: snapshots flagged `diff: true` (or `type: "snapshotDiff"` / `options.diff: true`).
  - `unchangedDiffCount`: diff calls marked `unchanged: true` or returning `[unchanged]`.
  - `diffSavingsBytes` / `diffSavingsRatio`: estimated savings comparing diff payload bytes against `step.baselineBytes` (or the most recent full snapshot's bytes on the same task). When a diff call sets `full: true` (post-navigation/baseline reset), it updates the baseline and contributes zero savings.
- **Payload Footprint**
  - `bytes`: UTF-8 byte length (honestly reflects multi-byte CJK text; uses `step.responseBytes` if explicitly provided).
  - `requestBytes` / `responseBytes`: outbound and inbound byte totals.
  - `chars`: JS string UTF-16 length.
  - `lines` / `nonEmptyLines`: line counts across step payloads.
  - `nodes`: non-empty snapshot lines excluding diff metadata headers (`---`, `+++`, `@@`, `diff`, `[diff ...]`, `[unchanged]`).
  - `refs`: count of `[ref=...]` markers in snapshot payloads.

## Payload Tokens vs. Real Model Cost

These two quantities are **always separated** in both JSON reports (`summary.payload.payloadTokens` vs. `summary.modelCost`) and text summaries:

1. **Payload Tokens** measure the serialized wire/snapshot/action footprint returned by the browser tooling.
   - Uses optional local Python `tiktoken` when `--tokenizer auto` (default) or `tiktoken` finds Python + `tiktoken` + a locally cached encoding (network fetches are disabled inside the probe script).
   - Automatically falls back without error or installation to the deterministic built-in heuristic tokenizer (`builtin-heuristic-v1`), recording `fallbackReason` and `isEstimate: true`.
   - `builtin-heuristic-v1` rules: CJK/Kana/Hangul/fullwidth = 1 token/char, ASCII letter runs = `ceil(len / 4)`, digit runs = `ceil(len / 3)`, repeated identical punctuation = `ceil(len / 3)`, newline runs = 1 token, other non-whitespace chars = 1 token.
2. **Real Model Cost** is computed from the explicit pricing table (`inputPer1M`, `cachedInputPer1M`, `outputPer1M`, `currency`):
   - `source: "provided_usage"` — when the runner reports actual `modelUsage: { inputTokens, cachedInputTokens, outputTokens }`.
   - `source: "unmeasured"` (default when `modelUsage` is absent) — `costs: null` and `usage: null`. The harness refuses to silently treat payload tokens as billed LLM cost.
   - `source: "estimated_from_payload_only"` (only when `--estimate-cost-from-payload` is explicitly set) — clearly labeled hypothetical lower bound assuming 1x uncached input read of payload tokens with `outputTokens: 0`, excluding system prompts, history, reasoning, caching, and output tokens.

## Programmatic API

Key exports from `./efficiency.mjs`:

- `startEfficiencyFixtureServer({ port, host })`
- `runEfficiencyBenchmark(options)`
- `runVariant(options)`
- `compareVariants(variantReports)`
- `gradeTaskResult(task, trace)`
- `summarizeLatency(samples)`
- `estimateBuiltinTokens(text)`
- `createTokenizer({ mode, encoding, pythonBin, timeoutMs })`
- `computeModelCost({ modelUsage, payloadTokensTotal, pricing, estimateCostFromPayload })`
- `createMockRunner({ mode, includeModelUsage, modelName })`
- `formatReportText(report)`
- `parseCliArgs(argv)` / `parseVariantSpec(spec)`
- `BUILTIN_TASKS` / `DEFAULT_PRICING` / `RESULT_MARKER`
