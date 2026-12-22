/**
 * Phase 7 task isolation (`requireEphemeral` / `task_isolation_v1`) tests.
 * Uses Node 24 builtins, isolated temp dirs under `iso-stage`, and mock IPC.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import { renderDashboardHtml } from "./control-view.mjs";
import { loadDashboardConfig, saveDashboardConfig, startDashboardUiServer } from "./dashboard-ui.mjs";
import { createEgoShim } from "./ego-shim.mjs";
import { hydrateHostPolicyState, loadStartupPolicyConfig } from "./launch-my-ego.mjs";
import { PHASE7_CAPABILITIES, startMockBrowserServer } from "./mock-browser-server.mjs";
import { encodeFrame, FrameDecoder, IPC_CAPABILITIES } from "./protocol.mjs";

const STAGE_ROOT = path.resolve(import.meta.dirname, "..");

function makePipe(tag) {
  const rand = crypto.randomBytes(4).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\my-ego-iso-${tag}-${process.pid}-${rand}`
    : path.join(STAGE_ROOT, `.sock-${tag}-${process.pid}-${rand}`);
}

async function withStageTemp(tag, fn) {
  const dir = await fsp.mkdtemp(path.join(STAGE_ROOT, `.tmp-${tag}-`));
  try { return await fn(dir); }
  finally { await fsp.rm(dir, { recursive: true, force: true }); }
}

function rawHttp({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* ignore */ }
        resolve({ status: res.statusCode ?? 0, body: raw, json });
      });
    });
    req.once("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function sendRawRpc(endpoint, frames) {
  const lastId = frames[frames.length - 1].id;
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(endpoint, () => {
      for (const f of frames) sock.write(encodeFrame(f));
    });
    const dec = new FrameDecoder();
    sock.on("data", (chunk) => {
      for (const msg of dec.push(chunk)) {
        if (msg.id === lastId) { sock.destroy(); resolve(msg); }
      }
    });
    sock.once("error", reject);
  });
}

async function flush(n = 8) {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
}

