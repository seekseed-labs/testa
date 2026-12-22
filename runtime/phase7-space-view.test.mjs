/**
 * Focused tests for Phase 7 Control View (`control-view.mjs`) usability,
 * human-window vs agent-task differentiation, zh/en copy, opaque ID cleanup,
 * isolation confirmation, and mobile/dark CSS rules.
 *
 * Uses only Node.js builtins and synthetic fixtures (no real browser/network).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";

import { renderDashboardHtml } from "./control-view.mjs";

function extractScripts(html) {
  const out = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

function extractStyles(html) {
  const out = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

function toDataAttr(propName) {
  return `data-${propName.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

function matchesSelector(el, sel) {
  const s = sel.trim();
  if (!s || el.nodeType !== 1) return false;
  if (s.startsWith("#")) return el.id === s.slice(1);
  if (s.startsWith(".")) return el.classList.contains(s.slice(1));
  const attrMatch = s.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
  if (attrMatch) {
    const val = el.getAttribute(attrMatch[1]);
    return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
  }
  return el.tagName === s.toUpperCase();
}

function createSyntheticDom(html, { languages = ["en-US"], confirmFn = () => true, fetchFn } = {}) {
  const byId = new Map();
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
      this.tagName = String(tag).toUpperCase();
      this.nodeType = type;
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._listeners = new Map();
      this._text = type === 3 ? String(text) : "";
      this.checked = false;
      this.disabled = false;
      this.value = "";
      this.hidden = false;
      this.onclick = null;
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
    get title() { return this._attrs.get("title") || ""; }
    set title(v) { this._attrs.set("title", String(v)); }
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
    querySelectorAll(sel) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.nodeType === 1 && matchesSelector(c, sel)) out.push(c); walk(c); }); walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const root = new Node("html"), body = new Node("body");
  root.appendChild(body);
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
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const code of extractScripts(html)) new vm.Script(code).runInContext(ctx);
  return { doc };
}

async function flush(n = 8) {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
}

test("human windows avoid duplicate #123 #123, omit agent controls, and separate counts accurately", async () => {
  const html = renderDashboardHtml({ token: "t", browserPipe: "\\\\.\\pipe\\p", configPath: "C:\\c.json" });
  const actionPosts = [];
  const statePayload = {
    ok: true,
    connected: true,
    liveDefaultPolicy: "full",
    liveHostState: {
      connected: true,
      nativePauseSupported: true,
      nativeAutoGuardSupported: true,
      taskIsolationSupported: true,
      paused: false,
      hydrated: true,
      hydrationRequired: true,
      defaultPolicy: "full",
      autoGuardEnabled: true,
      requireEphemeral: true,
      activeAgentSpaceCount: 1,
      revokedByPauseCount: 1,
    },
    savedPolicyState: {
      configStatus: "loaded",
      paused: false,
      defaultPolicy: "full",
      autoGuardEnabled: true,
      requireEphemeral: true,
      sensitiveDomainsCount: 1,
    },
    drift: { paused: false, defaultPolicy: false, autoGuardEnabled: false, requireEphemeral: false, any: false },
    taskSpaces: [
      // Real human window WITHOUT createdBy (as dashboard-ui currently omits createdBy)
      {
        id: 123,
        name: "User Window #123",
        profileName: "Default",
        ownership: "user",
        ownerRole: "human",
        title: "User Window #123",
        url: "",
        policyMode: "full",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
      // Human window with huge opaque numeric ID
      {
        id: 9876543210,
        name: "User Window #9876543210",
        createdBy: "user",
        profileName: "Work",
        ownership: "user",
        ownerRole: "human",
        title: "User Window #9876543210",
        url: "",
        policyMode: "full",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
      // Active agent task with duplicate trailing ID and opaque long ID
      {
        id: 1765432109876,
        name: "shop-task #1765432109876",
        profileName: "Default",
        ownership: "agent",
        ownerRole: "agent",
        title: "Cart",
        url: "https://shop.example/cart",
        policyMode: "full",
        isolation: "ephemeral",
        captureNetwork: { enabled: true, entryCount: 2, totalBytes: 512 },
      },
      // Agent task taken over by human (NOT a human-created window!)
      {
        id: 42,
        name: "Task 42",
        profileName: "Default",
        ownership: "agentDelegatedToUser",
        ownerRole: "human",
        userControlReason: "human_dashboard_takeover",
        title: "TaskSpace 42",
        url: "https://example.test/form",
        policyMode: "guarded",
        isolation: "shared",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
      // Stopped by pause
      {
        id: 77,
        name: "old-job",
        ownership: "agentDelegatedToUser",
        ownerRole: "human",
        revokedByPause: true,
        userControlReason: "human_paused_revoked",
        title: "Old job",
        url: "",
        policyMode: "full",
        isolation: "shared",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
      // Stopped (non-pause revoke)
      {
        id: 88,
        name: "ended-job",
        ownership: "agentDelegatedToUser",
        ownerRole: "human",
        revoked: true,
        userControlReason: "human_revoked",
        title: "Ended",
        url: "",
        policyMode: "full",
        isolation: "shared",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
    ],
  };

  let confirmMsg = "";
  const dom = createSyntheticDom(html, {
    languages: ["zh-CN"],
    confirmFn: (m) => { confirmMsg = m; return true; },
    fetchFn: async (url, init = {}) => {
      if (url === "/api/config" && (init.method || "GET") === "GET") {
        return { ok: true, status: 200, json: async () => ({ ok: true, autoGuardEnabled: true, defaultPolicy: "full", requireEphemeral: true, sensitiveDomains: ["bank"] }) };
      }
      if (url === "/api/state") return { ok: true, status: 200, json: async () => statePayload };
      if (url === "/api/task-spaces/action") {
        actionPosts.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  await flush();

  const tbody = dom.doc.getElementById("spacesBody");
  const rows = tbody.querySelectorAll("tr");
  assert.equal(rows.length, 6);

  // Check human window #123: NO duplicate "#123 #123", classified as human_window, NO owner/policy buttons.
  const win123 = rows.find((r) => r.getAttribute("data-space-id") === "123");
  assert.ok(win123);
  assert.equal(win123.getAttribute("data-space-kind"), "human_window");
  assert.equal(win123.classList.contains("is-human-window"), true);
  assert.doesNotMatch(win123.textContent, /#123\s*#123/);
  assert.doesNotMatch(win123.textContent, /User Window/i);
  assert.match(win123.textContent, /你的窗口/);
  assert.match(win123.textContent, /仅限本人/);
  assert.match(win123.textContent, /个人窗口（不限制）/);
  assert.match(win123.textContent, /不适用/);
  assert.equal(win123.querySelector("td").getAttribute("data-label"), "窗口");
  assert.equal(win123.querySelector('[data-focus-key="123:owner"]'), null);
  assert.equal(win123.querySelector('[data-focus-key="123:policy"]'), null);
  assert.ok(win123.querySelector('[data-focus-key="123:close"]'));
  assert.equal(win123.querySelector('[data-isolation="shared"]'), null);

  // Check opaque huge ID window: short display (#…3210), full ID preserved in data-space-id & title.
  const winHuge = rows.find((r) => r.getAttribute("data-space-id") === "9876543210");
  assert.ok(winHuge);
  assert.match(winHuge.textContent, /#…3210/);
  assert.equal(winHuge.textContent.includes("9876543210"), false);
  assert.match(winHuge.querySelector(".cell-title").title, /9876543210/);

  // Closing human window passes REAL numeric ID (9876543210) to API and uses short ID in confirm.
  winHuge.querySelector('[data-focus-key="9876543210:close"]').click();
  await flush();
  assert.match(confirmMsg, /你的窗口.*#…3210/);
  assert.deepEqual(actionPosts[0], { taskSpaceId: 9876543210, action: "close" });

  // Active agent task #1765432109876: duplicate trailing ID stripped, huge ID shortened, temp profile badge honest.
  const agentHuge = rows.find((r) => r.getAttribute("data-space-id") === "1765432109876");
  assert.ok(agentHuge);
  assert.equal(agentHuge.getAttribute("data-space-kind"), "agent");
  assert.match(agentHuge.textContent, /shop-task/);
  assert.match(agentHuge.textContent, /#…9876/);
  assert.equal(agentHuge.textContent.includes("1765432109876"), false);
  assert.match(agentHuge.textContent, /临时配置/);
  assert.match(agentHuge.textContent, /默认配置/);
  assert.doesNotMatch(agentHuge.textContent, /\bDefault\b/);

  // Taken-over task #42: NOT human_window, localized "任务" / "已由你接管" / "交回自动化" / no English "TaskSpace" leak.
  const taken42 = rows.find((r) => r.getAttribute("data-space-id") === "42");
  assert.ok(taken42);
  assert.equal(taken42.getAttribute("data-space-kind"), "human_task");
  assert.doesNotMatch(taken42.textContent, /TaskSpace|\bTask\b/i);
  assert.match(taken42.textContent, /任务/);
  assert.match(taken42.textContent, /已由你接管/);
  assert.match(taken42.textContent, /交回自动化/);
  assert.match(taken42.textContent, /共享配置/);

  // Revoked tasks (#77 pause, #88 other): owner & policy buttons disabled, close enabled.
  for (const id of ["77", "88"]) {
    const r = rows.find((x) => x.getAttribute("data-space-id") === id);
    assert.ok(r);
    assert.equal(r.classList.contains("is-revoked"), true);
    assert.equal(r.querySelector(`[data-focus-key="${id}:owner"]`).disabled, true);
    assert.equal(r.querySelector(`[data-focus-key="${id}:policy"]`).disabled, true);
    assert.equal(r.querySelector(`[data-focus-key="${id}:close"]`).disabled, false);
  }
  const rev77 = rows.find((x) => x.getAttribute("data-space-id") === "77");
  const rev88 = rows.find((x) => x.getAttribute("data-space-id") === "88");
  assert.match(rev77.textContent, /因暂停已停止/);
  assert.match(rev88.textContent, /已停止/);
  assert.match(rev88.textContent, /已手动停止/);

  // Accurate counts in badge and liveStateBody (zh and en).
  assert.equal(dom.doc.getElementById("spacesCountBadge").textContent, "1 个任务 · 1 个已接管 · 2 个已停止 · 2 个窗口");
  const zhLive = dom.doc.getElementById("liveStateBody").textContent;
  assert.match(zhLive, /运行中 1 个，因暂停停止 1 个，已接管 1 个，其他已停止 1 个，个人窗口 2 个/);
  assert.match(zhLive, /必须使用临时配置/);

  dom.doc.querySelector('[data-lang-choice="en"]').click();
  const rowsEn = dom.doc.getElementById("spacesBody").querySelectorAll("tr");
  const win123En = rowsEn.find((r) => r.getAttribute("data-space-id") === "123");
  const taken42En = rowsEn.find((r) => r.getAttribute("data-space-id") === "42");
  assert.equal(dom.doc.getElementById("spacesCountBadge").textContent, "1 task · 1 taken over · 2 stopped · 2 windows");
  assert.match(dom.doc.getElementById("liveStateBody").textContent, /1 active, 1 stopped by pause, 1 taken over, 1 stopped, 2 window\(s\)/);
  assert.match(dom.doc.getElementById("liveStateBody").textContent, /Required \(temporary profile\)/);
  assert.match(win123En.textContent, /Your window/);
  assert.doesNotMatch(win123En.textContent, /#123\s*#123/);
  assert.match(win123En.textContent, /Human-only/);
  assert.match(taken42En.textContent, /Taken over by you/);
  assert.match(taken42En.textContent, /Hand back/);
  assert.match(taken42En.textContent, /Shared profile/);
});

test("zh driftWarnings/recoveryHints translate server English strings and weakening isolation requires confirm", async () => {
  const html = renderDashboardHtml({ token: "t", browserPipe: "\\\\.\\pipe\\p", configPath: "C:\\c.json" });
  const statePayload = {
    ok: true,
    connected: true,
    liveDefaultPolicy: "guarded",
    liveHostState: {
      connected: true,
      nativePauseSupported: true,
      nativeAutoGuardSupported: true,
      taskIsolationSupported: true,
      paused: false,
      defaultPolicy: "guarded",
      autoGuardEnabled: true,
      requireEphemeral: true,
      sharedAgentSpaceCount: 2,
    },
    savedPolicyState: {
      configStatus: "loaded",
      paused: false,
      defaultPolicy: "full",
      autoGuardEnabled: true,
      requireEphemeral: false,
      sensitiveDomainsCount: 1,
    },
    drift: { paused: false, defaultPolicy: true, autoGuardEnabled: false, requireEphemeral: true, any: true },
    driftWarnings: [
      "Default policy differs: live=guarded vs saved=full.",
      "New-task isolation differs: live=ephemeral vs saved=shared.",
      "2 active shared agent task(s) remain running; requireEphemeral applies only to new tasks.",
    ],
    recoveryHints: [
      "Use `my-ego policy set <full|guarded>` or save in Dashboard to align live and saved default policy.",
      "Connected host does not advertise task_isolation_v1; enforced temporary isolation is unavailable.",
    ],
    taskSpaces: [],
  };

  let confirmCalls = 0;
  let confirmResult = false;
  let postCount = 0;
  const dom = createSyntheticDom(html, {
    languages: ["zh-CN"],
    confirmFn: () => { confirmCalls += 1; return confirmResult; },
    fetchFn: async (url, init = {}) => {
      if (url === "/api/config" && (init.method || "GET") === "GET") {
        return { ok: true, status: 200, json: async () => ({ ok: true, autoGuardEnabled: true, defaultPolicy: "guarded", requireEphemeral: false, sensitiveDomains: ["bank"] }) };
      }
      if (url === "/api/state") return { ok: true, status: 200, json: async () => statePayload };
      if (url === "/api/config" && init.method === "POST") {
        postCount += 1;
        return { ok: false, status: 500, json: async () => ({ ok: false, error: "write failed" }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  await flush();

  const hintsText = dom.doc.getElementById("hintsList").textContent;
  assert.match(hintsText, /默认模式不一致/);
  assert.match(hintsText, /新建任务配置不一致/);
  assert.match(hintsText, /2 个共享配置的自动化任务正在运行/);
  assert.match(hintsText, /当前浏览器版本不支持 task_isolation_v1/);
  assert.doesNotMatch(hintsText, /Default policy differs|New-task isolation differs|active shared agent task/);

  // Even when saved requireEphemeral=false, live requireEphemeral=true requires confirm before saving false!
  dom.doc.getElementById("saveConfigBtn").click();
  await flush();
  assert.equal(confirmCalls, 1);
  assert.equal(postCount, 0);
  assert.equal(dom.doc.getElementById("requireEphemeralChk").checked, true);
  assert.match(dom.doc.getElementById("configStatus").textContent, /已取消/);

  // Confirming defaultPolicy guarded->full and failing cancels cleanly back to saved baseline.
  const sel = dom.doc.getElementById("defaultPolicySel");
  sel.value = "full";
  sel.dispatchEvent("change");
  confirmResult = false;
  dom.doc.getElementById("saveConfigBtn").click();
  await flush();
  assert.equal(sel.value, "guarded", "Cancelling guarded->full must revert select value");

  // Confirming disabling isolation sends POST; on failure checkbox reverts to savedBaseline (false).
  confirmResult = true;
  const chk = dom.doc.getElementById("requireEphemeralChk");
  chk.checked = false;
  chk.dispatchEvent("change");
  dom.doc.getElementById("saveConfigBtn").click();
  await flush();
  assert.equal(postCount, 1);
  assert.equal(chk.checked, false);
  assert.match(dom.doc.getElementById("configStatus").textContent, /write failed/);

  // Optional vs required isolation copy avoids overpromising security guarantees in both languages.
  const zhIso = dom.doc.getElementById("isolationModeLabel").textContent;
  assert.match(zhIso, /允许共享配置（可选）/);
  assert.match(zhIso, /并非系统级沙箱/);
  assert.match(zhIso, /不保证彻底清除/);
  dom.doc.querySelector('[data-lang-choice="en"]').click();
  const enIso = dom.doc.getElementById("isolationModeLabel").textContent;
  assert.match(enIso, /shared allowed \(optional\)/i);
  assert.match(enIso, /not an OS sandbox/i);
  assert.match(enIso, /do not guarantee complete erasure/i);
});

test("mobile and dark UX CSS rules present without gradients or tiny fonts", () => {
  const html = renderDashboardHtml({ token: "t", browserPipe: "\\\\.\\pipe\\p", configPath: "C:\\c.json" });
  const css = extractStyles(html).join("\n");
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /tr\.is-human-window/);
  assert.match(css, /tr\.is-revoked/);
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /table\.task-table \.pill\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /table\.task-table \.cell-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.doesNotMatch(css, /(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i);
  for (const m of css.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    assert.ok(Number(m[1]) >= 12, `font-size ${m[1]}px must be >= 12px`);
  }
});
