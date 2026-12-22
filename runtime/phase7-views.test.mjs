/**
 * Synthetic contract, security, i18n, a11y, and workflow tests for Phase 7
 * staged views (`ui-shared.mjs`, `control-view.mjs`, `setup-view.mjs`).
 *
 * Uses ONLY Node.js 24 builtins (`node:test`, `node:assert/strict`, `node:vm`,
 * `node:fs`, `node:path`). Never touches real browsers, network, or profiles.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import * as shared from "./ui-shared.mjs";
import { renderDashboardHtml } from "./control-view.mjs";
import { renderOnboardHtml } from "./setup-view.mjs";

const STAGE_DIR = import.meta.dirname;
const FILES = {
  shared: path.join(STAGE_DIR, "ui-shared.mjs"),
  control: path.join(STAGE_DIR, "control-view.mjs"),
  setup: path.join(STAGE_DIR, "setup-view.mjs"),
};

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

function toDataKey(attrName) {
  return attrName
    .slice(5)
    .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function toDataAttr(propName) {
  return `data-${propName.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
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

function createSyntheticDom(html, { languages = ["en-US"], search = "", hash = "", confirmFn = () => true, fetchFn, clipboardFn } = {}) {
  const byId = new Map();
  const historyCalls = [];
  const timers = [];
  const storageHits = [];
  const consoleHits = [];

  class FakeClassList {
    constructor(node) {
      this._node = node;
    }
    _set() {
      return new Set(String(this._node._attrs.get("class") || "").split(/\s+/).filter(Boolean));
    }
    _save(set) {
      const val = Array.from(set).join(" ");
      if (val) this._node._attrs.set("class", val);
      else this._node._attrs.delete("class");
    }
    add(...names) {
      const s = this._set();
      for (const n of names) if (n) s.add(n);
      this._save(s);
    }
    remove(...names) {
      const s = this._set();
      for (const n of names) s.delete(n);
      this._save(s);
    }
    toggle(name, force) {
      const s = this._set();
      const shouldAdd = force !== undefined ? Boolean(force) : !s.has(name);
      if (shouldAdd) s.add(name);
      else s.delete(name);
      this._save(s);
      return shouldAdd;
    }
    contains(name) {
      return this._set().has(name);
    }
  }

  class FakeNode {
    constructor(tagName, nodeType = 1, text = "") {
      this.tagName = String(tagName).toUpperCase();
      this.nodeType = nodeType;
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._listeners = new Map();
      this._text = nodeType === 3 ? String(text) : "";
      this.checked = false;
      this.disabled = false;
      this.value = "";
      this.open = false;
      this.hidden = false;
      this.onclick = null;
      this.classList = new FakeClassList(this);
      this.dataset = new Proxy({}, {
        get: (_, prop) => (typeof prop === "string" ? this._attrs.get(toDataAttr(prop)) : undefined),
        set: (_, prop, val) => {
          if (typeof prop === "string") this._attrs.set(toDataAttr(prop), String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          if (typeof prop === "string") this._attrs.delete(toDataAttr(prop));
          return true;
        },
      });
    }
    get id() { return this._attrs.get("id") || ""; }
    set id(v) {
      if (this.id) byId.delete(this.id);
      this._attrs.set("id", String(v));
      if (v) byId.set(String(v), this);
    }
    get className() { return this._attrs.get("class") || ""; }
    set className(v) {
      if (v) this._attrs.set("class", String(v));
      else this._attrs.delete("class");
    }
    get title() { return this._attrs.get("title") || ""; }
    set title(v) { this._attrs.set("title", String(v)); }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      const str = v === null || v === undefined ? "" : String(v);
      this.children = [];
      this._text = str;
    }
    setAttribute(name, val) {
      const k = String(name).toLowerCase();
      const s = String(val);
      if (k === "id") this.id = s;
      else if (k === "checked") this.checked = true;
      else if (k === "disabled") this.disabled = true;
      else if (k === "value") this.value = s;
      else this._attrs.set(k, s);
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === "value") return this.value;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === "disabled") this.disabled = false;
      if (k === "checked") this.checked = false;
      this._attrs.delete(k);
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...items) {
      for (const item of items) {
        this.appendChild(typeof item === "string" ? new FakeNode("#text", 3, item) : item);
      }
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) if (c.contains(target)) return true;
      return false;
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    dispatchEvent(type) {
      if (this.disabled && type === "click") return;
      const evt = { type, target: this, currentTarget: this, preventDefault() {} };
      if (type === "click" && typeof this.onclick === "function") this.onclick(evt);
      for (const fn of this._listeners.get(type) || []) fn(evt);
    }
    click() { this.dispatchEvent("click"); }
    focus() { doc.activeElement = this; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.nodeType === 1 && matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const root = new FakeNode("html");
  const body = new FakeNode("body");
  root.appendChild(body);

  // Minimal parser for static SSR tags + attributes + nested structure.
  const voidTags = new Set(["meta", "link", "input", "br", "hr", "path", "rect", "circle", "line", "img"]);
  const stack = [body];
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<!DOCTYPE[^>]*>/i, "");
  const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let tok;
  while ((tok = tokenRe.exec(stripped)) !== null) {
    const [, closing, rawTag, rawAttrs, text] = tok;
    if (text !== undefined) {
      if (text.trim()) stack[stack.length - 1].appendChild(new FakeNode("#text", 3, text.trim()));
      continue;
    }
    const tag = rawTag.toLowerCase();
    if (tag === "html" || tag === "head" || tag === "body") continue;
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = new FakeNode(tag);
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      const name = am[1];
      const val = am[2] ?? am[3] ?? "";
      if (name === "/") continue;
      if (name.startsWith("data-") && toDataKey(name)) el.setAttribute(name, val);
      else el.setAttribute(name, val);
    }
    if (tag === "select" && el.value === "") {
      // Initial value gets set from first/selected option on close; handled below.
    }
    stack[stack.length - 1].appendChild(el);
    if (!voidTags.has(tag) && !rawAttrs.trim().endsWith("/")) stack.push(el);
  }
  for (const sel of body.querySelectorAll("select")) {
    const opts = sel.querySelectorAll("option");
    const chosen = opts.find((o) => o._attrs.has("selected")) || opts[0];
    if (chosen) sel.value = chosen.getAttribute("value") || chosen.textContent;
  }

  const doc = {
    documentElement: root,
    body,
    title: "",
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (t) => new FakeNode("#text", 3, t),
  };

  const loc = { pathname: "/", search, hash };
  const makeTrap = (label) => new Proxy({}, {
    get: () => { storageHits.push(label); throw new Error(`${label} is forbidden`); },
    set: () => { storageHits.push(label); throw new Error(`${label} is forbidden`); },
  });
  const trapConsole = Object.freeze({
    log: (...a) => consoleHits.push(["log", a]),
    info: (...a) => consoleHits.push(["info", a]),
    warn: (...a) => consoleHits.push(["warn", a]),
    error: (...a) => consoleHits.push(["error", a]),
    debug: (...a) => consoleHits.push(["debug", a]),
  });

  const ctx = {
    document: doc,
    location: loc,
    navigator: {
      language: languages[0] || "en-US",
      languages,
      clipboard: { writeText: clipboardFn || (async () => {}) },
    },
    history: {
      replaceState: (_s, _t, url) => {
        historyCalls.push(url);
        const parsed = new URL(url, "http://127.0.0.1");
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
        loc.hash = parsed.hash;
      },
    },
    localStorage: makeTrap("localStorage"),
    sessionStorage: makeTrap("sessionStorage"),
    indexedDB: makeTrap("indexedDB"),
    console: trapConsole,
    URL,
    URLSearchParams,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    RegExp,
    Error,
    Math,
    Promise,
    Set,
    Map,
    encodeURIComponent,
    decodeURIComponent,
    confirm: (msg) => confirmFn(msg),
    fetch: fetchFn || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })),
    setTimeout: (fn) => {
      const id = timers.length + 1;
      timers.push({ id, type: "timeout", fn, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: (fn) => {
      const id = timers.length + 1;
      timers.push({ id, type: "interval", fn, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const code of extractScripts(html)) {
    new vm.Script(code).runInContext(ctx);
  }
  return { ctx, doc, loc, historyCalls, timers, storageHits, consoleHits };
}

async function flush(n = 8) {
  for (let i = 0; i < n; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

test("import hygiene, exports, CSS/a11y rules, and zero remote assets/sinks", () => {
  assert.equal(typeof shared.escapeHtml, "function");
  assert.equal(typeof shared.escapeInlineJson, "function");
  assert.equal(typeof shared.serializeBoot, "function");
  assert.equal(typeof shared.renderPageShell, "function");
  assert.equal(typeof shared.renderBrandMark, "function");
  assert.equal(typeof renderDashboardHtml, "function");
  assert.equal(typeof renderOnboardHtml, "function");

  for (const key of ["control", "setup"]) {
    const src = fs.readFileSync(FILES[key], "utf8");
    const imports = [...src.matchAll(/import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(imports, ["./ui-shared.mjs"], `${key}-view.mjs must import ONLY ./ui-shared.mjs`);
    assert.doesNotMatch(src, /\brequire\s*\(|\bimport\s*\(/);
  }

  for (const [name, html] of [
    ["control", renderDashboardHtml({ token: "t", browserPipe: "\\\\.\\pipe\\p", configPath: "C:\\c.json" })],
    ["setup", renderOnboardHtml({ token: "t", extensionDir: "C:\\ext", targetUserDataDir: "C:\\u", appBoundNote: "note" })],
  ]) {
    const styles = extractStyles(html).join("\n");
    const scripts = extractScripts(html).join("\n");

    // No gradients, no remote URLs/CDNs, dark mode + responsive + focus-visible + reduced-motion.
    assert.doesNotMatch(styles, /(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i, `${name}: no CSS gradients`);
    assert.doesNotMatch(styles, /url\(\s*['"]?https?:/i, `${name}: no remote CSS url()`);
    assert.doesNotMatch(html, /<(?:link|script|img)\b[^>]*(?:src|href)=['"]https?:/i, `${name}: no remote HTML tags`);
    assert.match(styles, /prefers-color-scheme:\s*dark/, `${name}: dark theme`);
    assert.match(styles, /@media\s*\(max-width:/, `${name}: responsive media query`);
    assert.match(styles, /:focus-visible/, `${name}: visible focus`);
    assert.match(styles, /prefers-reduced-motion/, `${name}: reduced motion`);

    // Minimum readable font size (>= 12px).
    for (const m of styles.matchAll(/font-size:\s*([0-9.]+)px/g)) {
      assert.ok(Number(m[1]) >= 12, `${name}: font-size ${m[1]}px must be >= 12px`);
    }

    // Inline SVG brand mark present.
    assert.match(html, /<svg[^>]*class="brand-mark"/);

    // Zero dangerous DOM sinks, Web Storage, or console calls.
    assert.doesNotMatch(scripts, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
    assert.doesNotMatch(scripts, /\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b/);
    assert.doesNotMatch(scripts, /\bconsole\./);
  }
});

test("inline script syntax and hostile BOOT escaping (XSS, </script>, U+2028, U+2029, Windows paths)", () => {
  const hostileToken = "tok-</script><script>alert(1)</script>&<>\"'\u2028\u2029";
  const winPipe = "\\\\.\\pipe\\my-ego-p7-host";
  const winCfg = "C:\\Users\\Alice\\AppData\\Local\\my-ego\\UserData\\my-ego-dashboard-config.json";
  const winExt = "C:\\my-ego\\extensions\\chrome-sync-bridge";
  const hostileNote = "<b>App-Bound</b> </script>&\u2028\u2029";

  const cases = [
    ["control", renderDashboardHtml({ token: hostileToken, browserPipe: winPipe, configPath: winCfg })],
    ["setup", renderOnboardHtml({ token: hostileToken, extensionDir: winExt, targetUserDataDir: winCfg, appBoundNote: hostileNote })],
  ];

  for (const [name, html] of cases) {
    const scripts = extractScripts(html);
    assert.equal(scripts.length, 3, `${name}: expected boot + shared + page script tags`);
    const bootScript = scripts[0];

    // No raw </script>, <, >, &, U+2028, or U+2029 inside BOOT JSON script.
    assert.doesNotMatch(bootScript, /<\/script>/i);
    assert.doesNotMatch(bootScript, /[<>&\u2028\u2029]/);
    assert.match(bootScript, /\\u003c/i);
    assert.match(bootScript, /\\u003e/i);
    assert.match(bootScript, /\\u0026/i);
    assert.match(bootScript, /\\u2028/i);
    assert.match(bootScript, /\\u2029/i);

    // All inline scripts parse cleanly via vm.Script.
    for (const s of scripts) {
      assert.doesNotThrow(() => new vm.Script(s), `${name}: inline script failed vm.Script parse`);
    }

    // Boot JSON round-trips exact hostile strings and Windows backslashes.
    const ctx = { window: {} };
    vm.createContext(ctx);
    new vm.Script(bootScript).runInContext(ctx);
    assert.equal(ctx.window.__MY_EGO_BOOT__.token, hostileToken);
    if (name === "control") {
      assert.equal(ctx.window.__MY_EGO_BOOT__.browserPipe, winPipe);
      assert.equal(ctx.window.__MY_EGO_BOOT__.configPath, winCfg);
    } else {
      assert.equal(ctx.window.__MY_EGO_BOOT__.extensionDir, winExt);
      assert.equal(ctx.window.__MY_EGO_BOOT__.targetUserDataDir, winCfg);
      assert.equal(ctx.window.__MY_EGO_BOOT__.appBoundNote, hostileNote);
    }
  }
});

test("control-view: contracts, zh/en i18n, token strip, URL redaction, refresh/dirty/focus safety, drift, and safeguards", async () => {
  const secretToken = "deadbeef".repeat(8);
  const html = renderDashboardHtml({
    token: secretToken,
    browserPipe: "\\\\.\\pipe\\my-ego-test",
    configPath: "C:\\Users\\Test\\my-ego-dashboard-config.json",
  });

  // Verify all 22 original DOM IDs exist and technical paths live inside <details>.
  for (const id of [
    "pipeLabel", "configLabel", "connPill", "pausePill", "refreshBtn", "newWindowBtn",
    "resumeAllBtn", "pauseAllBtn", "liveStateCard", "liveStateBody", "savedStateCard",
    "savedStateBody", "driftBanner", "hintsList", "spacesBody", "spacesStatus",
    "autoGuardModeLabel", "autoGuardChk", "defaultPolicySel", "sensitiveDomainsBox",
    "saveConfigBtn", "configStatus",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `Missing control DOM ID: ${id}`);
  }
  const detailsMatch = html.match(/<details\b[\s\S]*?<\/details>/);
  assert.ok(detailsMatch, "Technical paths should be inside <details>");
  assert.match(detailsMatch[0], /id="pipeLabel"/);
  assert.match(detailsMatch[0], /id="configLabel"/);
  assert.match(html, /<noscript>[\s\S]*my-ego\.cmd status[\s\S]*my-ego\.cmd pause[\s\S]*my-ego\.cmd resume[\s\S]*<\/noscript>/);
  assert.match(html, /id="policyLimitNotice"/);
  const controlCss = extractStyles(html).join("\n");
  assert.match(controlCss, /@media\s*\(max-width:\s*760px\)/, "Mobile card layout media query missing");
  assert.match(controlCss, /\.task-table\s*\{[^}]*min-width:\s*0/, "Desktop task table must not force horizontal overflow");
  assert.match(controlCss, /h1\s*\{[^}]*font-size:\s*20px/, "Page title must be 20px");
  assert.match(controlCss, /html,\s*body\s*\{[^}]*font-size:\s*14\.5px/, "Body font-size must be 14-15px");
  assert.match(html, /<option value="full"[^>]*>Standard/);
  assert.match(html, /<option value="guarded"[^>]*>Restricted/);

  const calls = [];
  let resolveSlowState = null;
  let stateCallCount = 0;
  let statePayload = {
    ok: true,
    connected: true,
    liveDefaultPolicy: "full",
    liveHostState: {
      connected: true,
      protocolVersion: 7,
      capabilities: ["pause_all_v1", "native_auto_guard_v1"],
      nativePauseSupported: true,
      nativeAutoGuardSupported: true,
      paused: false,
      hydrated: true,
      hydrationRequired: true,
      defaultPolicy: "full",
      autoGuardEnabled: true,
      activeAgentSpaceCount: 2,
      revokedByPauseCount: 1,
    },
    savedPolicyState: {
      configStatus: "loaded",
      paused: false,
      defaultPolicy: "guarded",
      autoGuardEnabled: true,
      sensitiveDomainsCount: 2,
      updatedAt: "2026-12-20T00:00:00Z",
    },
    drift: { paused: false, defaultPolicy: true, autoGuardEnabled: false, any: true },
    driftWarnings: ["Default policy differs."],
    recoveryHints: ["Align policy."],
    taskSpaces: [
      {
        id: 1,
        name: "pay-task",
        ownership: "agent",
        ownerRole: "agent",
        title: "Checkout",
        url: "https://paypal.example/pay?token=SECRET123&a=1#access_token=HASHSECRET",
        policyMode: "guarded",
        policyLockedByHuman: true,
        sensitiveMatch: "paypal.com",
        autoGuarded: true,
        captureNetwork: { enabled: true, entryCount: 3, totalBytes: 2048 },
      },
      {
        id: 2,
        name: "old-task",
        ownership: "human",
        ownerRole: "human",
        revokedByPause: true,
        userControlReason: "human_paused_revoked",
        title: "Old",
        url: "https://example.test/page?foo=bar",
        policyMode: "full",
        captureNetwork: { enabled: false, entryCount: 0, totalBytes: 0 },
      },
    ],
  };
  let confirmAnswer = false;
  let resumeResPayload = { ok: true, paused: false, hydrationRequired: true, hydrated: false, note: "Hydration pending." };

  const env = createSyntheticDom(html, {
    languages: ["zh-CN", "en-US"],
    search: `?token=${secretToken}&keep=1`,
    hash: "#top",
    confirmFn: () => confirmAnswer,
    fetchFn: async (url, init = {}) => {
      calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.headers?.Authorization, `Bearer ${secretToken}`);
      assert.equal(url.includes(secretToken), false);
      if (url === "/api/config" && (init.method || "GET") === "GET") {
        return { ok: true, status: 200, json: async () => ({ ok: true, autoGuardEnabled: true, defaultPolicy: "guarded", sensitiveDomains: ["paypal.com", "bank"] }) };
      }
      if (url === "/api/state") {
        stateCallCount += 1;
        if (stateCallCount === 2) {
          return new Promise((resolve) => { resolveSlowState = () => resolve({ ok: true, status: 200, json: async () => statePayload }); });
        }
        return { ok: true, status: 200, json: async () => statePayload };
      }
      if (url === "/api/pause-all") {
        return { ok: true, status: 200, json: async () => ({ ok: true, nativePauseSupported: true, pauseGeneration: 3, pausedCount: 1 }) };
      }
      if (url === "/api/resume-all") {
        return { ok: true, status: 200, json: async () => resumeResPayload };
      }
      if (url === "/api/task-spaces/action") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error(`Unexpected endpoint: ${init.method} ${url}`);
    },
  });

  await flush();

  // Token stripped from URL, boot cleared, no storage/console leaks.
  assert.deepEqual(env.historyCalls, ["/?keep=1#top"]);
  assert.equal(env.ctx.__MY_EGO_BOOT__, undefined);
  assert.equal(env.storageHits.length, 0);
  assert.equal(env.consoleHits.length, 0);

  // zh auto-detect worked; drift banner & URL redaction & revokedByPause rendered.
  assert.equal(env.doc.documentElement.lang, "zh-CN");
  assert.equal(env.doc.getElementById("connPill").textContent, "已连接");
  assert.equal(env.doc.getElementById("pausePill").textContent, "允许执行任务");
  assert.equal(env.doc.getElementById("driftBanner").classList.contains("hidden"), false);
  const urlNode = env.doc.getElementById("spacesBody").querySelector(".task-url");
  assert.equal(urlNode.textContent, "https://paypal.example/pay?REDACTED#REDACTED");
  assert.equal(urlNode.title.includes("SECRET123"), false);
  assert.equal(urlNode.title.includes("HASHSECRET"), false);

  // Banned jargon and '?' placeholders absent in zh; honest guarded limit notice present.
  const zhLiveText = env.doc.getElementById("liveStateBody").textContent;
  const zhSavedText = env.doc.getElementById("savedStateBody").textContent;
  const zhHeroText = env.doc.getElementById("heroCard").textContent;
  const zhSpacesText = env.doc.getElementById("spacesBody").textContent;
  const zhCombined = [zhLiveText, zhSavedText, zhHeroText, zhSpacesText, env.doc.getElementById("pausePill").textContent].join(" | ");
  for (const banned of ["闸门", "已水合", "宿主", "智能体允许运行", "? 活动", "?因暂停撤销", "原生后台防护"]) {
    assert.equal(zhCombined.includes(banned), false, `Control zh copy must not contain "${banned}"`);
  }
  assert.doesNotMatch(zhLiveText, /(?:^|\s)\?(?:\s|$)/);
  assert.match(zhLiveText, /运行中 2 个，因暂停停止 1 个/);
  assert.match(zhSpacesText, /受限/);
  assert.match(env.doc.getElementById("policyLimitNotice").textContent, /受限.*部分.*无法保证拦截/);
  assert.equal(env.doc.getElementById("spacesBody").querySelector('[data-policy-mode="guarded"]') !== null, true);
  assert.equal(env.doc.getElementById("spacesBody").querySelector('[data-policy-mode="full"]') !== null, true);
  assert.equal(env.doc.getElementById("spacesBody").querySelector("td").getAttribute("data-label"), "任务");

  // Space #2 (revokedByPause) has Hand Off button disabled.
  const space2OwnerBtn = env.doc.getElementById("spacesBody").querySelector('[data-focus-key="2:owner"]');
  assert.equal(space2OwnerBtn.disabled, true);

  // Switch to en and back to zh.
  const enBtn = env.doc.querySelector('[data-lang-choice="en"]');
  enBtn.click();
  assert.equal(env.doc.documentElement.lang, "en");
  assert.equal(env.doc.getElementById("connPill").textContent, "Connected");
  assert.equal(env.doc.getElementById("pausePill").textContent, "Tasks allowed");
  assert.match(env.doc.getElementById("policyLimitNotice").textContent, /cannot guarantee blocking every payment/i);
  assert.match(env.doc.getElementById("liveStateBody").textContent, /2 active, 1 stopped by pause/);
  assert.match(env.doc.getElementById("spacesBody").textContent, /Restricted/);

  // Dirty user edits & focus preservation across overlapping refreshes.
  const domainsBox = env.doc.getElementById("sensitiveDomainsBox");
  domainsBox.value = "paypal.com\ncustom.internal";
  domainsBox.dispatchEvent("input");
  const polSel = env.doc.getElementById("defaultPolicySel");
  polSel.value = "guarded";
  polSel.dispatchEvent("change");
  const space1PolicyBtn = env.doc.getElementById("spacesBody").querySelector('[data-focus-key="1:policy"]');
  space1PolicyBtn.focus();

  env.doc.getElementById("refreshBtn").click();
  env.doc.getElementById("refreshBtn").click(); // should coalesce into queued follow-up, not overlap
  assert.equal(stateCallCount, 2, "Overlapping /api/state calls must be guarded");
  resolveSlowState();
  await flush();
  assert.equal(domainsBox.value, "paypal.com\ncustom.internal");
  assert.equal(polSel.value, "guarded");
  assert.equal(env.doc.activeElement.getAttribute("data-focus-key"), "1:policy");

  // Confirm safeguard: cancelling relax guarded->full sends NO API call.
  const beforeActionCalls = calls.filter((c) => c.url === "/api/task-spaces/action").length;
  confirmAnswer = false;
  space1PolicyBtn.click();
  await flush();
  assert.equal(calls.filter((c) => c.url === "/api/task-spaces/action").length, beforeActionCalls);

  // Pause All runs immediately (no confirm gate) and sends POST /api/pause-all.
  env.doc.getElementById("pauseAllBtn").click();
  await flush();
  assert.ok(calls.some((c) => c.url === "/api/pause-all" && c.method === "POST"));

  // Resume with hydration pending warns honestly in both en and zh.
  statePayload = {
    ...statePayload,
    liveHostState: { ...statePayload.liveHostState, paused: true, pauseReason: "human_paused", pauseGeneration: 3 },
  };
  env.doc.getElementById("refreshBtn").click();
  await flush();
  confirmAnswer = true;
  env.doc.getElementById("resumeAllBtn").click();
  await flush();
  assert.match(env.doc.getElementById("spacesStatus").textContent, /startup protection is still pending/i);
  assert.equal(env.doc.getElementById("spacesStatus").classList.contains("warn"), true);
  env.doc.querySelector('[data-lang-choice="zh"]').click();
  assert.match(env.doc.getElementById("spacesStatus").textContent, /启动保护尚未完成/);

  // Primary browser language respected when languages = ["en-US", "zh-CN"], and offline/fallback counts never show '?'.
  const enFirst = createSyntheticDom(html, {
    languages: ["en-US", "zh-CN"],
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, connected: false, taskSpaces: [] }) }),
  });
  await flush();
  assert.equal(enFirst.doc.documentElement.lang, "en");
  assert.match(enFirst.doc.getElementById("liveStateBody").textContent, /Unavailable while offline/);
  assert.doesNotMatch(enFirst.doc.getElementById("liveStateBody").textContent, /(?:^|\s)\?(?:\s|$)/);

  const fallbackCounts = createSyntheticDom(html, {
    languages: ["en-US"],
    fetchFn: async (url) => url === "/api/config"
      ? { ok: true, status: 200, json: async () => ({ ok: true, autoGuardEnabled: false, defaultPolicy: "full", sensitiveDomains: [] }) }
      : {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          connected: true,
          liveHostState: { connected: true, nativePauseSupported: true, paused: false, defaultPolicy: "full" },
          savedPolicyState: { configStatus: "default", paused: false, defaultPolicy: "full", autoGuardEnabled: false, sensitiveDomainsCount: 0 },
          taskSpaces: [
            { id: 10, name: "a", ownership: "agent", ownerRole: "agent", policyMode: "full" },
            { id: 11, name: "b", ownership: "human", ownerRole: "human", revokedByPause: true, policyMode: "full" },
          ],
        }),
      },
  });
  await flush();
  assert.match(fallbackCounts.doc.getElementById("liveStateBody").textContent, /1 active, 1 stopped by pause/);
  assert.doesNotMatch(fallbackCounts.doc.getElementById("liveStateBody").textContent, /(?:^|\s)\?(?:\s|$)/);
});

test("setup-view: contracts, deferred discovery, preview-before-write, consent invalidation, masked token, and notices", async () => {
  const secretToken = "cafebabe".repeat(8);
  const bridgeToken = "1234abcd".repeat(8);
  const html = renderOnboardHtml({
    token: secretToken,
    extensionDir: "C:\\my-ego\\extensions\\chrome-sync-bridge",
    targetUserDataDir: "C:\\Users\\Test\\AppData\\Local\\my-ego\\UserData",
    appBoundNote: "App-Bound Encryption explanation",
  });

  // SSR regression contracts from human-ux.test.mjs & phase7-migration.test.mjs.
  assert.match(html, /my-ego Setup/);
  assert.match(html, /chrome:\/\/password-manager\/settings/);
  assert.match(html, /UNENCRYPTED PLAINTEXT CSV/i);
  assert.match(html, /Sign in directly/i);
  assert.doesNotMatch(html, /\/api\/import-passwords/);
  assert.doesNotMatch(html, /copyWidevineBtn/);
  for (const id of ["chkBookmarks", "chkHistory", "chkPreferences", "chkExtensions", "chkSyncConsent", "chkSetDefault"]) {
    const m = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(m, `Expected checkbox ${id}`);
    assert.doesNotMatch(m[0], /\bchecked\b/i, `Checkbox ${id} must default unchecked`);
  }
  for (const id of [
    "startBrowserBtn", "openControlBtn", "startBrowserStatus", "cleanCmdCode", "startCmdCode", "dashCmdCode",
    "copyCleanCmdBtn", "copyStartCmdBtn", "copyDashCmdBtn",
    "targetDir", "chkBookmarks", "chkHistory", "chkPreferences", "chkExtensions",
    "chkSyncConsent", "chkSetDefault", "conflictStrategy", "refreshProfilesBtn",
    "profilesGrid", "profileStatus", "appBoundNotice", "extDirCode", "copyExtDirBtn",
    "openExtDirBtn", "startBridgeBtn", "syncedCounter", "syncedCookiesLabel",
    "bridgeCredentials", "copyPwdSettingsBtn", "pwdGuideStatus", "widevineStatus",
    "refreshWidevineBtn", "installShortcutsBtn", "enableAutostartBtn",
    "disableAutostartBtn", "shortcutStatus",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `Missing setup DOM ID: ${id}`);
  }
  // Accurate Windows CLI hints inside collapsed <details>; no false/bare commands or awkward jargon.
  assert.match(html, /id="cleanCmdCode"[^>]*>\.\\my-ego\.cmd window<\/code>/);
  assert.match(html, /id="startCmdCode"[^>]*>\.\\my-ego\.cmd start<\/code>/);
  assert.match(html, /id="dashCmdCode"[^>]*>\.\\my-ego\.cmd dashboard<\/code>/);
  assert.doesNotMatch(html, /my-ego-dashboard/);
  assert.doesNotMatch(html, /直接干净启动|独立 UserData/);
  assert.doesNotMatch(html, /id="cleanCmdCode"[^>]*>my-ego<\/code>/);
  assert.match(html, /<noscript>[\s\S]*\.\\my-ego\.cmd window[\s\S]*\.\\my-ego\.cmd dashboard[\s\S]*chrome:\/\/password-manager\/settings[\s\S]*<\/noscript>/);
  // Target dir and all 5 optional tools start collapsed inside <details>.
  const targetDetailsMatch = html.match(/<details\b[^>]*>[\s\S]*?id="targetDir"[\s\S]*?<\/details>/);
  assert.ok(targetDetailsMatch, "targetDir must live inside a <details> disclosure");
  assert.doesNotMatch(targetDetailsMatch[0].match(/<details\b[^>]*>/)[0], /\bopen\b/i);
  for (const secId of ["section-profiles", "section-cookies", "section-passwords", "section-widevine", "section-shortcuts"]) {
    const tagMatch = html.match(new RegExp(`<details\\b[^>]*id="${secId}"[^>]*>`));
    assert.ok(tagMatch, `Optional section ${secId} must be a <details> disclosure`);
    assert.doesNotMatch(tagMatch[0], /\bopen\b/i, `Optional section ${secId} must default collapsed`);
  }

  const calls = [];
  let failPreviewFor = null;
  let bridgeStatusPayload = {
    ok: true,
    active: false,
    syncedSitesCount: 0,
    transferredCookiesCount: 1,
    failedCookiesCount: 1,
    receivedCookiesCount: 2,
    domains: [],
    lastMode: "cdp",
    lastError: "1 rejected",
  };
  const env = createSyntheticDom(html, {
    languages: ["zh-CN"],
    search: `?token=${secretToken}`,
    fetchFn: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init.method || "GET", headers: init.headers || {}, body });
      assert.equal(init.headers?.Authorization, `Bearer ${secretToken}`);
      assert.equal(url.includes(secretToken), false);
      if (url === "/api/profiles") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            profiles: [
              { browser: "chrome", userDataDir: "C:\\Chrome", profileDir: "Default", name: "Main", email: "a@b.test", hasBookmarks: true, extensionCount: 2 },
              { browser: "edge", userDataDir: "C:\\Edge", profileDir: "Default", name: "Work", email: "w@b.test", hasBookmarks: false, extensionCount: 0 },
            ],
          }),
        };
      }
      if (url === "/api/sync-profile/preview") {
        if (failPreviewFor && body.browser === failPreviewFor) {
          return { ok: false, status: 500, json: async () => ({ ok: false, error: "Preview read failed" }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            plan: {
              targetUserDataDir: "C:\\MyEgo",
              resolvedTargetProfileDir: "chrome-Default",
              effectiveStrategy: "new-profile",
              collisionDetected: true,
              collisionReason: "cross_browser",
              items: {
                bookmarks: { action: "create", sourceBytes: 120 },
                history: { action: "disabled", sourceBytes: 0 },
              },
              warnings: ["Source browser appears active"],
            },
          }),
        };
      }
      if (url === "/api/sync-profile") {
        assert.equal(body.consent, true);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, report: { profileName: "Main", targetProfileDir: "chrome-Default", backups: [], warnings: [] } }),
        };
      }
      if (url === "/api/cookie-bridge/start") {
        return { ok: true, status: 200, json: async () => ({ ok: true, url: `http://127.0.0.1:43210/?token=${bridgeToken}`, port: 43210, token: bridgeToken }) };
      }
      if (url === "/api/cookie-bridge/status") {
        return { ok: true, status: 200, json: async () => bridgeStatusPayload };
      }
      if (url === "/api/widevine") {
        return { ok: true, status: 200, json: async () => ({ ok: true, installedInMyEgo: false, version: null, hint: "disabled by default" }) };
      }
      if (url === "/api/shortcuts/install") {
        return { ok: true, status: 200, json: async () => ({ ok: true, report: { shims: { binDir: "C:\\bin" } } }) };
      }
      if (url === "/api/autostart") {
        return { ok: true, status: 200, json: async () => ({ ok: true, shortcutPath: "C:\\Startup\\my-ego.lnk" }) };
      }
      throw new Error(`Unexpected endpoint: ${init.method} ${url}`);
    },
  });

  await flush();

  // Strictly deferred discovery: ZERO fetches on page load; token stripped; boot deleted.
  assert.equal(calls.length, 0, "Setup view must not auto-scan or fetch on load");
  assert.deepEqual(env.historyCalls, ["/"]);
  assert.equal(env.ctx.__MY_EGO_BOOT__, undefined);
  assert.equal(env.storageHits.length, 0);
  assert.equal(env.consoleHits.length, 0);
  assert.equal(env.doc.documentElement.lang, "zh-CN");
  assert.equal(env.doc.getElementById("copyPwdSettingsBtn").textContent, "复制 chrome://password-manager/settings");
  // No duplicate '尚未扫描' before scanning: #profilesGrid starts hidden and empty.
  assert.equal(env.doc.getElementById("profilesGrid").classList.contains("hidden"), true);
  assert.equal(env.doc.getElementById("profilesGrid").textContent, "");
  assert.equal((env.doc.getElementById("scanHint").textContent.match(/尚未扫描/g) || []).length, 1);

  // Toggle language zh -> en.
  env.doc.querySelector('[data-lang-choice="en"]').click();
  assert.equal(env.doc.documentElement.lang, "en");
  assert.equal(env.doc.getElementById("copyPwdSettingsBtn").textContent, "Copy chrome://password-manager/settings");
  assert.match(env.doc.getElementById("scanHint").textContent, /Not scanned yet/);

  // Explicit scan -> profile rendered, import disabled before preview & consent.
  env.doc.getElementById("refreshProfilesBtn").click();
  await flush();
  assert.equal(calls.filter((c) => c.url === "/api/profiles").length, 1);
  const getImportBtn = () => env.doc.getElementById("profilesGrid").querySelector(".import-profile-btn");
  const getPreviewBtn = () => env.doc.getElementById("profilesGrid").querySelector("button");
  assert.equal(getImportBtn().disabled, true);

  // Select bookmarks + preview -> shows destination, collision, warning; still disabled without consent.
  env.doc.getElementById("chkBookmarks").checked = true;
  env.doc.getElementById("chkBookmarks").dispatchEvent("change");
  getPreviewBtn().click();
  await flush();
  assert.match(env.doc.getElementById("previewPanel").textContent, /chrome-Default/);
  assert.match(env.doc.getElementById("previewPanel").textContent, /different browser/i);
  assert.equal(getImportBtn().disabled, true);

  // Check consent -> import enabled; change selection -> consent invalidated & preview stale!
  env.doc.getElementById("chkSyncConsent").checked = true;
  env.doc.getElementById("chkSyncConsent").dispatchEvent("change");
  assert.equal(getImportBtn().disabled, false);

  env.doc.getElementById("chkHistory").checked = true;
  env.doc.getElementById("chkHistory").dispatchEvent("change");
  assert.equal(env.doc.getElementById("chkSyncConsent").checked, false, "Consent must reset when selection changes");
  assert.equal(env.doc.getElementById("previewPanel").classList.contains("stale"), true);
  assert.equal(getImportBtn().disabled, true);

  // Re-preview + re-consent -> import succeeds with consent:true.
  getPreviewBtn().click();
  await flush();
  env.doc.getElementById("chkSyncConsent").checked = true;
  env.doc.getElementById("chkSyncConsent").dispatchEvent("change");
  assert.equal(getImportBtn().disabled, false);

  // Failing preview on profile B must clear/hide profile A's preview, reset consent, remove .is-previewed, and disable imports.
  failPreviewFor = "edge";
  const edgeCard = env.doc.getElementById("profilesGrid").querySelectorAll(".profile-card")[1];
  edgeCard.querySelector("button").click();
  await flush();
  assert.equal(env.doc.getElementById("previewPanel").classList.contains("hidden"), true);
  assert.equal(env.doc.getElementById("previewPanel").textContent, "");
  assert.equal(env.doc.getElementById("chkSyncConsent").checked, false);
  assert.equal(env.doc.getElementById("profilesGrid").querySelectorAll(".is-previewed").length, 0);
  for (const btn of env.doc.getElementById("profilesGrid").querySelectorAll(".import-profile-btn")) {
    assert.equal(btn.disabled, true);
  }
  assert.match(env.doc.getElementById("profileStatus").textContent, /Preview read failed/);
  failPreviewFor = null;

  // Re-preview profile A + re-consent -> import succeeds with consent:true.
  getPreviewBtn().click();
  await flush();
  env.doc.getElementById("chkSyncConsent").checked = true;
  env.doc.getElementById("chkSyncConsent").dispatchEvent("change");
  getImportBtn().click();
  await flush();
  const syncCall = calls.find((c) => c.url === "/api/sync-profile");
  assert.ok(syncCall);
  assert.equal(syncCall.body.consent, true);
  assert.deepEqual(syncCall.body.items, ["bookmarks", "history"]);
  assert.match(env.doc.getElementById("profileStatus").textContent, /Imported Main -> chrome-Default/);

  // Cookie bridge: token hidden by default, URL redacted, Reveal toggles token, partial failure honest & clears token.
  env.doc.getElementById("startBridgeBtn").click();
  await flush();
  assert.equal(env.doc.getElementById("bridgeTokenVal").textContent.includes(bridgeToken), false, "Bridge token must be masked by default");
  assert.equal(env.doc.getElementById("bridgeUrlVal").textContent.includes(bridgeToken), false, "Bridge URL must redact token");
  env.doc.getElementById("toggleBridgeTokenBtn").click();
  assert.equal(env.doc.getElementById("bridgeTokenVal").textContent, bridgeToken);
  assert.equal(env.doc.getElementById("toggleBridgeTokenBtn").getAttribute("aria-pressed"), "true");

  env.doc.getElementById("checkBridgeBtn").click();
  await flush();
  assert.match(env.doc.getElementById("bridgeCredentials").textContent, /Partial transfer: 1 written, 1 failed/);
  assert.equal(env.doc.getElementById("bridgeTokenVal").textContent, "", "Inactive bridge must clear revealed token");

  // Offline bridge failure notice.
  bridgeStatusPayload = { ...bridgeStatusPayload, lastMode: "failed_offline", transferredCookiesCount: 0, failedCookiesCount: 2, lastError: "pipe offline" };
  env.doc.getElementById("checkBridgeBtn").click();
  await flush();
  assert.match(env.doc.getElementById("bridgeCredentials").textContent, /offline/i);

  // Explicit opt-in Widevine, Shortcuts, Autostart.
  env.doc.getElementById("refreshWidevineBtn").click();
  env.doc.getElementById("installShortcutsBtn").click();
  env.doc.getElementById("enableAutostartBtn").click();
  await flush();
  assert.ok(calls.some((c) => c.url === "/api/widevine"));
  assert.ok(calls.some((c) => c.url === "/api/shortcuts/install" && c.method === "POST"));
  assert.ok(calls.some((c) => c.url === "/api/autostart" && c.method === "POST" && c.body.enabled === true));
  assert.equal(calls.some((c) => c.url.includes("import-passwords") || c.url.includes("widevine/copy")), false);
  assert.equal(calls.some((c) => c.url === "/api/start"), false, "/api/start must never run unless startBrowserBtn is clicked");
  assert.equal(calls.some((c) => c.url === "/api/open-control"), false);
});

test("setup-view: startBrowserBtn manual-only POST /api/start, alreadyRunning, errors, in-flight guard, and en/zh announcements", async () => {
  const secretToken = "feedface".repeat(8);
  const html = renderOnboardHtml({
    token: secretToken,
    extensionDir: "C:\\my-ego\\extensions\\chrome-sync-bridge",
    targetUserDataDir: "C:\\Users\\Test\\AppData\\Local\\my-ego\\UserData",
    appBoundNote: "App-Bound Encryption explanation",
  });

  for (const langCase of [
    {
      languages: ["en-US"],
      expectedLang: "en",
      openedRe: /Browser window opened/i,
      alreadyOpenedRe: /already running.*window is now open/i,
      alreadyOnlyRe: /already running/i,
      errRe: /Profile locked/i,
      netErrRe: /Disconnected|network down/i,
    },
    {
      languages: ["zh-CN"],
      expectedLang: "zh-CN",
      openedRe: /已打开 my-ego 浏览器窗口/,
      alreadyOpenedRe: /已在运行.*打开浏览器窗口/,
      alreadyOnlyRe: /已在运行/,
      errRe: /Profile locked/,
      netErrRe: /断开|network down/i,
    },
  ]) {
    const startCalls = [];
    let nextHandler = null;
    const env = createSyntheticDom(html, {
      languages: langCase.languages,
      search: `?token=${secretToken}`,
      fetchFn: async (url, init = {}) => {
        startCalls.push({ url, method: init.method || "GET", headers: init.headers || {}, rawBody: init.body });
        assert.equal(url, startCalls.length === 6 ? "/api/open-control" : "/api/start");
        assert.equal(init.method, "POST");
        assert.equal(init.headers?.Authorization, `Bearer ${secretToken}`);
        assert.equal(init.headers?.["Content-Type"], "application/json");
        assert.equal(init.body, "{}");
        return nextHandler();
      },
    });

    await flush();
    assert.equal(env.doc.documentElement.lang, langCase.expectedLang);
    assert.equal(startCalls.length, 0, "Page load must NEVER call /api/start");

    const btn = env.doc.getElementById("startBrowserBtn");
    const status = env.doc.getElementById("startBrowserStatus");
    assert.ok(btn);
    assert.equal(status.getAttribute("role"), "status");
    assert.equal(status.getAttribute("aria-live"), "polite");

    // 1. Fresh browser opened (alreadyRunning: false) + non-overlapping in-flight guard.
    let resolveFirst;
    nextHandler = () => new Promise((resolve) => {
      resolveFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, opened: true, alreadyRunning: false }) });
    });
    btn.click();
    assert.equal(startCalls.length, 1);
    assert.equal(btn.disabled, true);
    assert.equal(btn.getAttribute("aria-busy"), "true");
    // Second click while disabled does nothing.
    btn.click();
    // Even bypassing disabled attribute must not overlap due to internal guard.
    btn.disabled = false;
    btn.click();
    assert.equal(startCalls.length, 1, "Concurrent clicks must not overlap POST /api/start");
    const control = env.doc.getElementById("openControlBtn");
    assert.equal(control.disabled, true);
    control.click();
    assert.equal(startCalls.length, 1);
    resolveFirst();
    await flush();
    assert.equal(btn.disabled, false);
    assert.equal(btn.getAttribute("aria-busy"), null);
    assert.match(status.textContent, langCase.openedRe);
    assert.equal(status.classList.contains("ok"), true);

    // 2. Already running with window opened (alreadyRunning: true, opened: true).
    nextHandler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, opened: true, alreadyRunning: true }) });
    btn.click();
    await flush();
    assert.equal(startCalls.length, 2);
    assert.match(status.textContent, langCase.alreadyOpenedRe);
    assert.equal(status.classList.contains("ok"), true);

    // 3. Already running without new window (alreadyRunning: true, opened: false).
    nextHandler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, opened: false, alreadyRunning: true }) });
    btn.click();
    await flush();
    assert.equal(startCalls.length, 3);
    assert.match(status.textContent, langCase.alreadyOnlyRe);
    assert.equal(status.classList.contains("ok"), true);

    // 4. JSON error response from backend.
    nextHandler = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: "Profile locked" }) });
    btn.click();
    await flush();
    assert.equal(startCalls.length, 4);
    assert.equal(btn.disabled, false);
    assert.match(status.textContent, langCase.errRe);
    assert.equal(status.classList.contains("err"), true);

    // 5. Network failure (fetch rejects).
    nextHandler = async () => { throw new Error("fetch failed: network down"); };
    btn.click();
    await flush();
    assert.equal(startCalls.length, 5);
    assert.equal(btn.disabled, false);
    assert.match(status.textContent, langCase.netErrRe);
    assert.equal(status.classList.contains("err"), true);

    // 6. Toggle language re-translates active live-region status message.
    const otherLang = langCase.expectedLang === "en" ? "zh" : "en";
    env.doc.querySelector(`[data-lang-choice="${otherLang}"]`).click();
    assert.match(status.textContent, otherLang === "zh" ? /断开|network down/i : /Disconnected|network down/i);

    nextHandler = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, opened: true }) });
    assert.equal(control.disabled, false);
    control.click();
    assert.equal(control.disabled, true);
    assert.equal(btn.disabled, true);
    btn.click();
    await flush();
    assert.equal(startCalls.length, 6);
    assert.equal(startCalls.at(-1).url, "/api/open-control");
    assert.equal(startCalls.at(-1).rawBody, "{}");
    assert.equal(control.disabled || btn.disabled, false);
    assert.match(status.textContent, otherLang === "zh" ? /已打开控制台/ : /Dashboard opened/);
  }
});