function createControlDom(html, { languages = ["en-US"], confirmFn = () => true, fetchFn } = {}) {
  const byId = new Map();
  const toDataAttr = (p) => `data-${p.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  const matches = (el, sel) => {
    const s = sel.trim();
    if (el.nodeType !== 1 || !s) return false;
    if (s.startsWith("#")) return el.id === s.slice(1);
    if (s.startsWith(".")) return el.classList.contains(s.slice(1));
    const am = s.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (am) { const v = el.getAttribute(am[1]); return am[2] === undefined ? v !== null : v === am[2]; }
    return el.tagName === s.toUpperCase();
  };
  class ClassList {
    constructor(n) { this._n = n; }
    _s() { return new Set(String(this._n._attrs.get("class") || "").split(/\s+/).filter(Boolean)); }
    _save(s) { const v = [...s].join(" "); if (v) this._n._attrs.set("class", v); else this._n._attrs.delete("class"); }
    add(...a) { const s = this._s(); a.forEach((x) => x && s.add(x)); this._save(s); }
    remove(...a) { const s = this._s(); a.forEach((x) => s.delete(x)); this._save(s); }
    toggle(k, f) { const s = this._s(); const on = f !== undefined ? Boolean(f) : !s.has(k); if (on) s.add(k); else s.delete(k); this._save(s); return on; }
    contains(k) { return this._s().has(k); }
  }
  class Node {
    constructor(tag, type = 1, text = "") {
      this.tagName = String(tag).toUpperCase(); this.nodeType = type; this.children = []; this.parentNode = null;
      this._attrs = new Map(); this._listeners = new Map(); this._text = type === 3 ? String(text) : "";
      this.checked = false; this.disabled = false; this.value = ""; this.hidden = false; this.onclick = null;
      this.classList = new ClassList(this);
      this.dataset = new Proxy({}, {
        get: (_, p) => (typeof p === "string" ? this._attrs.get(toDataAttr(p)) : undefined),
        set: (_, p, v) => { if (typeof p === "string") this._attrs.set(toDataAttr(p), String(v)); return true; },
        deleteProperty: (_, p) => { if (typeof p === "string") this._attrs.delete(toDataAttr(p)); return true; },
      });
    }
    get id() { return this._attrs.get("id") || ""; }
    set id(v) { if (this.id) byId.delete(this.id); this._attrs.set("id", String(v)); if (v) byId.set(String(v), this); }
    get className() { return this._attrs.get("class") || ""; }
    set className(v) { if (v) this._attrs.set("class", String(v)); else this._attrs.delete("class"); }
    get textContent() { return this.nodeType === 3 ? this._text : (this.children.length ? this.children.map((c) => c.textContent).join("") : this._text); }
    set textContent(v) { this.children = []; this._text = v == null ? "" : String(v); }
    setAttribute(n, v) { const k = n.toLowerCase(); if (k === "id") this.id = v; else if (k === "checked") this.checked = true; else if (k === "disabled") this.disabled = true; else if (k === "value") this.value = String(v); else this._attrs.set(k, String(v)); }
    getAttribute(n) { const k = n.toLowerCase(); return k === "value" ? this.value : (this._attrs.has(k) ? this._attrs.get(k) : null); }
    removeAttribute(n) { const k = n.toLowerCase(); if (k === "disabled") this.disabled = false; if (k === "checked") this.checked = false; this._attrs.delete(k); }
    appendChild(c) { if (c) { c.parentNode = this; this.children.push(c); } return c; }
    append(...xs) { xs.forEach((x) => this.appendChild(typeof x === "string" ? new Node("#text", 3, x) : x)); }
    contains(t) { return t === this || this.children.some((c) => c.contains(t)); }
    addEventListener(t, fn) { const l = this._listeners.get(t) || []; l.push(fn); this._listeners.set(t, l); }
    dispatchEvent(t) { if (this.disabled && t === "click") return; const e = { type: t, target: this, currentTarget: this, preventDefault() {} }; if (t === "click" && this.onclick) this.onclick(e); (this._listeners.get(t) || []).forEach((fn) => fn(e)); }
    click() { this.dispatchEvent("click"); }
    focus() { doc.activeElement = this; }
    querySelectorAll(sel) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.nodeType === 1 && matches(c, sel)) out.push(c); walk(c); }); walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const root = new Node("html"), body = new Node("body"); root.appendChild(body);
  const voidTags = new Set(["meta", "link", "input", "br", "hr", "path", "rect", "circle", "line", "img"]);
  const stack = [body];
  const stripped = html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<style\b[\s\S]*?<\/style>/gi, "").replace(/<!DOCTYPE[^>]*>/i, "");
  const tokRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  for (let tok; (tok = tokRe.exec(stripped)) !== null;) {
    const [, closing, rawTag, rawAttrs, text] = tok;
    if (text !== undefined) { if (text.trim()) stack.at(-1).appendChild(new Node("#text", 3, text.trim())); continue; }
    const tag = rawTag.toLowerCase();
    if (tag === "html" || tag === "head" || tag === "body") continue;
    if (closing) { for (let i = stack.length - 1; i > 0; i -= 1) if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; } continue; }
    const el = new Node(tag);
    for (const am of rawAttrs.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g)) {
      if (am[1] !== "/") el.setAttribute(am[1], am[2] ?? am[3] ?? "");
    }
    stack.at(-1).appendChild(el);
    if (!voidTags.has(tag) && !rawAttrs.trim().endsWith("/")) stack.push(el);
  }
  body.querySelectorAll("select").forEach((s) => {
    const opts = s.querySelectorAll("option");
    const chosen = opts.find((o) => o._attrs.has("selected")) || opts[0];
    if (chosen) s.value = chosen.getAttribute("value") || chosen.textContent;
  });
  const doc = {
    documentElement: root, body, title: "", activeElement: null,
    getElementById: (id) => byId.get(id) || null, querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s), createElement: (t) => new Node(t),
    createElementNS: (_ns, t) => new Node(t), createTextNode: (t) => new Node("#text", 3, t),
  };
  const ctx = {
    document: doc, location: { pathname: "/", search: "", hash: "" },
    navigator: { language: languages[0], languages, clipboard: { writeText: async () => {} } },
    history: { replaceState() {} }, confirm: (m) => confirmFn(m), fetch: fetchFn,
    URL, URLSearchParams, Object, Array, String, Number, Boolean, JSON, RegExp, Error, Math, Promise, Set, Map,
    encodeURIComponent, decodeURIComponent, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  };
  ctx.window = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(m[1]).runInContext(ctx);
  return { doc };
}

test("task_isolation_v1: protocol constants and config defaults/fail-closed/persistence", async () => {
  assert.equal(IPC_CAPABILITIES.TASK_ISOLATION_V1, "task_isolation_v1");
  assert.ok(PHASE7_CAPABILITIES.includes("task_isolation_v1"));

  await withStageTemp("cfg", async (root) => {
    const userDataDir = path.join(root, "UserData");
    await fsp.mkdir(userDataDir, { recursive: true });
    const cfgPath = path.join(userDataDir, "my-ego-dashboard-config.json");

    const missing = await loadStartupPolicyConfig(userDataDir);
    assert.equal(missing.configStatus, "default");
    assert.equal(missing.requireEphemeral, false);

    await fsp.writeFile(cfgPath, JSON.stringify({ paused: false, defaultPolicy: "full", autoGuardEnabled: true }), "utf8");
    const absent = await loadStartupPolicyConfig(userDataDir);
    assert.equal(absent.requireEphemeral, false);

    await fsp.writeFile(cfgPath, "{bad-json", "utf8");
    const corrupt = await loadStartupPolicyConfig(userDataDir);
    assert.equal(corrupt.configStatus, "corrupt");
    assert.equal(corrupt.paused, true);
    assert.equal(corrupt.defaultPolicy, "guarded");
    assert.equal(corrupt.requireEphemeral, true);

    await fsp.writeFile(cfgPath, JSON.stringify({ paused: false, defaultPolicy: "full", requireEphemeral: "yes" }), "utf8");
    const badType = await loadStartupPolicyConfig(userDataDir);
    assert.equal(badType.configStatus, "corrupt");
    assert.equal(badType.paused, true);
    assert.equal(badType.requireEphemeral, true);

    await saveDashboardConfig(userDataDir, { defaultPolicy: "guarded", autoGuardEnabled: true, requireEphemeral: true, sensitiveDomains: ["bank"] });
    await saveDashboardConfig(userDataDir, { paused: true, autoGuardEnabled: false });
    const merged = await loadDashboardConfig(userDataDir);
    assert.equal(merged.requireEphemeral, true);
    assert.equal(merged.defaultPolicy, "guarded");
    assert.equal(merged.paused, true);
    assert.equal(merged.autoGuardEnabled, false);
    assert.deepEqual(merged.sensitiveDomains, ["bank"]);
  });
});

test("task_isolation_v1: mock host enforcement, atomic validation, role exemption, and persistence", async () => {
  const humanToken = crypto.randomBytes(32).toString("hex");
  const endpoint = makePipe("enforce");
  const mock = await startMockBrowserServer(endpoint, { phase7: true, humanToken, requireHydration: true });
  const agent = await createEgoShim(endpoint);
  const human = await createEgoShim(endpoint);
  try {
    const aHello = await agent.ego.hello({ role: "agent", agentLabel: "a1" });
    assert.ok(aHello.capabilities.includes("task_isolation_v1"));
    assert.equal(aHello.requireEphemeral, false);
    assert.equal(aHello.ephemeralSupported, true);

    const hHello = await human.ego.hello({ role: "human", humanToken });
    assert.equal(hHello.ok, true);

    assert.throws(() => human.ego.hydratePolicyState({ requireEphemeral: "yes" }), (e) => e.error_code === "EGO_INVALID_ARGUMENT");
    assert.throws(() => human.ego.setAutoGuardPolicy({ requireEphemeral: 1 }), (e) => e.error_code === "EGO_INVALID_ARGUMENT");
    const rawBad = await sendRawRpc(endpoint, [
      { id: 1, method: "hello", params: { role: "human", humanToken } },
      { id: 2, method: "hydratePolicyState", params: { paused: false, requireEphemeral: "yes" } },
    ]);
    assert.equal(rawBad.error_code, "EGO_INVALID_ARGUMENT");
    assert.equal(mock.getHostSnapshot().hydrated, false);

    const hydrated = await human.ego.hydratePolicyState({ paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: false });
    assert.equal(hydrated.ok, true);
    assert.equal(hydrated.requireEphemeral, false);

    const preExisting = await agent.ego.createTaskSpace("pre-shared");
    assert.equal(preExisting.isolation, "shared");

    assert.equal((await agent.ego.setAutoGuardPolicy({ requireEphemeral: true })).error_code, "EGO_POLICY_BLOCKED");
    const enabled = await human.ego.setAutoGuardPolicy({ requireEphemeral: true });
    assert.equal(enabled.requireEphemeral, true);

    // Pre-existing shared space stays untouched; new agent spaces enforce ephemeral.
    const list1 = await human.ego.listTaskSpaces();
    assert.equal(list1.taskSpaces.find((s) => s.id === preExisting.id).isolation, "shared");

    const forced = await agent.ego.createTaskSpace("auto-eph");
    assert.equal(forced.isolation, "ephemeral");
    assert.equal((await agent.ego.createTaskSpace("blk-shared", { isolation: "shared" })).error_code, "EGO_POLICY_BLOCKED");
    const rawLegacyShared = await sendRawRpc(endpoint, [
      { id: 1, method: "hello", params: { role: "agent", agentLabel: "raw" } },
      { id: 2, method: "createTaskSpace", params: { name: "blk-legacy", ephemeral: false } },
    ]);
    assert.equal(rawLegacyShared.error_code, "EGO_POLICY_BLOCKED");
    const rawConflict = await sendRawRpc(endpoint, [
      { id: 1, method: "hello", params: { role: "agent", agentLabel: "raw" } },
      { id: 2, method: "createTaskSpace", params: { name: "bad-c", isolation: "shared", ephemeral: true } },
    ]);
    assert.equal(rawConflict.error_code, "EGO_INVALID_ARGUMENT");

    // Human openUserWindow & manual migration unchanged; unauthorized takeover rejected.
    assert.equal((await human.ego.openUserWindow({ url: "about:blank" })).ok, true);
    assert.equal((await human.ego.createTaskSpace("human-migration", { isolation: "shared" })).isolation, "shared");
    const intrude = await createEgoShim(endpoint);
    try {
      await intrude.ego.hello({ role: "agent", agentId: "other-agent", agentLabel: "other-agent" });
      assert.equal((await intrude.ego.claimTaskSpace("pre-shared")).error_code, "EGO_TASK_SPACE_UNAVAILABLE");
    } finally { await intrude.close().catch(() => {}); }

    // Before pause, sharedAgentSpaceCount reflects pre-existing shared agent space(s).
    const beforePause = await human.ego.getHostPolicyState();
    assert.equal(beforePause.sharedAgentSpaceCount >= 1, true);

    // Survives pause/resume, defaultPolicy change, and autoGuard update omitting requireEphemeral.
    await human.ego.setPauseState({ paused: true, reason: "human_paused" });
    await human.ego.setPauseState({ paused: false });
    await human.ego.setDefaultPolicy({ policyMode: "guarded" });
    await human.ego.setAutoGuardPolicy({ autoGuardEnabled: false });
    const state = await human.ego.getHostPolicyState();
    assert.equal(state.requireEphemeral, true);
    assert.equal(state.defaultPolicy, "guarded");
    assert.equal(state.autoGuardEnabled, false);
    assert.equal(state.sharedAgentSpaceCount, 0);
  } finally {
    await agent.close().catch(() => {});
    await human.close().catch(() => {});
    await mock.close();
  }
});

test("task_isolation_v1: unsupported/OTR-unavailable host fails explicitly with zero fallback to shared", async () => {
  const humanToken = crypto.randomBytes(32).toString("hex");
  const pipeNoOtr = makePipe("no-otr");
  const pipeLegacy = makePipe("legacy-p6");
  const noOtr = await startMockBrowserServer(pipeNoOtr, { phase7: true, humanToken, ephemeralSupported: false, requireHydration: true });
  const legacy = await startMockBrowserServer(pipeLegacy, { phase6: true, humanToken });
  const human = await createEgoShim(pipeNoOtr);
  try {
    const hHello = await human.ego.hello({ role: "human", humanToken });
    assert.equal(hHello.capabilities.includes("task_isolation_v1"), false);
    assert.equal(hHello.ephemeralSupported, false);

    assert.equal((await human.ego.hydratePolicyState({ requireEphemeral: true })).error_code, "EGO_OPERATION_FAILED");
    assert.equal(noOtr.getHostSnapshot().hydrated, false);
    assert.equal((await human.ego.setAutoGuardPolicy({ requireEphemeral: true })).error_code, "EGO_OPERATION_FAILED");
    assert.equal(noOtr.getHostSnapshot().requireEphemeral, false);

    await assert.rejects(
      () => hydrateHostPolicyState({ browserPipe: pipeNoOtr, humanToken, policyConfig: { paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: true } }),
      /task_isolation_v1/,
    );
    const okUnreq = await hydrateHostPolicyState({ browserPipe: pipeNoOtr, humanToken, policyConfig: { paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: false } });
    assert.equal(okUnreq.ok, true);
    assert.equal((await human.ego.createTaskSpace("eph-fail", { isolation: "ephemeral" })).error_code, "EGO_OPERATION_FAILED");

    await assert.rejects(
      () => hydrateHostPolicyState({ browserPipe: pipeLegacy, humanToken, policyConfig: { paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: true } }),
      /task_isolation_v1/,
    );
    const legOk = await hydrateHostPolicyState({ browserPipe: pipeLegacy, humanToken, policyConfig: { paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: false } });
    assert.equal(legOk.ok, true);
    assert.equal(legOk.legacyHost, true);
  } finally {
    await human.close().catch(() => {});
    await noOtr.close();
    await legacy.close();
  }
});

test("task_isolation_v1: dashboard-ui API & control-view UX (confirm only on disable, warn shared, honest copy, unsupported 501)", async () => {
  await withStageTemp("dash", async (root) => {
    const stateDir = path.join(root, "run"), userDataDir = path.join(root, "UserData"), localAppData = path.join(root, "Local");
    const humanToken = crypto.randomBytes(32).toString("hex");
    const bPipe = makePipe("db"), rPipe = makePipe("dr"), uPipe = makePipe("du");
    const mock = await startMockBrowserServer(bPipe, { phase7: true, humanToken });
    const noOtrMock = await startMockBrowserServer(uPipe, { phase7: true, humanToken, ephemeralSupported: false });
    const dash = await startDashboardUiServer({ browserPipe: bPipe, runnerPipe: rPipe, stateDir, targetUserDataDir: userDataDir, localAppData, humanToken });
    const noOtrDash = await startDashboardUiServer({ browserPipe: uPipe, runnerPipe: rPipe, stateDir, targetUserDataDir: path.join(root, "U2"), localAppData, humanToken });
    const hdr = (d) => ({ Host: `127.0.0.1:${d.port}`, Authorization: `Bearer ${d.token}`, "Content-Type": "application/json" });
    try {
      const a = await createEgoShim(bPipe);
      await a.ego.createTaskSpace("shared-running");
      await a.close();

      const st1 = await rawHttp({ port: dash.port, reqPath: "/api/state", headers: hdr(dash) });
      assert.equal(st1.json.liveHostState.taskIsolationSupported, true);
      assert.equal(st1.json.liveHostState.requireEphemeral, false);
      assert.equal(st1.json.liveHostState.sharedAgentSpaceCount, 1);

      const enRes = await rawHttp({ port: dash.port, method: "POST", reqPath: "/api/config", headers: hdr(dash), body: JSON.stringify({ requireEphemeral: true }) });
      assert.equal(enRes.status, 200);
      assert.equal(mock.getHostSnapshot().requireEphemeral, true);
      const keepRes = await rawHttp({ port: dash.port, method: "POST", reqPath: "/api/config", headers: hdr(dash), body: JSON.stringify({ autoGuardEnabled: false }) });
      assert.equal(keepRes.status, 200);
      assert.equal((await loadDashboardConfig(userDataDir, localAppData)).requireEphemeral, true);
      assert.equal(mock.getHostSnapshot().requireEphemeral, true);

      const failRes = await rawHttp({ port: noOtrDash.port, method: "POST", reqPath: "/api/config", headers: hdr(noOtrDash), body: JSON.stringify({ requireEphemeral: true }) });
      assert.equal(failRes.status, 501);
      assert.equal((await loadDashboardConfig(path.join(root, "U2"), localAppData)).requireEphemeral, false);
      assert.equal(noOtrMock.getHostSnapshot().requireEphemeral, false);
    } finally {
      await dash.close(); await noOtrDash.close(); await mock.close(); await noOtrMock.close();
    }
  });

  // control-view synthetic DOM checks
  const html = renderDashboardHtml({ token: "t", browserPipe: "\\\\.\\pipe\\p", configPath: "C:\\c.json" });
  let confirmCalls = 0, confirmAns = false, failNextSave = false, postBodies = [];
  let statePayload = {
    ok: true, connected: true,
    liveHostState: { connected: true, nativePauseSupported: true, nativeAutoGuardSupported: true, taskIsolationSupported: true, paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: false, sharedAgentSpaceCount: 1 },
    savedPolicyState: { configStatus: "loaded", paused: false, defaultPolicy: "full", autoGuardEnabled: true, requireEphemeral: false, sensitiveDomainsCount: 1 },
    drift: { any: false, requireEphemeral: false },
    taskSpaces: [
      { id: 1, name: "s1", ownership: "agent", ownerRole: "agent", isolation: "shared", policyMode: "full" },
      { id: 2, name: "s2", ownership: "agent", ownerRole: "agent", isolation: "ephemeral", policyMode: "full" },
      { id: 3, name: "s3", ownership: "agent", ownerRole: "agent", policyMode: "full" },
    ],
  };
  const cfgPayload = { ok: true, autoGuardEnabled: true, defaultPolicy: "full", sensitiveDomains: ["bank"] };
  const dom = createControlDom(html, {
    languages: ["en-US"], confirmFn: () => { confirmCalls += 1; return confirmAns; },
    fetchFn: async (url, init = {}) => {
      if (url === "/api/config" && (init.method || "GET") === "GET") return { ok: true, status: 200, json: async () => cfgPayload };
      if (url === "/api/state") return { ok: true, status: 200, json: async () => statePayload };
      if (url === "/api/config" && init.method === "POST") {
        if (failNextSave) return { ok: false, status: 501, json: async () => ({ ok: false, error: "task_isolation_v1 unsupported" }) };
        const b = JSON.parse(init.body);
        postBodies.push(b);
        statePayload = { ...statePayload, liveHostState: { ...statePayload.liveHostState, requireEphemeral: b.requireEphemeral }, savedPolicyState: { ...statePayload.savedPolicyState, requireEphemeral: b.requireEphemeral } };
        return { ok: true, status: 200, json: async () => ({ ok: true, requireEphemeral: b.requireEphemeral }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await flush();
  const chk = dom.doc.getElementById("requireEphemeralChk");
  assert.ok(chk); assert.equal(chk.checked, false);
  assert.equal(dom.doc.getElementById("sharedTasksWarn").classList.contains("hidden"), false);
  assert.ok(dom.doc.getElementById("spacesBody").querySelector('[data-isolation="shared"]'));
  assert.ok(dom.doc.getElementById("spacesBody").querySelector('[data-isolation="ephemeral"]'));
  assert.ok(dom.doc.getElementById("spacesBody").querySelector('[data-isolation="unknown"]'));
  const isoCopy = dom.doc.getElementById("isolationModeLabel").textContent;
  assert.match(isoCopy, /Applies only to new tasks/i);
  assert.match(isoCopy, /not an OS sandbox/i);
  assert.match(isoCopy, /do not guarantee complete erasure/i);

  // Absent requireEphemeral keeps prior choice across reload/update and omits from POST /api/config.
  dom.doc.querySelector('[data-lang-choice="zh"]').click();
  assert.match(dom.doc.getElementById("isolationModeLabel").textContent, /并非系统级沙箱/);
  assert.match(dom.doc.getElementById("isolationModeLabel").textContent, /不保证彻底清除/);
  dom.doc.querySelector('[data-lang-choice="en"]').click();

  // Absent requireEphemeral omits the flag when saving unrelated settings.
  dom.doc.getElementById("saveConfigBtn").click(); await flush();
  assert.equal("requireEphemeral" in postBodies[0], false);

  // Enabling requires NO confirm; disabling calls confirm and cancelling sends no POST.
  chk.checked = true; chk.dispatchEvent("change");
  dom.doc.getElementById("saveConfigBtn").click(); await flush();
  assert.equal(confirmCalls, 0);
  const postsBeforeCancel = postBodies.length;
  chk.checked = false; chk.dispatchEvent("change");
  dom.doc.getElementById("saveConfigBtn").click(); await flush();
  assert.equal(confirmCalls, 1);
  assert.equal(postBodies.length, postsBeforeCancel);
  assert.equal(chk.checked, true);
  assert.equal(statePayload.liveHostState.requireEphemeral, true);
  assert.match(dom.doc.getElementById("configStatus").textContent, /cancel/i);

  // Save failure on enable reverts checkbox and shows error in #configStatus.
  confirmAns = true; chk.checked = false; chk.dispatchEvent("change");
  dom.doc.getElementById("saveConfigBtn").click(); await flush();
  failNextSave = true; chk.checked = true; chk.dispatchEvent("change");
  dom.doc.getElementById("saveConfigBtn").click(); await flush();
  assert.equal(chk.checked, false);
  assert.match(dom.doc.getElementById("configStatus").textContent, /unsupported/i);
});
