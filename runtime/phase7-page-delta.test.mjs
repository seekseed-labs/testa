/**
 * Offline unit & protocol-level test suite for `pageDelta(page, options)` in
 * `runtime/ego-shim.mjs` aligned with the native `EgoShellHost` snapshot
 * contract in `src/ego_native/ego_shell_host.{h,cc}`.
 *
 * Strictly offline: uses a synthetic Wire Protocol v1 IPC server over an
 * OS-local pipe/socket inside a cleaned-up temp dir (under cwd on Unix, named
 * pipe on Windows). Never launches a browser, accesses network, compiles code,
 * or modifies any SDK files.
 *
 * Run:
 *   node --test runtime/phase7-page-delta.test.mjs
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";

import { createEgoShim, createRoundHelpers, installRoundHelpersOn } from "./ego-shim.mjs";
import { encodeFrame, encodeTaggedFrame, FAST_TAG_CDP, FrameDecoder } from "./protocol.mjs";

// ---------------------------------------------------------------------------
// Synthetic IPC Endpoint Helper (cleaned up after every test)
// ---------------------------------------------------------------------------

async function createTempEndpoint(label) {
  const rand = crypto.randomBytes(6).toString("hex");
  if (process.platform === "win32") {
    return {
      endpoint: `\\\\.\\pipe\\my-ego-p7delta-${label}-${process.pid}-${rand}`,
      async cleanup() {},
    };
  }
  const dir = await fsp.mkdtemp(path.join(process.cwd(), `.tmp-delta-${label}-`));
  return {
    endpoint: path.join(dir, "ipc.sock"),
    async cleanup() {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Quote-aware SDK-faithful ref helpers (mirrors `ego-browser/src/snapshot-result.ts`
// and `page-ref-registry.ts` public behavior without importing private files)
// ---------------------------------------------------------------------------

function findSnapshotMetadataStart(line) {
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (
      !quoted &&
      line.startsWith("[ref=", i) &&
      (i === 0 || /\s/.test(line[i - 1]))
    ) {
      return i;
    }
  }
  return -1;
}

function rewriteSnapshotRefIds(content, refIds) {
  return content.replace(/[^\r\n]+/g, (line) => {
    const start = findSnapshotMetadataStart(line);
    if (start < 0) return line;
    return (
      line.slice(0, start) +
      line
        .slice(start)
        .replace(/^\[ref=([^,\]]+)/, (metadata, refId) =>
          refIds.has(refId) ? `[ref=${refIds.get(refId)}` : metadata,
        )
    );
  });
}

function extractLineRefs(content) {
  const out = [];
  for (const line of String(content || "").split(/\r?\n/)) {
    const start = findSnapshotMetadataStart(line);
    if (start < 0) continue;
    const m = line.slice(start).match(/^\[ref=([^,\]]+)/);
    if (m) out.push({ refId: m[1], line });
  }
  return out;
}

function computeSimpleLineDiff(oldLines, newLines) {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    prefix + suffix < oldLines.length &&
    prefix + suffix < newLines.length &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const n = oldLines.length - prefix - suffix;
  const m = newLines.length - prefix - suffix;
  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (oldLines[prefix + i] === newLines[prefix + j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
      }
    }
  }
  const changed = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[prefix + i] === newLines[prefix + j]) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      changed.push(`- ${oldLines[prefix + i]}`);
      removed += 1;
      i += 1;
    } else {
      changed.push(`+ ${newLines[prefix + j]}`);
      added += 1;
      j += 1;
    }
  }
  while (i < n) {
    changed.push(`- ${oldLines[prefix + i]}`);
    removed += 1;
    i += 1;
  }
  while (j < m) {
    changed.push(`+ ${newLines[prefix + j]}`);
    added += 1;
    j += 1;
  }
  return { changed, added, removed };
}

function extractAddedRefIds(changedLines) {
  const ids = new Set();
  for (const line of changedLines) {
    if (!line.startsWith("+ ")) continue;
    const body = line.slice(2);
    const start = findSnapshotMetadataStart(body);
    if (start < 0) continue;
    const m = body.slice(start).match(/^\[ref=(\d+)/);
    if (m) ids.add(Number(m[1]));
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Synthetic Native Host Mock (matches `ego_shell_host.cc` contract verbatim)
// ---------------------------------------------------------------------------

async function startMockNativeHost({ label = "host", mode = "v2", onSnapshot = null } = {}) {
  const { endpoint, cleanup } = await createTempEndpoint(label);
  const rpcLog = [];
  const cdpLog = [];
  // Per-space -> baseline_key -> { content, lines }
  const baselines = new Map();
  // Per-target page model
  const pages = new Map();
  // Per-target action log
  const actionLog = [];

  function setPageState(targetId, state) {
    pages.set(targetId, {
      spaceId: 1,
      docToken: "doc-1",
      url: "http://127.0.0.1/app",
      content: "root\n  button \"Initial\" [ref=1]\n",
      refs: [{ refId: 1, backendNodeId: 101, role: "button", name: "Initial" }],
      ...state,
    });
  }

  function makeBaselineKey(spaceId, targetId, docToken, url, scope, pageDelta) {
    // Matches `EgoShellHost::OnSnapshotTreeReceived` separation: `\0page_delta` vs `\0diff`.
    const suffix = mode === "legacy_shared" ? "" : pageDelta ? "page_delta" : "diff";
    return [spaceId, targetId, docToken, url, scope, suffix].join("\0");
  }

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const decoder = new FrameDecoder();

    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    socket.on("data", (chunk) => {
      let rawFrames;
      try {
        rawFrames = decoder.pushRaw(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const buf of rawFrames) {
        if (buf.byteLength > 0 && buf[0] === FAST_TAG_CDP) {
          const rawCdp = buf.toString("utf8", 1);
          let parsed = null;
          try {
            parsed = JSON.parse(rawCdp);
          } catch {
            continue;
          }
          cdpLog.push(parsed);
          // Respond to Target.activateTarget or internal Runtime.evaluate if requested.
          if (parsed.id !== undefined) {
            if (parsed.method === "Runtime.evaluate") {
              socket.write(
                encodeTaggedFrame(
                  FAST_TAG_CDP,
                  JSON.stringify({
                    id: parsed.id,
                    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
                    result: { result: { value: { kind: "other" } } },
                  }),
                ),
              );
            } else {
              socket.write(
                encodeTaggedFrame(
                  FAST_TAG_CDP,
                  JSON.stringify({
                    id: parsed.id,
                    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
                    result: {},
                  }),
                ),
              );
            }
          }
          continue;
        }

        const frame = JSON.parse(buf.toString("utf8"));
        rpcLog.push(frame);
        const reply = (result) => {
          if (!socket.destroyed) socket.write(encodeFrame({ id: frame.id, result }));
        };
        const replyErr = (error, error_code) => {
          if (!socket.destroyed) socket.write(encodeFrame({ id: frame.id, error, error_code }));
        };

        if (frame.method === "selectTaskSpace") {
          reply({ ok: true });
          continue;
        }

        if (frame.method === "snapshot") {
          const params = frame.params || {};
          const opts = params.options || {};
          if (typeof onSnapshot === "function") {
            const override = onSnapshot({ frame, opts, params, pages, baselines, reply, replyErr });
            if (override === true) continue;
          }

          if (mode === "reject_unknown_option") {
            if (opts.pageDelta !== undefined) {
              replyErr("Unknown option: pageDelta", "EGO_INVALID_ARGUMENT");
              continue;
            }
            if (opts.resetBaseline !== undefined) {
              replyErr("Unknown option: resetBaseline", "EGO_INVALID_ARGUMENT");
              continue;
            }
          }

          // Strict C++ option validation matching `HandleSnapshot`.
          let pageDelta = false;
          let resetBaseline = false;
          if (opts.pageDelta !== undefined) {
            if (typeof opts.pageDelta !== "boolean") {
              replyErr("options.pageDelta must be a boolean", "EGO_INVALID_ARGUMENT");
              continue;
            }
            pageDelta = opts.pageDelta;
          }
          if (opts.resetBaseline !== undefined) {
            if (typeof opts.resetBaseline !== "boolean") {
              replyErr("options.resetBaseline must be a boolean", "EGO_INVALID_ARGUMENT");
              continue;
            }
            resetBaseline = opts.resetBaseline;
          }
          const diffMode =
            typeof opts.diff === "boolean" ? opts.diff : params.diff === true;
          if (pageDelta && !diffMode) {
            replyErr("options.pageDelta requires options.diff=true", "EGO_INVALID_ARGUMENT");
            continue;
          }

          const spaceId = params.taskSpaceId ?? 1;
          const targetId = opts.targetId || [...pages.keys()][0] || "T1";
          const page = pages.get(targetId);
          if (!page || page.spaceId !== spaceId) {
            replyErr(`Target tab not found in task space: ${targetId}`, "EGO_WEB_CONTENTS_UNAVAILABLE");
            continue;
          }

          const scope = opts.scope || "full_page";
          const includeRefs =
            typeof opts.includeRefs === "boolean"
              ? opts.includeRefs
              : typeof params.includeRefs === "boolean"
                ? params.includeRefs
                : false;

          const baseKey = makeBaselineKey(
            spaceId,
            targetId,
            page.docToken,
            page.url,
            scope,
            mode === "legacy_shared" ? false : pageDelta,
          );
          if (!baselines.has(spaceId)) baselines.set(spaceId, new Map());
          const spaceBaselines = baselines.get(spaceId);

          const fullContent = page.content;
          const fullRefs = structuredClone(page.refs);

          if (!diffMode) {
            const existing = spaceBaselines.get(baseKey);
            if (existing && existing.content !== fullContent) {
              spaceBaselines.set(baseKey, {
                content: fullContent,
                lines: fullContent.replace(/\n$/, "").split("\n"),
              });
            }
            reply({ content: fullContent, refs: fullRefs });
            continue;
          }

          if (resetBaseline) {
            spaceBaselines.delete(baseKey);
          }

          const prev = spaceBaselines.get(baseKey);
          const newLines = fullContent.replace(/\n$/, "").split("\n");
          let res;
          if (!prev) {
            spaceBaselines.set(baseKey, { content: fullContent, lines: newLines });
            res = {
              unchanged: false,
              changedLines: [],
              addedCount: newLines.length,
              removedCount: 0,
              full: true,
              content: fullContent,
              refs: fullRefs,
            };
          } else if (prev.content === fullContent) {
            res = {
              unchanged: true,
              changedLines: [],
              addedCount: 0,
              removedCount: 0,
              full: false,
              content: "[unchanged]",
              refs: includeRefs ? fullRefs : [],
              ...(includeRefs ? {} : { refsOmitted: true }),
            };
          } else {
            const { changed, added, removed } = computeSimpleLineDiff(prev.lines, newLines);
            const compact = `[diff +${added} -${removed}]\n${changed.join("\n")}`;
            spaceBaselines.set(baseKey, { content: fullContent, lines: newLines });
            if (compact.length >= fullContent.length) {
              res = {
                unchanged: false,
                changedLines: [],
                addedCount: newLines.length,
                removedCount: prev.lines.length,
                full: true,
                content: fullContent,
                refs: fullRefs,
              };
            } else {
              const keepIds = includeRefs ? null : extractAddedRefIds(changed);
              res = {
                unchanged: false,
                changedLines: changed,
                addedCount: added,
                removedCount: removed,
                full: false,
                content: compact,
                refs: includeRefs
                  ? fullRefs
                  : fullRefs.filter((r) => keepIds.has(Number(r.refId))),
                ...(includeRefs ? {} : { refsFiltered: true }),
              };
            }
          }
          if (pageDelta && mode === "v2") {
            res.pageDelta = true;
          }
          reply(res);
          continue;
        }

        reply({ ok: true });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, resolve);
  });

  return {
    endpoint,
    rpcLog,
    cdpLog,
    baselines,
    pages,
    actionLog,
    setPageState,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      await cleanup();
    },
  };
}

// ---------------------------------------------------------------------------
// SDK-faithful Page Harness (mirrors `Page.snapshot`, `PageRefRegistry.replace`,
// `rewriteSnapshotRefIds`, lazy `targetId`, navigation retry, `click`, `fill`)
// ---------------------------------------------------------------------------

function createSdkLikePage({
  shim,
  host,
  label = "p1",
  spaceId = 1,
  initialTargetId = "T1",
  lazy = false,
  navigateDuringFirstCapture = null,
}) {
  let resolvedTargetId = lazy ? undefined : initialTargetId;
  // Per-target ref registry modeling `PageRefRegistry`.
  const registryState = { nextRef: 1, refs: [] };
  const refValues = new Map();
  let navTriggered = false;

  const ALLOWED_PUBLIC_SNAPSHOT_KEYS = new Set([
    "scope",
    "root",
    "includeActionMarks",
    "includeStableLocator",
  ]);

  function resolveRef(refArg) {
    assert.match(String(refArg), /^@\d+$/, `Expected @N ref, got ${refArg}`);
    const refId = String(refArg).slice(1);
    const hit = registryState.refs.find((r) => r.refId === refId && r.active);
    if (!hit) {
      throw new Error(`Unknown or stale ref: ${refArg}`);
    }
    return hit;
  }

  function registerRefs(nativeRefs, replace) {
    const firstUnused = registryState.nextRef;
    const byIdentity = new Map(
      registryState.refs.map((r) => [`${r.backendNodeId}|${r.docToken}`, r]),
    );
    const byId = new Map(registryState.refs.map((r) => [r.refId, r]));
    if (replace) {
      for (const r of registryState.refs) r.active = false;
    }
    const idMap = new Map();
    for (const ref of nativeRefs || []) {
      const origId = String(ref.refId ?? ref.backendNodeId);
      const identity = `${ref.backendNodeId}|${ref.docToken || "doc"}`;
      const prev = byIdentity.get(identity);
      let refId = prev?.refId;
      if (!refId) {
        const nativeNum = Number(ref.refId ?? ref.backendNodeId);
        const candidate =
          Number.isSafeInteger(nativeNum) &&
          nativeNum >= firstUnused &&
          !byId.has(String(nativeNum))
            ? nativeNum
            : registryState.nextRef;
        refId = String(candidate);
        registryState.nextRef = Math.max(registryState.nextRef, candidate + 1);
      }
      idMap.set(origId, refId);
      const stored = { ...ref, refId, active: true };
      byId.set(refId, stored);
      byIdentity.set(identity, stored);
    }
    registryState.refs = [...byId.values()];
    return idMap;
  }

  const page = {
    label,
    spaceId,
    get targetId() {
      return resolvedTargetId;
    },
    async cdp(method, params = {}) {
      shim.ego.sendCDPMessage(JSON.stringify({ id: 99, method, params }));
      return {};
    },
    async snapshot(options = {}) {
      // Enforce public SDK option validation just like `validatePublicApiOptions("Page.snapshot")`.
      for (const key of Object.keys(options)) {
        assert.ok(
          ALLOWED_PUBLIC_SNAPSHOT_KEYS.has(key),
          `Non-public option leaked to Page.snapshot(): ${key}`,
        );
      }
      // Lazy target resolution (matches `this.#resolve()` setting `this.#targetId`).
      if (!resolvedTargetId) {
        resolvedTargetId = initialTargetId;
      }
      // Activate target via `sendCDPMessage` (matches `this.#activate(page.targetId)`).
      shim.ego.sendCDPMessage(
        JSON.stringify({ method: "Target.activateTarget", params: { targetId: resolvedTargetId } }),
      );
      const { root: _root, ...sdkRest } = options;
      const snapshotScope = options.scope ?? "only_within_viewport";

      let result;
      for (let attempt = 0; ; attempt += 1) {
        const beforeDoc = host.pages.get(resolvedTargetId)?.docToken;
        result = await shim.ego.snapshot({
          ...sdkRest,
          scope: snapshotScope,
          includeActionMarks: options.includeActionMarks ?? true,
          includeStableLocator: options.includeStableLocator ?? true,
        });
        if (!navTriggered && typeof navigateDuringFirstCapture === "function") {
          navTriggered = true;
          navigateDuringFirstCapture();
        }
        const afterDoc = host.pages.get(resolvedTargetId)?.docToken;
        if (beforeDoc === afterDoc) break;
        if (attempt >= 2) throw new Error("Page changed during snapshot");
      }

      const currentDoc = host.pages.get(resolvedTargetId)?.docToken || "doc";
      const nativeRefs = (result.refs || []).map((r) => ({ ...r, docToken: currentDoc }));
      const idMap = registerRefs(nativeRefs, snapshotScope === "full_page");
      const rewritten = rewriteSnapshotRefIds(result.content || "", idMap);
      return `[${label}]\n${rewritten}`;
    },
    async click(refArg) {
      const entry = resolveRef(refArg);
      host.actionLog.push({ op: "click", targetId: resolvedTargetId, ref: refArg, entry });
      return entry;
    },
    async fill(refArg, value) {
      const entry = resolveRef(refArg);
      refValues.set(entry.backendNodeId, String(value));
      host.actionLog.push({
        op: "fill",
        targetId: resolvedTargetId,
        ref: refArg,
        value: String(value),
        entry,
      });
      return entry;
    },
    getFilledValue(backendNodeId) {
      return refValues.get(backendNodeId);
    },
    getRegistrySnapshot() {
      return structuredClone(registryState);
    },
  };
  return page;
}

function makeLargePage(label, changedButtonText, extraLines = [], docToken = "doc-1") {
  const filler = Array.from({ length: 24 }, (_, i) => `  paragraph "Row filler item number ${i} keeping tree big"`);
  const content = [
    "root",
    `  heading "${label}"`,
    `  button "${changedButtonText}" [ref=1, loc=role:button[name="${changedButtonText}"]]`,
    '  textField "Task Title" value="" [ref=2, loc=role:textField[name="Task Title"]]',
    ...extraLines,
    ...filler,
    "",
  ].join("\n");
  const refs = [
    { refId: 1, backendNodeId: 101, role: "button", name: changedButtonText, docToken },
    { refId: 2, backendNodeId: 102, role: "textField", name: "Task Title", docToken },
  ];
  return { content, refs, docToken };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("1. sole-source pageDelta drives SDK click and fill with newly returned refs after DOM change", async () => {
  const host = await startMockNativeHost({ label: "sole" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("Lab", "Save Draft"));
    const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

    // First call: baseline full snapshot with pageDelta=true, includeRefs=true, diff=true.
    const first = await pageDelta(page);
    assert.ok(first.startsWith("[p1]\nroot\n"), `Expected header + full root, got:\n${first}`);
    const firstSnapReq = host.rpcLog.filter((r) => r.method === "snapshot")[0];
    assert.equal(firstSnapReq.params.options.diff, true);
    assert.equal(firstSnapReq.params.options.includeRefs, true);
    assert.equal(firstSnapReq.params.options.pageDelta, true);
    assert.equal(firstSnapReq.params.options.targetId, "T1");
    assert.equal(firstSnapReq.params.options.scope, "full_page");
    assert.equal(firstSnapReq.params.options.resetBaseline, undefined);

    // Mutate tree: replace button and add a brand-new input ref=3.
    const updated = makeLargePage("Lab", "Publish Now", [
      '  textField "Release Note" value="" [ref=3, loc=role:textField[name="Release Note"]]',
    ]);
    updated.refs.push({
      refId: 3,
      backendNodeId: 103,
      role: "textField",
      name: "Release Note",
      docToken: "doc-1",
    });
    host.setPageState("T1", updated);

    const delta = await pageDelta(page);
    assert.match(delta, /^\[p1\]\n\[diff \+2 -1\]\n/);
    // Added lines keep actionable refs; deleted line loses its ref metadata.
    assert.match(delta, /\+   button "Publish Now" \[ref=1,/);
    assert.match(delta, /\+   textField "Release Note" value="" \[ref=3,/);
    assert.equal(delta.includes('-   button "Save Draft" [ref='), false);
    assert.ok(delta.includes('-   button "Save Draft"'));

    // Real click & fill using refs from the delta response alone!
    await page.fill("@3", "v1.2 notes");
    await page.click("@1");
    assert.equal(page.getFilledValue(103), "v1.2 notes");
    assert.equal(host.actionLog.length, 2);
    assert.equal(host.actionLog[0].entry.backendNodeId, 103);
    assert.equal(host.actionLog[1].entry.backendNodeId, 101);
  } finally {
    await shim.close();
    await host.close();
  }
});

test("pageFind resets the matching delta baseline only on explicit request", async () => {
  const host = await startMockNativeHost({ label: "find" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const {pageDelta, pageFind} = createRoundHelpers(shim);
    const opts = {includeStableLocator:false};
    const page = createSdkLikePage({shim, host, initialTargetId:"T1"});
    host.setPageState("T1", makeLargePage("Lab", "New item"));
    await pageDelta(page, opts);
    host.setPageState("T1", makeLargePage("Lab", "Save Draft"));
    const excerpt = await pageFind(page, "Save Draft", {exact:true});
    assert.equal(excerpt.excerpts.length, 1);
    const changes = await pageDelta(page, opts);
    assert.match(changes, /-   button "New item"/);
    assert.match(changes, /\+   button "Save Draft"/);
    const fresh = await pageFind(page, "Save Draft", {exact:true, startDelta:true});
    assert.equal(fresh.groups, 1);
    assert.match(fresh.excerpts[0], /button "Save Draft" \[ref=1/);
    assert.doesNotMatch(fresh.excerpts[0], /textField "Task Title"/);
    assert.equal(host.rpcLog.filter(r => r.method === "snapshot").at(-1).params.options.resetBaseline, true);
    await page.click("@1");
    assert.equal(host.actionLog.length, 1);
    assert.equal(await pageDelta(page, opts), "[p1]\n[unchanged]");
    assert.match(await pageDelta(page, {...opts, reset:true}), /textField "Task Title"/);
    await assert.rejects(pageFind(page, "Save Draft", {startDelta:1}), TypeError);
  } finally {
    await shim.close();
    await host.close();
  }
});

test("2. [unchanged] delta preserves complete actionable refs via includeRefs: true", async () => {
  const host = await startMockNativeHost({ label: "unchanged" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("Stable", "Submit"));
    const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

    await pageDelta(page);
    const second = await pageDelta(page);
    assert.equal(second, "[p1]\n[unchanged]");

    const secondReq = host.rpcLog.filter((r) => r.method === "snapshot")[1];
    assert.equal(secondReq.params.options.includeRefs, true);
    assert.equal(secondReq.params.options.pageDelta, true);

    // Because `includeRefs: true` sent full refs, `registry.replace()` kept @1 and @2 live!
    await page.fill("@2", "still-actionable");
    await page.click("@1");
    assert.equal(page.getFilledValue(102), "still-actionable");
    assert.equal(host.actionLog.length, 2);
  } finally {
    await shim.close();
    await host.close();
  }
});

test("3. repeated calls and throwing/aborted call do not leak ALS state", async () => {
  const host = await startMockNativeHost({
    label: "als",
    onSnapshot({ opts, replyErr }) {
      if (opts.pageDelta === true && opts.scope === "subtree") {
        replyErr("Simulated snapshot abort", "EGO_SNAPSHOT_FAILED");
        return true;
      }
      return false;
    },
  });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("ALS", "Go"));
    const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

    await pageDelta(page);
    await assert.rejects(
      () => pageDelta(page, { scope: "subtree", root: "@1" }),
      /Simulated snapshot abort/,
    );

    // Subsequent plain `page.snapshot()` MUST NOT inherit pageDelta/diff/resetBaseline.
    const plain = await page.snapshot({ scope: "full_page" });
    assert.ok(plain.startsWith("[p1]\nroot\n"));
    const snapReqs = host.rpcLog.filter((r) => r.method === "snapshot");
    const lastPlainReq = snapReqs[snapReqs.length - 1];
    assert.equal(lastPlainReq.params.options.pageDelta, undefined);
    assert.equal(lastPlainReq.params.options.diff, undefined);
    assert.equal(lastPlainReq.params.options.resetBaseline, undefined);

    // And a plain `page.snapshot()` returning text starting with `- ` is untouched.
    host.setPageState("T1", {
      content: 'root\n- button "Keep My Ref" [ref=1, loc=role:button[name="Keep My Ref"]]\n',
      refs: [{ refId: 1, backendNodeId: 101, role: "button", name: "Keep My Ref" }],
    });
    const fullWithDash = await page.snapshot({ scope: "full_page" });
    assert.ok(fullWithDash.includes('- button "Keep My Ref" [ref=1,'));
  } finally {
    await shim.close();
    await host.close();
  }
});

test("4. concurrent pageDelta calls isolate targets, lazy targetId, and spaces with zero cross-talk", async () => {
  let activeInflight = 0;
  const host = await startMockNativeHost({
    label: "multi",
    onSnapshot() {
      // Stagger replies asynchronously only via normal event loop; verify options are exact.
      activeInflight += 1;
      return false;
    },
  });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", { ...makeLargePage("PageOne", "Alpha"), spaceId: 1 });
    host.setPageState("T2", { ...makeLargePage("PageTwo", "Beta"), spaceId: 1 });
    host.setPageState("T3", { ...makeLargePage("OtherSpace", "Gamma"), spaceId: 2 });

    const p1 = createSdkLikePage({ shim, host, label: "p1", spaceId: 1, initialTargetId: "T1", lazy: true });
    const p2 = createSdkLikePage({ shim, host, label: "p2", spaceId: 1, initialTargetId: "T2", lazy: true });
    const p3 = createSdkLikePage({ shim, host, label: "p3", spaceId: 2, initialTargetId: "T3" });

    assert.equal(p1.targetId, undefined, "page starts lazy before first snapshot");
    assert.equal(p2.targetId, undefined, "page starts lazy before first snapshot");

    const [r1, r2] = await Promise.all([pageDelta(p1), pageDelta(p2)]);
    assert.ok(r1.includes('heading "PageOne"'));
    assert.ok(r2.includes('heading "PageTwo"'));
    assert.equal(activeInflight, 2);

    const firstTwo = host.rpcLog.filter((r) => r.method === "snapshot");
    const targets = new Set(firstTwo.map((r) => r.params.options.targetId));
    assert.deepEqual(targets, new Set(["T1", "T2"]));
    assert.ok(firstTwo.every((r) => r.params.options.pageDelta === true));

    // Mutate only T1; T2 must remain [unchanged].
    host.setPageState("T1", { ...makeLargePage("PageOne", "Alpha-Updated"), spaceId: 1 });
    const [d1, d2] = await Promise.all([pageDelta(p1), pageDelta(p2)]);
    assert.match(d1, /^\[p1\]\n\[diff \+1 -1\]/);
    assert.equal(d2, "[p2]\n[unchanged]");

    // Mismatched task space (selected=1, p3.spaceId=2) must NOT run delta against wrong space.
    const beforeP3 = host.rpcLog.filter((r) => r.method === "snapshot").length;
    await pageDelta(p3);
    const p3Req = host.rpcLog.filter((r) => r.method === "snapshot")[beforeP3];
    assert.equal(p3Req.params.options.pageDelta, undefined);
    assert.equal(p3Req.params.options.diff, undefined);
  } finally {
    await shim.close();
    await host.close();
  }
});

test("5. navigation retry forces resetBaseline: true, deleted lines strip refs quote-aware, full snapshots never strip", async () => {
  const host = await startMockNativeHost({ label: "nav" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);

    const trickyDeleted = [
      '  button "Delete [ref=99]" [ref=7, loc=role:button[name="Delete [ref=99]"]]',
      '  textField "Bracket" [ref=4, loc=css:input[data-x="]"]]',
      '  button "Say \\"hi\\"" [ref=5, loc=role:button[name="Say \\"hi\\""]]',
      '  text "Literal [ref=42] text"',
    ];
    const trickyRefs = [
      { refId: 7, backendNodeId: 107, role: "button", name: "Delete [ref=99]", docToken: "doc-3" },
      { refId: 4, backendNodeId: 104, role: "textField", name: "Bracket", docToken: "doc-3" },
      { refId: 5, backendNodeId: 105, role: "button", name: 'Say "hi"', docToken: "doc-3" },
    ];
    host.setPageState(
      "T1",
      makeLargePage("NavLab", "Keep", trickyDeleted, "doc-1"),
    );

    const page = createSdkLikePage({
      shim,
      host,
      initialTargetId: "T1",
      navigateDuringFirstCapture: () => {
        // Simulate document commit landing during first capture -> SDK retries once!
        host.setPageState(
          "T1",
          makeLargePage("NavLab", "AfterNav", ['  button "Fresh" [ref=8, loc=role:button[name="Fresh"]]'], "doc-2"),
        );
      },
    });

    // Note: first call has a navigation commit mid-flight, so attempt 2 MUST send resetBaseline: true.
    const navRes = await pageDelta(page);
    const navReqs = host.rpcLog.filter((r) => r.method === "snapshot");
    assert.equal(navReqs.length, 2, "Expected SDK retry on mid-snapshot document change");
    assert.equal(navReqs[0].params.options.resetBaseline, undefined);
    assert.equal(navReqs[1].params.options.resetBaseline, true);
    assert.ok(navRes.startsWith("[p1]\nroot\n"));
    assert.ok(navRes.includes('button "AfterNav"'));

    // Now test quote-aware stripping on a real compact diff (fresh page so native ref numbers match).
    const quotePage = createSdkLikePage({ shim, host, label: "p1", initialTargetId: "T1" });
    const beforeState = makeLargePage("QuoteLab", "Base", trickyDeleted, "doc-3");
    beforeState.refs.push(...trickyRefs);
    host.setPageState("T1", beforeState);
    const fullBefore = await pageDelta(quotePage);
    assert.ok(fullBefore.includes('button "Delete [ref=99]" [ref=7,'));
    assert.ok(fullBefore.includes('textField "Bracket" [ref=4,'));
    assert.ok(fullBefore.includes('button "Say \\"hi\\"" [ref=5,'));

    // Remove the tricky lines and add one fresh button.
    const after = makeLargePage("QuoteLab", "Base", ['  button "NewLive" [ref=6, loc=role:button[name="NewLive"]]'], "doc-3");
    after.refs.push({ refId: 6, backendNodeId: 106, role: "button", name: "NewLive", docToken: "doc-3" });
    host.setPageState("T1", after);

    const diffRes = await pageDelta(quotePage);
    assert.match(diffRes, /^\[p1\]\n\[diff \+1 -4\]\n/);
    // Raw names & literal page text preserved verbatim, trailing `[ref=...]` stripped ONLY on `- ` lines!
    assert.ok(diffRes.includes('-   button "Delete [ref=99]"\n'));
    assert.ok(diffRes.includes('-   textField "Bracket"\n'));
    assert.ok(diffRes.includes('-   button "Say \\"hi\\""\n'));
    assert.ok(diffRes.includes('-   text "Literal [ref=42] text"\n'));
    assert.equal(diffRes.includes('[ref=4,'), false);
    assert.equal(diffRes.includes('[ref=5,'), false);
    // Live added button still has its actionable (registry-remapped) ref!
    assert.match(diffRes, /\+   button "NewLive" \[ref=8,/);
    await quotePage.click("@8");

    // True full snapshot starting with `- ` text MUST NOT be stripped.
    host.setPageState("T1", {
      docToken: "doc-4",
      content: 'root\n- button "Leading Dash" [ref=1, loc=role:button[name="Leading Dash"]]\n',
      refs: [{ refId: 1, backendNodeId: 101, role: "button", name: "Leading Dash", docToken: "doc-4" }],
    });
    const fullDash = await pageDelta(quotePage);
    assert.ok(fullDash.includes('- button "Leading Dash" [ref='));
  } finally {
    await shim.close();
    await host.close();
  }
});

test("6. options.reset = true forces a true full baseline reset and validates types", async () => {
  const host = await startMockNativeHost({ label: "reset" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("ResetLab", "Action"));
    const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

    await pageDelta(page);
    const unchanged = await pageDelta(page);
    assert.equal(unchanged, "[p1]\n[unchanged]");

    const resetOut = await pageDelta(page, { reset: true });
    assert.ok(resetOut.startsWith("[p1]\nroot\n"));
    assert.ok(resetOut.includes('button "Action" [ref=1,'));

    const resetReq = host.rpcLog.filter((r) => r.method === "snapshot")[2];
    assert.equal(resetReq.params.options.resetBaseline, true);
    assert.equal(resetReq.params.options.pageDelta, true);

    await assert.rejects(() => pageDelta(page, { reset: "yes" }), TypeError);
    await assert.rejects(() => pageDelta(page, null), TypeError);
    await assert.rejects(() => pageDelta({}, {}), TypeError);
  } finally {
    await shim.close();
    await host.close();
  }
});

test("7. low-level snapshotDiff() and default page.snapshot() stay isolated from pageDelta baselines", async () => {
  const host = await startMockNativeHost({ label: "isolate" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta, snapshotDiff } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("Iso", "Start"));
    const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

    // Prime both baselines.
    await pageDelta(page);
    const rawDiff1 = await snapshotDiff(page, { scope: "full_page" });
    assert.equal(rawDiff1.full, true);
    assert.equal(rawDiff1.pageDelta, undefined);

    // Mutate page and advance ONLY raw `snapshotDiff`.
    host.setPageState("T1", makeLargePage("Iso", "ChangedOnce"));
    const rawDiff2 = await snapshotDiff(page, { scope: "full_page" });
    assert.equal(rawDiff2.full, false);
    assert.equal(rawDiff2.refsFiltered, true); // existing default unchanged!
    assert.equal(rawDiff2.pageDelta, undefined);

    // `pageDelta` must STILL diff against its own `"Start"` baseline, not `"ChangedOnce"`.
    const deltaAfterRaw = await pageDelta(page);
    assert.match(deltaAfterRaw, /^\[p1\]\n\[diff \+1 -1\]\n/);
    assert.ok(deltaAfterRaw.includes('-   button "Start"'));
    assert.ok(deltaAfterRaw.includes('+   button "ChangedOnce"'));

    // Low-level `snapshotDiff` with no mutation must still report `[unchanged]` with refsOmitted default.
    const rawDiff3 = await snapshotDiff(page, { scope: "full_page" });
    assert.equal(rawDiff3.unchanged, true);
    assert.equal(rawDiff3.content, "[unchanged]");
    assert.equal(rawDiff3.refsOmitted, true);
    assert.deepEqual(rawDiff3.refs, []);

    // Normal `page.snapshot()` returns raw tree and leaves `pageDelta` baseline intact.
    host.setPageState("T1", makeLargePage("Iso", "ChangedTwice"));
    const plain = await page.snapshot({ scope: "full_page" });
    assert.ok(plain.startsWith("[p1]\nroot\n"));
    const deltaAfterPlain = await pageDelta(page);
    assert.ok(deltaAfterPlain.includes('-   button "ChangedOnce"'));
    assert.ok(deltaAfterPlain.includes('+   button "ChangedTwice"'));
  } finally {
    await shim.close();
    await host.close();
  }
});

test("8. honest fallback on legacy host (missing pageDelta or unknown option) and maxResultLength control probe bypass", async () => {
  // 8a: Legacy host shares baseline and omits `pageDelta: true` -> latches off & re-runs standard snapshot.
  {
    const host = await startMockNativeHost({ label: "legacy", mode: "legacy_shared" });
    const shim = await createEgoShim(host.endpoint);
    try {
      shim.ego.useTaskSpace(1);
      const { pageDelta, snapshotDiff } = createRoundHelpers(shim);
      host.setPageState("T1", makeLargePage("Legacy", "One"));
      const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

      // Prime the legacy shared baseline via snapshotDiff.
      await snapshotDiff(page, { scope: "full_page" });
      const res = await pageDelta(page);
      // Must honestly fall back to full standard snapshot, NOT return legacy [unchanged].
      assert.ok(res.startsWith("[p1]\nroot\n"), `Expected full fallback snapshot, got:\n${res}`);
      await page.click("@1");

      // Next call must skip pageDelta entirely because shim latched unsupported.
      const before = host.rpcLog.filter((r) => r.method === "snapshot").length;
      const res2 = await pageDelta(page);
      assert.ok(res2.startsWith("[p1]\nroot\n"));
      const req2 = host.rpcLog.filter((r) => r.method === "snapshot")[before];
      assert.equal(req2.params.options.pageDelta, undefined);
      assert.equal(req2.params.options.diff, undefined);
    } finally {
      await shim.close();
      await host.close();
    }
  }

  // 8b: Legacy host explicitly rejects unknown `pageDelta` option -> latches off & falls back once.
  {
    const host = await startMockNativeHost({ label: "reject", mode: "reject_unknown_option" });
    const shim = await createEgoShim(host.endpoint);
    try {
      shim.ego.useTaskSpace(1);
      const { pageDelta } = createRoundHelpers(shim);
      host.setPageState("T1", makeLargePage("Reject", "One"));
      const page = createSdkLikePage({ shim, host, initialTargetId: "T1" });

      const res = await pageDelta(page);
      assert.ok(res.startsWith("[p1]\nroot\n"));
      await page.fill("@2", "after-fallback");
      assert.equal(page.getFilledValue(102), "after-fallback");

      const before = host.rpcLog.filter((r) => r.method === "snapshot").length;
      await pageDelta(page);
      const nextReq = host.rpcLog.filter((r) => r.method === "snapshot")[before];
      assert.equal(nextReq.params.options.pageDelta, undefined);
    } finally {
      await shim.close();
      await host.close();
    }
  }

  // 8c: Unbound shim / SDK `maxResultLength` control probe never enters delta mode.
  {
    const host = await startMockNativeHost({ label: "probe" });
    const shim = await createEgoShim(host.endpoint);
    try {
      shim.ego.useTaskSpace(1);
      host.setPageState("T1", makeLargePage("Probe", "Ok"));
      const fakePage = {
        spaceId: 1,
        targetId: "T1",
        async snapshot() {
          // Simulate SDK `probeAgentControl(() => browserEgo().snapshot({ maxResultLength: 1 }))`
          await shim.ego.snapshot({ maxResultLength: 1 });
          return "[p1]\nroot\n";
        },
      };
      // Unbound helper shim falls back directly.
      const unboundHelpers = createRoundHelpers({ ego: shim.ego });
      const rUnbound = await unboundHelpers.pageDelta(fakePage);
      assert.equal(rUnbound, "[p1]\nroot\n");
      // Bound helper calling a page that triggers `maxResultLength: 1` probe MUST bypass delta mode.
      const boundHelpers = createRoundHelpers(shim);
      await boundHelpers.pageDelta(fakePage);
      const snapReqs = host.rpcLog.filter((r) => r.method === "snapshot");
      assert.equal(snapReqs.length, 2);
      for (const req of snapReqs) {
        assert.equal(req.params.options.maxResultLength, 1);
        assert.equal(req.params.options.pageDelta, undefined);
        assert.equal(req.params.options.diff, undefined);
      }
      // `installRoundHelpersOn` exposes `pageDelta` non-enumerably.
      const target = {};
      installRoundHelpersOn(target, shim);
      assert.equal(typeof target.pageDelta, "function");
      assert.equal(Object.prototype.propertyIsEnumerable.call(target, "pageDelta"), false);
    } finally {
      await shim.close();
      await host.close();
    }
  }
});

test("9. Target.activateTarget mismatch blocks delta mode even when an Enter queue is active", async () => {
  const host = await startMockNativeHost({ label: "activate" });
  const shim = await createEgoShim(host.endpoint);
  try {
    shim.ego.useTaskSpace(1);
    const { pageDelta } = createRoundHelpers(shim);
    host.setPageState("T1", makeLargePage("One", "Btn1"));
    host.setPageState("T2", makeLargePage("Two", "Btn2"));

    // Start an Enter keyDown on session "s-other" to populate `sessionSendQueues` (size > 0).
    shim.ego.sendCDPMessage(
      JSON.stringify({
        id: 1,
        sessionId: "s-other",
        method: "Input.dispatchKeyEvent",
        params: { type: "keyDown", key: "Enter", code: "Enter", modifiers: 0 },
      }),
    );

    const mismatchedPage = {
      label: "p1",
      spaceId: 1,
      targetId: "T1",
      async snapshot() {
        // Activate T2 while `sessionSendQueues.size > 0`!
        shim.ego.sendCDPMessage(
          JSON.stringify({
            method: "Target.activateTarget",
            params: { targetId: "T2" },
          }),
        );
        const res = await shim.ego.snapshot({ scope: "full_page" });
        return `[p1]\n${res.content}`;
      },
    };
    await pageDelta(mismatchedPage);
    const req = host.rpcLog.filter((r) => r.method === "snapshot")[0];
    assert.equal(
      req.params.options.pageDelta,
      undefined,
      "Expected delta mode to be blocked when Target.activateTarget switched to T2 even with active sessionSendQueues",
    );
  } finally {
    await shim.close();
    await host.close();
  }
});
