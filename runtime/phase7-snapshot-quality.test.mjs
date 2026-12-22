/**
 * Phase 7 snapshot quality, diff cache hygiene, frame navigation, SDK ref
 * interaction, and background-mode browser test suite.
 *
 * Offline-safe by default: when `MY_EGO_CHROME_EXE` is unset, all browser
 * launch tests skip cleanly without starting any browser process, while
 * offline fixture and assertion-helper tests still execute.
 *
 * Run the full browser suite on a private desktop with:
 *   MY_EGO_CHROME_EXE=<path-to-chrome.exe> node --test runtime/phase7-snapshot-quality.test.mjs
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createEgoShim } from "./ego-shim.mjs";
import { launchMyEgo } from "./launch-my-ego.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MY_EGO_CLI_MJS = path.join(import.meta.dirname, "my-ego-cli.mjs");
const SDK_DIST_PATH = path.resolve(
  REPO_ROOT,
  "..",
  "ego-lite",
  "package",
  "ego-browser",
  "dist",
  "out",
  "index.js",
);

// Strictly opt-in: NEVER fall back to a hard-coded Chrome executable path.
const CHROME_EXE = process.env.MY_EGO_CHROME_EXE?.trim() || "";
const HAS_CHROME_EXE = Boolean(CHROME_EXE && fs.existsSync(CHROME_EXE));
const BROWSER_SKIP_REASON = !CHROME_EXE
  ? "MY_EGO_CHROME_EXE is unset; skipping live browser test offline"
  : !HAS_CHROME_EXE
    ? `MY_EGO_CHROME_EXE not found: ${CHROME_EXE}`
    : false;

// Exact CLI switch contract from @bg-ux (`background-notes.md`).
const BG_SWITCHES = Object.freeze({
  enableBackgroundTasks: "--ego-background-tasks",
  visibleOptOut: "--ego-visible-tasks",
});

// Deterministic secret canaries that must NEVER appear in snapshot or diff output.
const SECRET_CANARIES = Object.freeze({
  passwordInitial: "P7_SECRET_PW_ALPHA_9173",
  passwordConfirm: "P7_SECRET_PW_CONFIRM_8241",
  passwordPlaceholder: "P7_SECRET_PW_PH_3319",
  passwordMutated: "P7_SECRET_PW_MUTATED_6409",
  passwordDynamic: "P7_SECRET_PW_DYN_5520",
  autocompletePw: "P7_SECRET_AUTOCOMP_7712",
  autocompleteOtp: "P7_SECRET_OTP_8846",
  revealed: "P7_SECRET_AFTER_REVEAL_5199",
  hint: "P7_SECRET_UNLABELED_HINT_4073",
  card: "P7_SECRET_CARD_3795",
  otpReadonly: "P7_SECRET_READONLY_2389",
});

// ---------------------------------------------------------------------------
// Offline Snapshot Parsing & Assertion Helpers
// ---------------------------------------------------------------------------

/**
 * Quote-aware locator for `[ref=...]` metadata suffix on a snapshot line,
 * mirroring `ego-browser` SDK `findSnapshotMetadataStart`.
 */
export function findSnapshotMetadataStart(line) {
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

/**
 * Extracts `{ refId, line }` entries from snapshot text content.
 */
export function extractLineRefPairs(content) {
  if (typeof content !== "string" || content.length === 0) return [];
  const out = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const start = findSnapshotMetadataStart(rawLine);
    if (start < 0) continue;
    const match = rawLine.slice(start).match(/^\[ref=([^,\]]+)/);
    if (match) {
      out.push({ refId: match[1], line: rawLine.trim() });
    }
  }
  return out;
}

/**
 * Extracts refIds strictly from added (`+ `) lines in a `[diff +A -R]` output,
 * using quote-aware metadata scanning so quoted `[ref=...]` text and `- `
 * removed lines are ignored (matches @ax `ExtractAddedRefIds`).
 */
export function extractAddedDiffRefIds(diffContent) {
  const ids = new Set();
  if (typeof diffContent !== "string") return ids;
  for (const rawLine of diffContent.split(/\r?\n/)) {
    if (!rawLine.startsWith("+ ")) continue;
    const body = rawLine.slice(2);
    const start = findSnapshotMetadataStart(body);
    if (start < 0) continue;
    const match = body.slice(start).match(/^\[ref=([^,\]]+)/);
    if (match) ids.add(match[1]);
  }
  return ids;
}

/**
 * Verifies that every ref-bearing line places all semantic attributes BEFORE
 * `[ref=N, loc=...]` so `ego-lite` SDK parser compatibility is preserved.
 */
export function assertAttrsBeforeRef(content) {
  assert.equal(typeof content, "string");
  for (const rawLine of content.split(/\r?\n/)) {
    const start = findSnapshotMetadataStart(rawLine);
    if (start < 0) continue;
    const tail = rawLine.slice(start);
    assert.ok(
      tail.endsWith("]"),
      `Unexpected trailing tokens after [ref=...] metadata on line: ${rawLine}`,
    );
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let closeIndex = -1;
    for (let i = 0; i < tail.length; i += 1) {
      const ch = tail[i];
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
      if (quoted) continue;
      if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          closeIndex = i;
          break;
        }
      }
    }
    assert.equal(
      closeIndex,
      tail.length - 1,
      `Unexpected trailing tokens after [ref=...] metadata on line: ${rawLine}`,
    );
    assert.match(
      tail,
      /^\[ref=\d+(?:,\s*loc=.+)?\]$/,
      `Malformed [ref=...] suffix (attributes must precede ref): ${rawLine}`,
    );
  }
}

/**
 * Verifies that every ref object in `refs` corresponds to an emitted
 * `[ref=<refId>]` marker in `content`, and no duplicate refIds exist.
 */
export function assertRefsMatchContent(content, refs) {
  assert.equal(typeof content, "string", "snapshot content must be a string");
  assert.ok(Array.isArray(refs), "snapshot refs must be an array");

  const pairs = extractLineRefPairs(content);
  const emittedIds = new Set(pairs.map((p) => String(p.refId)));
  const seenRefIds = new Set();

  for (const ref of refs) {
    const id = String(ref.refId);
    assert.ok(id.length > 0, `ref missing refId: ${JSON.stringify(ref)}`);
    assert.equal(
      seenRefIds.has(id),
      false,
      `duplicate refId=${id} in refs array`,
    );
    seenRefIds.add(id);
    assert.ok(
      emittedIds.has(id),
      `refId=${id} (${ref.role || "?"} ${ref.name || ""}) missing from emitted content`,
    );
  }
  return { emittedIds, seenRefIds, pairs };
}

/**
 * Throws if any secret canary string appears anywhere inside a snapshot/diff
 * payload (content, changedLines, refs, or serialized JSON).
 */
export function assertNoSecretLeak(payload, canaries, label = "snapshot") {
  const serialized =
    typeof payload === "string" ? payload : JSON.stringify(payload ?? "");
  for (const secret of canaries) {
    assert.equal(
      serialized.includes(secret),
      false,
      `SECRET LEAK in ${label}: found forbidden canary value`,
    );
  }
}

/**
 * Finds the first snapshot line matching `pattern` and returns its refId.
 */
export function findRefForLine(content, pattern) {
  const pairs = extractLineRefPairs(content);
  const hit = pairs.find((p) =>
    pattern instanceof RegExp ? pattern.test(p.line) : p.line.includes(pattern),
  );
  return hit ? hit.refId : null;
}

/**
 * Returns non-empty trimmed lines from snapshot content.
 */
export function nonEmptyLines(content) {
  if (typeof content !== "string") return [];
  return content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Checks whether a parent line matching `parentPattern` has an indented
 * immediate `text "<exactChildText>"` child line (used to verify @ax duplicate
 * leaf StaticText suppression).
 */
export function hasDuplicateTextChild(content, parentPattern, exactChildText) {
  if (typeof content !== "string") return false;
  const lines = content.split(/\r?\n/);
  const escaped = exactChildText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const childRe = new RegExp(`^text "${escaped}"$`);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    if (!parentPattern.test(raw.trim())) continue;
    const parentIndent = raw.length - raw.trimStart().length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim()) continue;
      const nextIndent = next.length - next.trimStart().length;
      if (nextIndent <= parentIndent) break;
      if (childRe.test(next.trim())) return true;
    }
  }
  return false;
}

/**
 * Returns the trimmed snapshot line matching `pattern`, or null.
 */
export function findLine(content, pattern) {
  return (
    nonEmptyLines(content).find((line) =>
      pattern instanceof RegExp ? pattern.test(line) : line.includes(pattern),
    ) || null
  );
}

// ---------------------------------------------------------------------------
// Synthetic Local HTTP Fixtures (ephemeral port 0, random auth token)
// ---------------------------------------------------------------------------

function makeAuthToken() {
  return crypto.randomBytes(16).toString("hex");
}

function sendHtml(res, html) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(html);
}

export async function startSnapshotQualityFixtures() {
  const authToken = makeAuthToken();
  let crossOriginUrl = "";
  const pointerChild = `<!doctype html><meta charset="utf-8">
    <style>body{margin:0}button{display:block;margin-top:140px;height:34px;width:160px}</style>
    <label>Marker<input></label>
    <button type="button">Confirm marker</button>
    <script>
      document.querySelector('button').onclick = () => parent.postMessage("marker-click", "*");
    </script>`;

  const crossOriginServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/pointer-child") return sendHtml(res, pointerChild);
    if (u.pathname === "/oopif-1") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>OOPIF One</title></head><body>
          <h3>Cross Origin Frame One</h3>
          <button id="oopif-btn-1" type="button" onclick="document.getElementById('oopif-status').textContent='oopif-clicked'">OOPIF Action One</button>
          <input id="oopif-input-1" type="text" aria-label="OOPIF Field" value="oopif-val-1" />
          <a id="oopif-nav" href="/oopif-2">Navigate OOPIF To Two</a>
          <span id="oopif-status">oopif-idle</span>
        </body></html>`,
      );
      return;
    }
    if (u.pathname === "/oopif-2") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>OOPIF Two</title></head><body>
          <h3>Cross Origin Frame Two</h3>
          <button id="oopif-btn-2" type="button">OOPIF Second Action</button>
          <p id="oopif-two-text">Cross-origin navigated successfully.</p>
        </body></html>`,
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve, reject) => {
    crossOriginServer.once("error", reject);
    crossOriginServer.listen(0, "127.0.0.1", resolve);
  });
  crossOriginUrl = `http://127.0.0.1:${crossOriginServer.address().port}`;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");

    if (u.pathname === "/pointer-child") return sendHtml(res, pointerChild);
    if (u.pathname === "/form-intent") {
      return sendHtml(res, `<!doctype html><meta charset="utf-8"><title>Form intent</title>
        <form data-count="draftSubmits" method="post"><input id="draft"><input id="other"></form>
        <form data-count="commentSubmits" method="post"><textarea id="comment" name="q"></textarea></form>
        <textarea id="note"></textarea>
        <form data-count="searchSubmits" action="/search" method="get">
          <textarea id="search" name="q" enterkeyhint="search">example</textarea>
          <button type="submit">Search</button>
        </form>
        <form data-count="cancelSubmits" action="/search" method="get">
          <textarea id="cancel" enterkeyhint="search"></textarea>
        </form>
        <script>
          window.totals = { draftSubmits:0, commentSubmits:0, noteKeys:0, searchSubmits:0, cancelSubmits:0 };
          document.querySelector('#note').onkeydown = () => totals.noteKeys++;
          document.querySelector('#cancel').onkeydown = e => e.preventDefault();
          addEventListener('submit', e => {
            e.preventDefault();
            totals[e.target.dataset.count]++;
          }, true);
        </script>`);
    }
    if (u.pathname === "/pointer-test") {
      const covered = u.searchParams.get("covered") === "yes";
      const mode = u.searchParams.get("mode");
      const origin = mode === "same" ? "" : mode === "port"
        ? crossOriginUrl : crossOriginUrl.replace("127.0.0.1", "localhost");
      return sendHtml(res, `<!doctype html><meta charset="utf-8"><title>Pointer test</title>
        <style>
          body{margin:0}
          iframe{display:block;margin:${covered ? "10px" : "calc(100vh - 130px)"} 0 0 32px;
                 width:440px;height:220px;border:4px solid black}
          #cover{position:fixed;left:30px;top:125px;width:310px;height:100px;z-index:5}
        </style>
        <iframe title="Marker form" src="${origin}/pointer-child"></iframe>
        <div style="height:15vh"></div>
        ${covered ? '<button id="cover" type="button">Unrelated action</button>' : ""}
        <script>
          window.counts = {outer:0, child:0};
          addEventListener("click", () => counts.outer++, true);
          addEventListener("message", event => {
            if(event.source === document.querySelector("iframe").contentWindow && event.data === "marker-click") {
              counts.child++;
            }
          });
        </script>`);
    }

    if (u.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (u.pathname === "/fixture-auth-check") {
      if (req.headers.authorization !== `Bearer ${authToken}`) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (u.pathname === "/semantic") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Semantic State Fixture</title></head><body>
          <h1>Workspace Settings</h1>
          <h2>Notification Preferences</h2>
          <nav aria-label="Primary Nav">
            <a id="nav-current" href="/semantic" aria-current="page">Current Settings</a>
          </nav>

          <p id="email-help">Enter your primary notification address for alerts.</p>
          <label for="notif-email">Notification Email</label>
          <input id="notif-email" type="email" required aria-describedby="email-help" value="qa-safe@example.invalid" />

          <label for="memo-field">Memo Note</label>
          <input id="memo-field" type="text" placeholder="Optional team memo" value="" />

          <label for="bad-code">Backup Code</label>
          <input id="bad-code" type="text" aria-invalid="true" value="BAD-00" />

          <label for="ro-field">Workspace Slug</label>
          <input id="ro-field" type="text" readonly value="acme-ws" />

          <label for="agree-cb">Enable Digest</label>
          <input id="agree-cb" type="checkbox" checked />
          <label for="mute-cb">Mute Weekends</label>
          <input id="mute-cb" type="checkbox" />

          <fieldset>
            <legend>Delivery Mode</legend>
            <label for="mode-instant">Instant</label>
            <input id="mode-instant" name="mode" type="radio" value="instant" checked />
            <label for="mode-daily">Daily Summary</label>
            <input id="mode-daily" name="mode" type="radio" value="daily" />
          </fieldset>

          <div role="tablist" aria-label="View Tabs">
            <button id="tab-general" type="button" role="tab" aria-selected="true">General</button>
            <button id="tab-billing" type="button" role="tab" aria-selected="false">Billing</button>
          </div>

          <button id="menu-btn" type="button" aria-haspopup="menu">Actions Menu</button>

          <button id="accordion-btn" type="button" aria-expanded="false" aria-controls="adv-panel"
            onclick="const p=document.getElementById('adv-panel'); const open=this.getAttribute('aria-expanded')==='true'; this.setAttribute('aria-expanded', String(!open)); p.hidden=open;">
            Advanced Options
          </button>
          <div id="adv-panel" hidden>
            <p>Advanced retry policy details are visible.</p>
          </div>

          <button id="disabled-btn" type="button" disabled>Disabled Save</button>
          <input id="disabled-input" type="text" aria-label="Locked Token Label" value="readonly-safe-label" disabled />

          <div id="live-status" role="status" aria-live="polite">Status: Ready to configure</div>
          <button id="trigger-live" type="button"
            onclick="document.getElementById('live-status').textContent='Status: Settings saved successfully';">
            Save Preferences
          </button>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/compact-cjk") {
      const filler = Array.from(
        { length: 28 },
        (_, i) =>
          `<div class="spacer" style="height:80px"><p>Section Filler Row ${i}</p></div>`,
      ).join("");
      sendHtml(
        res,
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>紧凑与中文夹具</title></head><body>
          <h1>订单管理中心</h1>
          <div><div><div><p>   \u00a0\u200b  </p></div></div></div>
          <div><div><div><span>多语言验证：日本語テスト / 한국어 확인 / 中文状态正常</span></div></div></div>
          <section id="target-card" tabindex="-1" aria-label="Order Summary Card">
            <h2>重点订单卡片</h2>
            <p id="card-note">Subtree target description text.</p>
            <button id="card-action" type="button" onclick="document.getElementById('card-note').textContent='Subtree clicked';">查看详情</button>
          </section>
          <table aria-label="订单列表">
            <thead>
              <tr><th>订单号</th><th>客户</th><th>金额</th><th>状态</th></tr>
            </thead>
            <tbody>
              <tr><td>ORD-101</td><td>张三</td><td>¥299</td><td>已支付</td></tr>
              <tr><td>ORD-102</td><td>李四</td><td>¥580</td><td>待发货</td></tr>
            </tbody>
          </table>
          <div id="offscreen-spacer">${filler}</div>
          <footer id="bottom-zone">
            <button id="bottom-btn" type="button">底部操作按钮</button>
          </footer>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/dedupe") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Deduplication Fixture</title></head><body>
          <h2><span>Quarterly Report</span></h2>
          <button id="dup-btn" type="button"><span>Confirm Order</span></button>
          <a id="dup-link" href="/semantic"><span>Open Settings</span></a>
          <button id="mixed-btn" type="button"><span>Save</span><span> Draft</span></button>
          <div class="rows">
            <div data-row="1">
              <span>Row Alpha</span>
              <button id="del-row-1" type="button" onclick="document.getElementById('del-out').textContent='deleted-1'">Delete</button>
            </div>
            <div data-row="2">
              <span>Row Beta</span>
              <button id="del-row-2" type="button" onclick="document.getElementById('del-out').textContent='deleted-2'">Delete</button>
            </div>
          </div>
          <button id="unique-export" type="button">Export Summary CSV</button>
          <div id="del-out">none</div>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/secrets") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Secret Redaction Fixture</title></head><body>
          <h1>Account Security</h1>
          <label for="display-name">Display Name</label>
          <input id="display-name" type="text" value="Alice SafeUser" />

          <label for="pw-field">Password</label>
          <input id="pw-field" type="password" placeholder="${SECRET_CANARIES.passwordPlaceholder}" value="${SECRET_CANARIES.passwordInitial}" />

          <label for="pw-confirm">Confirm Password</label>
          <input id="pw-confirm" type="password" aria-describedby="pw-confirm" value="${SECRET_CANARIES.passwordConfirm}" />

          <label for="pw-revealed">Revealed Password</label>
          <input id="pw-revealed" type="text" autocomplete="current-password" value="${SECRET_CANARIES.autocompletePw}" />

          <label for="otp-field">One-Time Code</label>
          <input id="otp-field" type="text" autocomplete="one-time-code" value="${SECRET_CANARIES.autocompleteOtp}" />

          <input id="previous-password" type="password" aria-label="Temporary reveal" value="${SECRET_CANARIES.revealed}" />
          <script>document.getElementById('previous-password').type = 'text';</script>
          <input type="password" placeholder="${SECRET_CANARIES.hint}" />
          <input type="text" disabled autocomplete="section-test billing CC-NUMBER" value="${SECRET_CANARIES.card}" />
          <input type="text" readonly autocomplete="one-time-code" value="${SECRET_CANARIES.otpReadonly}" />

          <div id="protected-wrap">
            <input id="pw-dynamic" type="password" aria-label="Recovery PIN" value="" />
          </div>

          <button id="mutate-both" type="button"
            onclick="document.getElementById('pw-field').value='${SECRET_CANARIES.passwordMutated}'; document.getElementById('pw-dynamic').value='${SECRET_CANARIES.passwordDynamic}'; document.getElementById('display-name').value='Alice UpdatedSafe'; document.getElementById('sec-status').textContent='Updated profile safely';">
            Update Credentials
          </button>
          <span id="sec-status">Idle</span>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/form-toggle") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Form Toggle Fixture</title></head><body>
          <h1>Toggle Form</h1>
          <label for="tg-check">Subscribe Updates</label>
          <input id="tg-check" type="checkbox" />

          <fieldset>
            <legend>Priority</legend>
            <label for="tg-low">Low</label>
            <input id="tg-low" type="radio" name="prio" value="low" checked />
            <label for="tg-high">High</label>
            <input id="tg-high" type="radio" name="prio" value="high" />
          </fieldset>

          <div role="tablist" aria-label="Config Tabs">
            <button id="tg-tab-a" type="button" role="tab" aria-selected="true"
              onclick="this.setAttribute('aria-selected','false'); document.getElementById('tg-tab-b').setAttribute('aria-selected','true');">Tab A</button>
            <button id="tg-tab-b" type="button" role="tab" aria-selected="false"
              onclick="this.setAttribute('aria-selected','true'); document.getElementById('tg-tab-a').setAttribute('aria-selected','false');">Tab B</button>
          </div>

          <button id="tg-expand" type="button" aria-expanded="false" aria-controls="tg-drawer"
            onclick="const d=document.getElementById('tg-drawer'); const next=this.getAttribute('aria-expanded')!=='true'; this.setAttribute('aria-expanded', String(next)); d.hidden=!next;">
            Toggle Drawer
          </button>
          <div id="tg-drawer" hidden><p>Drawer body is now expanded.</p></div>

          <label for="tg-select">Plan</label>
          <select id="tg-select">
            <option value="starter" selected>Starter</option>
            <option value="pro">Pro</option>
            <option value="team">Team</option>
          </select>

          <label for="tg-text">Project Title</label>
          <input id="tg-text" type="text" value="Draft Alpha" />
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/diff-page-a") {
      const items = Array.from(
        { length: 80 },
        (_, i) => `<button id="d-item-${i}" type="button">Item ${i}</button>`,
      ).join("");
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Diff Page A</title></head><body>
          <h1 id="diff-hdr">Banner Version One</h1>
          <button id="diff-mutate" type="button" onclick="document.getElementById('diff-hdr').textContent='Banner Version Two'; this.textContent='Mutated Banner';">Mutate Banner</button>
          <button id="diff-insert-top" type="button" onclick="const b=document.createElement('button'); b.id='inserted-top'; b.textContent='Inserted Banner Action'; document.body.insertBefore(b, document.getElementById('bulk'));">Insert Top</button>
          <a id="go-page-b" href="/diff-page-b">Go To Page B</a>
          <section id="sub-a" tabindex="-1" aria-label="Subtree Alpha">
            <h2>Subtree Alpha Heading</h2>
            <button id="sub-a-btn" type="button">Subtree Alpha Action</button>
          </section>
          <div id="bulk">${items}</div>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/diff-page-b") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Diff Page B</title></head><body>
          <h1>Completely Different Page B</h1>
          <p>Baseline from Page A must never be reused here.</p>
          <button id="page-b-btn" type="button">Page B Action</button>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/anon-reload") {
      const bulk = Array.from(
        { length: 40 },
        (_, i) => `<button id="ar-item-${i}" type="button">Reload Item ${i}</button>`,
      ).join("");
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Anonymous Reload Fixture</title></head><body>
          <h1 id="ar-hdr">Original Reload Doc</h1>
          <span id="ar-status">Reload Initial</span>
          <button id="ar-mutate" type="button" onclick="document.getElementById('ar-status').textContent='Mutated After Reload';">Original Reload Action</button>
          <div id="ar-bulk">${bulk}</div>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/frame-host") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Frame Host Fixture</title></head><body>
          <h1>Outer Frame Host</h1>
          <button id="host-btn" type="button">Outer Host Action</button>
          <iframe id="same-origin-frame" title="Same Origin Child" src="/frame-child-1" style="width:640px;height:220px;border:1px solid #888;display:block;margin:8px 0;"></iframe>
          <iframe id="oopif-frame" title="Cross Origin Child" src="${crossOriginUrl}/oopif-1" style="width:640px;height:200px;border:1px solid #888;display:block;margin:8px 0;"></iframe>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/frame-child-1") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Frame Child 1</title></head><body>
          <h2>Child Frame Page One</h2>
          <button id="child-btn-1" type="button">Child One Action</button>
          <a id="child-nav-link" href="/frame-child-2">Go Child Page Two</a>
          <iframe id="nested-inner" title="Nested Inner Frame" src="/frame-nested" style="width:520px;height:90px;border:1px solid #aaa;"></iframe>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/frame-child-2") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Frame Child 2</title></head><body>
          <h2>Child Frame Page Two</h2>
          <button id="child-btn-2" type="button">Child Two Action</button>
          <p>Frame navigation updated successfully.</p>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/frame-nested") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Nested Frame</title></head><body>
          <button id="nested-btn" type="button">Deeply Nested Action</button>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/refs-flow") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SDK Refs Flow</title></head><body>
          <h1>Ref Interaction Lab</h1>
          <label for="rf-name">Task Name</label>
          <input id="rf-name" type="text" value="" />
          <label for="rf-mode">Mode</label>
          <select id="rf-mode">
            <option value="draft">Draft</option>
            <option value="final">Final</option>
          </select>
          <label for="rf-agree">Confirm Ready</label>
          <input id="rf-agree" type="checkbox" />
          <button id="rf-apply" type="button"
            onclick="document.getElementById('rf-out').textContent = document.getElementById('rf-name').value + '|' + document.getElementById('rf-mode').value + '|' + document.getElementById('rf-agree').checked;">
            Apply Task
          </button>
          <div id="rf-out">waiting</div>
        </body></html>`,
      );
      return;
    }

    if (u.pathname === "/bg-check") {
      sendHtml(
        res,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Background Task Fixture</title></head><body>
          <h1>Background Agent Window</h1>
          <p id="bg-vis"></p>
          <button id="bg-btn" type="button" onclick="window.__bgClicks=(window.__bgClicks||0)+1;document.getElementById('bg-count').textContent=String(window.__bgClicks);">Ping Background</button>
          <span id="bg-count">0</span>
          <script>document.getElementById('bg-vis').textContent = 'w=' + window.innerWidth + ',h=' + window.innerHeight + ',vis=' + document.visibilityState;</script>
        </body></html>`,
      );
      return;
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    crossOriginUrl,
    authToken,
    async close() {
      await Promise.all([
        new Promise((resolve) => {
          server.closeAllConnections?.();
          server.close(resolve);
        }),
        new Promise((resolve) => {
          crossOriginServer.closeAllConnections?.();
          crossOriginServer.close(resolve);
        }),
      ]);
    },
  };
}

// ---------------------------------------------------------------------------
// Isolated Browser Session Runner (only invoked when MY_EGO_CHROME_EXE is set)
// ---------------------------------------------------------------------------

function makePipeName(role, rand) {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\my-ego-p7qa-${role}-${process.pid}-${rand}`
    : path.join(os.tmpdir(), `my-ego-p7qa-${role}-${process.pid}-${rand}.sock`);
}

function runAgentScript({ runnerPipe, browserPipe, stateDir, agentId, code }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        MY_EGO_CLI_MJS,
        "--runner-pipe",
        runnerPipe,
        "--browser-pipe",
        browserPipe,
        "--state-dir",
        stateDir,
        "--agent-id",
        agentId,
        "--no-auto-launch",
        "-e",
        code,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function parseJsonMarker(stdout, marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}=(\\{[^\\n]+\\})`);
  const match = stdout.match(re);
  assert.ok(match, `Missing ${marker} in stdout:\n${stdout}`);
  return JSON.parse(match[1]);
}

async function withIsolatedBrowser(extraBrowserArgs, fn) {
  assert.ok(HAS_CHROME_EXE, "MY_EGO_CHROME_EXE must point to an existing chrome.exe");
  assert.ok(fs.existsSync(SDK_DIST_PATH), `Missing SDK dist at ${SDK_DIST_PATH}`);

  const rand = crypto.randomBytes(6).toString("hex");
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-p7-qa-"));
  const userDataDir = path.join(tempRoot, "UserData");
  const stateDir = path.join(tempRoot, "state");
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(stateDir, { recursive: true });

  const browserPipe = makePipeName("b", rand);
  const runnerPipe = makePipeName("r", rand);
  const fixtures = await startSnapshotQualityFixtures();
  let session = null;

  try {
    session = await launchMyEgo({
      browserMode: "chrome",
      browserExe: CHROME_EXE,
      userDataDir,
      stateDir,
      browserPipe,
      runnerPipe,
      sdkPath: SDK_DIST_PATH,
      extraBrowserArgs: [...extraBrowserArgs],
      gracefulCloseTimeoutMs: 12000,
    });

    await fn({
      session,
      fixtures,
      browserPipe,
      runnerPipe,
      stateDir,
      runAgent: (agentId, code) =>
        runAgentScript({ runnerPipe, browserPipe, stateDir, agentId, code }),
    });
  } finally {
    if (session) {
      await session.close().catch(() => {});
    }
    await fixtures.close().catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function getForegroundWindowHandleWin32() {
  if (process.platform !== "win32") return null;
  const ps =
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();' -Name Win32Fg -Namespace P7Qa; [P7Qa.Win32Fg]::GetForegroundWindow().ToInt64()";
  const res = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  if (res.status !== 0) return null;
  const val = res.stdout.trim();
  return /^-?\d+$/.test(val) ? val : null;
}

// ---------------------------------------------------------------------------
// Offline Tests (always run; NEVER launch a browser)
// ---------------------------------------------------------------------------

test("offline: fixture servers bind ephemeral ports, serve all routes with UTF-8 CJK, and enforce random auth token", async () => {
  const fixtures = await startSnapshotQualityFixtures();
  try {
    assert.match(fixtures.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(fixtures.crossOriginUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(fixtures.baseUrl, fixtures.crossOriginUrl);
    assert.match(fixtures.authToken, /^[0-9a-f]{32}$/);

    const routes = [
      "/healthz",
      "/semantic",
      "/compact-cjk",
      "/dedupe",
      "/secrets",
      "/form-toggle",
      "/diff-page-a",
      "/diff-page-b",
      "/anon-reload",
      "/frame-host",
      "/frame-child-1",
      "/frame-child-2",
      "/frame-nested",
      "/refs-flow",
      "/bg-check",
    ];
    for (const route of routes) {
      const res = await fetch(`${fixtures.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      const body = await res.text();
      if (route === "/compact-cjk") {
        assert.ok(body.includes("订单管理中心"));
        assert.ok(body.includes("日本語テスト"));
        assert.ok(body.includes("한국어 확인"));
      }
      if (route === "/secrets") {
        assert.ok(body.includes(SECRET_CANARIES.passwordInitial));
        assert.ok(body.includes(SECRET_CANARIES.passwordConfirm));
        assert.ok(body.includes(SECRET_CANARIES.passwordPlaceholder));
        assert.ok(body.includes(SECRET_CANARIES.autocompletePw));
        assert.ok(body.includes(SECRET_CANARIES.autocompleteOtp));
        assert.ok(body.includes(SECRET_CANARIES.passwordMutated));
      }
      if (route === "/frame-host") {
        assert.ok(body.includes(fixtures.crossOriginUrl));
      }
    }

    const oopifRes = await fetch(`${fixtures.crossOriginUrl}/oopif-1`);
    assert.equal(oopifRes.status, 200);
    const oopif2Res = await fetch(`${fixtures.crossOriginUrl}/oopif-2`);
    assert.equal(oopif2Res.status, 200);

    const noAuth = await fetch(`${fixtures.baseUrl}/fixture-auth-check`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`${fixtures.baseUrl}/fixture-auth-check`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuth.status, 401);
    const okAuth = await fetch(`${fixtures.baseUrl}/fixture-auth-check`, {
      headers: { Authorization: `Bearer ${fixtures.authToken}` },
    });
    assert.equal(okAuth.status, 200);
  } finally {
    await fixtures.close();
  }
});

test("offline: snapshot parsing, attribute-order, diff-ref, dedupe, and secret-redaction helpers", () => {
  const sample = [
    'root "Demo [ref=999]"',
    '  heading "Title" level=1',
    '  button "Save" disabled [ref=1, loc=role:button[name="Save"]]',
    '  textbox "Email" type=email value="a@b.test" required [ref=2]',
    '  iframe "Child" [ref=3]',
  ].join("\n");

  const pairs = extractLineRefPairs(sample);
  assert.deepEqual(
    pairs.map((p) => p.refId),
    ["1", "2", "3"],
    "Must ignore [ref=999] inside quoted accessible name",
  );
  assertAttrsBeforeRef(sample);
  assert.throws(() => assertAttrsBeforeRef('button "Bad" [ref=4] disabled'));
  assert.throws(() =>
    assertAttrsBeforeRef('button "Bad" [ref=4, loc=role:button[name="Bad"]] [extra=1]'),
  );
  assert.equal(findRefForLine(sample, /button "Save"/), "1");
  assert.equal(findLine(sample, /heading "Title"/), 'heading "Title" level=1');

  const diffSample = [
    "[diff +2 -1]",
    '- button "Old [ref=10]" [ref=11]',
    '+ button "New [ref=99]" [ref=12, loc=role:button[name="New"]]',
    '+ textbox "Safe" value="ok" [ref=13]',
  ].join("\n");
  assert.deepEqual([...extractAddedDiffRefIds(diffSample)], ["12", "13"]);

  const dupSample = [
    'button "Confirm Order" [ref=1]',
    '  text "Confirm Order"',
    'button "Clean Button" [ref=2]',
  ].join("\n");
  assert.equal(hasDuplicateTextChild(dupSample, /^button "Confirm Order"/, "Confirm Order"), true);
  assert.equal(hasDuplicateTextChild(dupSample, /^button "Clean Button"/, "Clean Button"), false);

  assertRefsMatchContent(sample, [
    { refId: 1, role: "button", name: "Save" },
    { refId: 2, role: "textbox", name: "Email" },
    { refId: 3, role: "iframe", name: "Child" },
  ]);
  assert.throws(() =>
    assertRefsMatchContent(sample, [{ refId: 42, role: "button", name: "Ghost" }]),
  );
  assert.throws(() =>
    assertRefsMatchContent(sample, [
      { refId: 1, role: "button", name: "A" },
      { refId: 1, role: "button", name: "B" },
    ]),
  );

  assertNoSecretLeak(sample, Object.values(SECRET_CANARIES));
  assert.throws(() =>
    assertNoSecretLeak(
      { content: `textbox "Password" value="${SECRET_CANARIES.passwordInitial}"` },
      Object.values(SECRET_CANARIES),
      "leak-test",
    ),
  );
});

// ---------------------------------------------------------------------------
// Live Browser Snapshot Quality Tests (opt-in via MY_EGO_CHROME_EXE)

test(
  "phase7 browser: literal line breaks and Enter must never synthesize an unrelated form submission",
  { skip: BROWSER_SKIP_REASON, timeout: 45_000 },
  async () => {
    await withIsolatedBrowser(["--no-startup-window"], async ({ fixtures, runAgent }) => {
      const result = await runAgent("form-safety", `
        const task = await taskSpace("form-safety");
        const page = task.page("p1");
        try {
          await page.goto(${JSON.stringify(fixtures.baseUrl + "/form-intent")});
          await page.press("#draft", "Enter");
          await page.press("#comment", "Enter");
          await page.focus("#note");
          await page.keyboard.insertText("\\n");
          await page.press("#search", "Enter");
          await page.press("#cancel", "Enter");
          const result = await page.evaluate(() => ({
            ...window.totals,
            comment: document.querySelector("#comment").value,
            note: document.querySelector("#note").value,
            search: document.querySelector("#search").value
          }));
          cliLog("INTENT=" + JSON.stringify(result));
        } finally { await task.finish({ keep: [] }); }
      `);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.deepEqual(parseJsonMarker(result.stdout, "INTENT"), {
        draftSubmits: 0, commentSubmits: 0, noteKeys: 0, searchSubmits: 1,
        cancelSubmits: 0, comment: "\n", note: "\n", search: "example"
      });
    });
  },
);


test(
  "phase7 browser: Page.click hits a clipped frame exactly once and blocks covered frames before press",
  { skip: BROWSER_SKIP_REASON, timeout: 90_000 },
  async () => {
    await withIsolatedBrowser(["--no-startup-window", "--no-proxy-server"], async ({ fixtures, runAgent }) => {
      for (const mode of ["same", "port", "site"]) {
        for (const covered of [false, true]) {
          const label = mode + "-" + (covered ? "covered" : "edge");
          const url = fixtures.baseUrl + "/pointer-test?mode=" + mode + "&covered=" + (covered ? "yes" : "no");
          const result = await runAgent("pointer", `
            const task = await taskSpace("pointer-${label}");
            const page = task.page("p1");
            try {
              await page.goto(${JSON.stringify(url)});
              const snapshot = await page.snapshot({scope:"full_page"});
              const input = /textField "Marker".*?\\[ref=(\\d+)/.exec(snapshot)?.[1];
              const button = /button "Confirm marker".*?\\[ref=(\\d+)/.exec(snapshot)?.[1];
              if (!input || !button) throw Error("Missing frame refs " + snapshot);
              await page.fill("@" + input, "example");
              let error;
              try { await page.click("@" + button); } catch (e) { error = e.message; }
              if (!error) await page.waitForFunction(
                () => window.counts.outer + window.counts.child > 0, undefined, {timeout:2500});
              await new Promise(resolve => setTimeout(resolve, 100));
              const counts = await page.evaluate(() => window.counts);
              cliLog("POINTER=" + JSON.stringify({error, counts}));
            } finally { await task.finish({keep:[]}); }
          `);
          assert.equal(result.status, 0, label + ": " + (result.stderr || result.stdout));
          const {error, counts} = parseJsonMarker(result.stdout, "POINTER");
          assert.deepEqual(counts, { outer: 0, child: covered ? 0 : 1 }, label);
          if (covered) assert.match(error, /Frame action stopped before press/, label);
          else assert.equal(error, undefined, label);
        }
      }
    });
  },
);

// ---------------------------------------------------------------------------

test(
  "phase7 browser: semantic state, compactness/CJK/table/scopes, dedupe, secret redaction, form toggles, diff hygiene, frames, and SDK refs",
  { skip: BROWSER_SKIP_REASON, timeout: 120000 },
  async () => {
    await withIsolatedBrowser(["--no-startup-window"], async ({ fixtures, runAgent }) => {
      const code = `
        const out = {};
        const task = await taskSpace("p7-snapshot-quality");
        const p1 = task.page("p1");
        ego.useTaskSpace(task.spaceId);

        // 1. High-value semantic state (@ax contract)
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/semantic")});
        const semSnap = await ego.snapshot({ scope: "full_page" });
        await p1.click("#accordion-btn");
        await p1.click("#trigger-live");
        await p1.waitForFunction(
          () => document.getElementById("live-status")?.textContent?.includes("saved"),
          undefined,
          { timeout: 5000 },
        );
        const semLiveSnap = await ego.snapshot({ scope: "full_page" });
        out.semantic = {
          content: semSnap.content,
          refs: semSnap.refs,
          liveContent: semLiveSnap.content,
        };

        // 2. Compactness, CJK, table context, and full / viewport / subtree scopes
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/compact-cjk")});
        const cjkFull = await ego.snapshot({ scope: "full_page" });
        const cjkViewport = await ego.snapshot({ scope: "only_within_viewport" });
        const cardRef = (cjkFull.refs || []).find(
          (r) => String(r.name || "").includes("Order Summary Card") || r.role === "region",
        );
        if (!cardRef || !Number.isInteger(cardRef.backendNodeId)) {
          throw new Error("Expected focusable target-card region ref for subtree test, got: " + JSON.stringify(cjkFull.refs));
        }
        const cjkSubtree = await ego.snapshot({
          scope: "subtree",
          root: cardRef.backendNodeId,
        });
        // Also exercise real SDK Page.snapshot subtree using "@ref"
        const sdkFullText = await p1.snapshot({ scope: "full_page" });
        const sdkSubtreeText = await p1.snapshot({ scope: "subtree", root: "@" + cardRef.refId });
        out.compactCjk = {
          fullContent: cjkFull.content,
          fullRefs: cjkFull.refs,
          viewportContent: cjkViewport.content,
          viewportRefs: cjkViewport.refs,
          subtreeContent: cjkSubtree.content,
          subtreeRefs: cjkSubtree.refs,
          sdkFullLen: sdkFullText.length,
          sdkSubtreeText,
        };

        // 3. Repeated labels & deduplication without losing distinct controls
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/dedupe")});
        const dedupeSnap = await ego.snapshot({ scope: "full_page" });
        out.dedupe = {
          content: dedupeSnap.content,
          refs: dedupeSnap.refs,
        };

        // 4. Password / secret redaction (full, viewport, diff, before & after mutation)
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/secrets")});
        const secFull = await ego.snapshot({ scope: "full_page" });
        const secViewport = await ego.snapshot({ scope: "only_within_viewport" });
        const secDiffBase = await snapshotDiff(p1, { scope: "full_page" });
        await p1.click("#mutate-both");
        await p1.waitForFunction(
          () => document.getElementById("sec-status")?.textContent?.includes("Updated"),
          undefined,
          { timeout: 5000 },
        );
        const secAfterFull = await ego.snapshot({ scope: "full_page" });
        const secDiffAfter = await snapshotDiff(p1, { scope: "full_page" });
        out.secrets = {
          full: secFull,
          viewport: secViewport,
          diffBase: secDiffBase,
          afterFull: secAfterFull,
          diffAfter: secDiffAfter,
        };

        // 5. Toggling form state (checkbox, radio, tab selected, expanded, select, text)
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/form-toggle")});
        const tgBefore = await ego.snapshot({ scope: "full_page" });
        await p1.click("#tg-check");
        await p1.click("#tg-high");
        await p1.click("#tg-tab-b");
        await p1.click("#tg-expand");
        await p1.selectOption("#tg-select", "pro");
        await p1.fill("#tg-text", "Published Beta");
        const tgAfter = await ego.snapshot({ scope: "full_page" });
        out.formToggle = {
          before: tgBefore.content,
          after: tgAfter.content,
        };

        // 6. Small diff / unchanged compact updates, stable refs, & baseline isolation
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/diff-page-a")});
        const dBase = await snapshotDiff(p1, { scope: "full_page" });
        const dSame = await snapshotDiff(p1, { scope: "full_page" });
        const dSameWithRefs = await snapshotDiff(p1, { scope: "full_page", includeRefs: true });
        await p1.click("#diff-mutate");
        await p1.waitForFunction(
          () => document.getElementById("diff-hdr")?.textContent?.includes("Version Two"),
          undefined,
          { timeout: 5000 },
        );
        const dMut = await snapshotDiff(p1, { scope: "full_page" });

        // Stable ref IDs across dynamic DOM insertion above bulk controls
        const item0Before = (dBase.refs || []).find((r) => r.name === "Item 0")?.refId ?? null;
        await p1.click("#diff-insert-top");
        await p1.waitForFunction(
          () => Boolean(document.getElementById("inserted-top")),
          undefined,
          { timeout: 5000 },
        );
        const afterInsert = await ego.snapshot({ scope: "full_page" });
        const item0After = (afterInsert.refs || []).find((r) => r.name === "Item 0")?.refId ?? null;

        // Baseline isolation checks
        const dOptChange = await snapshotDiff(p1, {
          scope: "full_page",
          interactiveOnly: true,
        });
        const dNoLocChange = await snapshotDiff(p1, {
          scope: "full_page",
          includeStableLocator: false,
        });
        const dScopeChange = await snapshotDiff(p1, {
          scope: "only_within_viewport",
        });
        const dMaxCharsChange = await snapshotDiff(p1, {
          scope: "full_page",
          maxChars: 1200,
        });
        const subRef = (dBase.refs || []).find((r) =>
          String(r.name || "").includes("Subtree Alpha"),
        );
        if (!subRef || !Number.isInteger(subRef.backendNodeId)) {
          throw new Error("Expected focusable Subtree Alpha region ref for subtree diff test");
        }
        const dSubtree = await snapshotDiff(p1, {
          scope: "subtree",
          root: subRef.backendNodeId,
        });
        // Same-document URL change via history.pushState must NOT reuse baseline
        await p1.evaluate(() => history.pushState({}, "", "/diff-page-a?tab=2"));
        const dPushState = await snapshotDiff(p1, { scope: "full_page" });
        // Cross-document navigation must NOT reuse Page A baseline
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/diff-page-b")});
        const dNavB = await snapshotDiff(p1, { scope: "full_page" });
        out.diff = {
          baseLen: JSON.stringify(dBase).length,
          baseRefsCount: (dBase.refs || []).length,
          same: dSame,
          sameLen: JSON.stringify(dSame).length,
          sameWithRefs: {
            unchanged: dSameWithRefs.unchanged,
            refsOmitted: Boolean(dSameWithRefs.refsOmitted),
            refsCount: (dSameWithRefs.refs || []).length,
          },
          mut: dMut,
          mutLen: JSON.stringify(dMut).length,
          stableRefs: { item0Before, item0After },
          optChange: { full: dOptChange.full, unchanged: dOptChange.unchanged },
          noLocChange: { full: dNoLocChange.full, unchanged: dNoLocChange.unchanged },
          scopeChange: { full: dScopeChange.full, unchanged: dScopeChange.unchanged },
          maxCharsChange: { full: dMaxCharsChange.full, unchanged: dMaxCharsChange.unchanged },
          subtree: dSubtree ? { full: dSubtree.full, unchanged: dSubtree.unchanged } : null,
          pushState: { full: dPushState.full, unchanged: dPushState.unchanged },
          navB: { full: dNavB.full, unchanged: dNavB.unchanged, content: dNavB.content },
        };

        // 6b. Anonymous / same-URL DOM reload + small diff invalidation check
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/anon-reload")});
        const arBase = await snapshotDiff(p1, { scope: "full_page" });
        await p1.evaluate(() => {
          document.body.dataset.beforeReload = "1";
        });
        // Same-URL full reload must not reuse pre-reload baseline
        await p1.evaluate(() => location.reload());
        await p1.waitForFunction(
          () =>
            document.body?.dataset?.beforeReload === undefined &&
            Boolean(document.getElementById("ar-mutate")),
          undefined,
          { timeout: 5000 },
        );
        const arAfterReload = await snapshotDiff(p1, { scope: "full_page" });
        // Small in-place mutation after reload must produce a clean non-unchanged diff
        await p1.click("#ar-mutate");
        await p1.waitForFunction(
          () => document.getElementById("ar-status")?.textContent?.includes("Mutated After Reload"),
          undefined,
          { timeout: 5000 },
        );
        const arSmallDiff = await snapshotDiff(p1, { scope: "full_page" });

        // Anonymous document.open()/write() DOM replacement + small diff
        await p1.evaluate(() => {
          document.open();
          document.write(
            '<!doctype html><html><head><title>Anon Written</title></head><body>' +
              '<h1>Anonymous Written Doc</h1>' +
              '<span id="aw-status">Anonymous Initial</span>' +
              '<button id="aw-btn" type="button" onclick="document.getElementById(\\'aw-status\\').textContent=\\'Anonymous Updated\\';">Anon Action</button>' +
              '</body></html>',
          );
          document.close();
        });
        await p1.waitForFunction(
          () => Boolean(document.getElementById("aw-btn")),
          undefined,
          { timeout: 5000 },
        );
        const awAfterWrite = await snapshotDiff(p1, { scope: "full_page" });
        const awFullSnap = await ego.snapshot({ scope: "full_page" });
        await p1.click("#aw-btn");
        await p1.waitForFunction(
          () => document.getElementById("aw-status")?.textContent?.includes("Anonymous Updated"),
          undefined,
          { timeout: 5000 },
        );
        const awSmallDiff = await snapshotDiff(p1, { scope: "full_page" });

        out.anonReload = {
          baseFull: Boolean(arBase.full),
          afterReload: { full: arAfterReload.full, unchanged: arAfterReload.unchanged },
          smallDiff: {
            unchanged: arSmallDiff.unchanged,
            content: arSmallDiff.content,
          },
          afterWrite: {
            full: awAfterWrite.full,
            unchanged: awAfterWrite.unchanged,
            content: awAfterWrite.content,
            refs: awAfterWrite.refs || [],
          },
          awFullContent: awFullSnap.content,
          awSmallDiff: {
            unchanged: awSmallDiff.unchanged,
            content: awSmallDiff.content,
          },
        };

        // 7. Nested iframe + cross-origin OOPIF + frame navigation (via real SDK Page.snapshot refs)
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/frame-host")});
        await p1.waitForFunction(
          () => document.querySelectorAll("iframe").length === 2,
          undefined,
          { timeout: 5000 },
        );
        await p1.waitForTimeout(300);
        const frameText1 = await p1.snapshot({ scope: "full_page" });
        const frameRaw1 = await ego.snapshot({ scope: "full_page" });
        const findSdkRef = (text, label) => {
          for (const line of text.split(/\\r?\\n/)) {
            if (!line.includes(label)) continue;
            const m = line.match(/\\[ref=([^,\\]]+)/);
            if (m) return m[1];
          }
          return null;
        };
        const childOneRef = findSdkRef(frameText1, "Go Child Page Two");
        const oopifNavRef = findSdkRef(frameText1, "Navigate OOPIF To Two");
        if (childOneRef) {
          await p1.click("@" + childOneRef);
          await p1.waitForTimeout(350);
        }
        // Re-snapshot after same-origin frame nav so OOPIF ref stays fresh
        const frameMidText = await p1.snapshot({ scope: "full_page" });
        const oopifNavRefFresh = findSdkRef(frameMidText, "Navigate OOPIF To Two") || oopifNavRef;
        if (oopifNavRefFresh) {
          await p1.click("@" + oopifNavRefFresh);
          await p1.waitForTimeout(350);
        }
        const frameText2 = await p1.snapshot({ scope: "full_page" });
        const frameRaw2 = await ego.snapshot({ scope: "full_page" });
        out.frames = {
          text1: frameText1,
          raw1Refs: frameRaw1.refs,
          raw1Content: frameRaw1.content,
          text2: frameText2,
          raw2Refs: frameRaw2.refs,
          raw2Content: frameRaw2.content,
          clickedChildNav: Boolean(childOneRef),
          clickedOopifNav: Boolean(oopifNavRefFresh),
        };

        // 8. Actual SDK ref interaction flow (p1.snapshot -> @refId fill/selectOption/check/click)
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/refs-flow")});
        const rfText = await p1.snapshot({ scope: "full_page" });
        const nameRef = findSdkRef(rfText, "Task Name");
        const modeRef = findSdkRef(rfText, "Mode");
        const agreeRef = findSdkRef(rfText, "Confirm Ready");
        const applyRef = findSdkRef(rfText, "Apply Task");
        if (nameRef && modeRef && agreeRef && applyRef) {
          await p1.fill("@" + nameRef, "Phase7-Ref-OK");
          await p1.selectOption("@" + modeRef, "final");
          await p1.click("@" + agreeRef);
          await p1.click("@" + applyRef);
          await p1.waitForFunction(
            () => document.getElementById("rf-out")?.textContent?.includes("Phase7-Ref-OK"),
            undefined,
            { timeout: 5000 },
          );
        }
        const rfOut = await p1.evaluate(
          () => document.getElementById("rf-out")?.textContent || "",
        );
        const rfAfterText = await p1.snapshot({ scope: "full_page" });
        out.refsFlow = {
          rfText,
          afterText: rfAfterText,
          foundAll: Boolean(nameRef && modeRef && agreeRef && applyRef),
          rfOut,
        };

        await task.finish({ keep: [] });
        cliLog("__P7_QA__=" + JSON.stringify(out));
      `;

      const res = await runAgent("p7-qa-main", code);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const out = parseJsonMarker(res.stdout, "__P7_QA__");

      // --- 1. Semantic state assertions (@ax contract) ---
      assertAttrsBeforeRef(out.semantic.content);
      assertRefsMatchContent(out.semantic.content, out.semantic.refs);
      assert.match(out.semantic.content, /heading "Workspace Settings" level=1/);
      assert.match(out.semantic.content, /heading "Notification Preferences" level=2/);
      assert.match(out.semantic.content, /current=page/);
      assert.match(out.semantic.content, /Notification Email.*type=email.*value="qa-safe@example\.invalid"/);
      assert.match(out.semantic.content, /desc="Enter your primary notification address for alerts\."/);
      assert.match(out.semantic.content, /placeholder="Optional team memo"/);
      assert.match(out.semantic.content, /required/);
      assert.match(out.semantic.content, /invalid/);
      assert.match(out.semantic.content, /readonly/);
      assert.match(out.semantic.content, /disabled/);
      assert.match(out.semantic.content, /checked=true/);
      assert.match(out.semantic.content, /checked=false/);
      assert.match(out.semantic.content, /tab "General" selected/);
      assert.match(out.semantic.content, /haspopup=menu/);
      assert.match(out.semantic.content, /button "Advanced Options" collapsed/);
      assert.match(out.semantic.liveContent, /button "Advanced Options" expanded/);
      assert.match(out.semantic.content, /live=polite/);
      assert.match(out.semantic.liveContent, /Settings saved successfully/);

      // --- 2. Compactness, CJK, table context, scopes ---
      assertAttrsBeforeRef(out.compactCjk.fullContent);
      assertRefsMatchContent(out.compactCjk.fullContent, out.compactCjk.fullRefs);
      assertRefsMatchContent(out.compactCjk.viewportContent, out.compactCjk.viewportRefs);
      assert.ok(out.compactCjk.fullContent.includes("订单管理中心"));
      assert.ok(out.compactCjk.fullContent.includes("日本語テスト"));
      assert.ok(out.compactCjk.fullContent.includes("한국어 확인"));
      assert.match(out.compactCjk.fullContent, /rows=3 cols=4/);
      assert.ok(out.compactCjk.fullContent.includes("ORD-101"));
      assert.ok(out.compactCjk.fullContent.includes("已支付"));
      assert.ok(out.compactCjk.fullContent.includes("ORD-102"));
      assert.equal(out.compactCjk.viewportContent.includes("底部操作按钮"), false);
      assert.equal(out.compactCjk.fullContent.includes("底部操作按钮"), true);
      assert.ok(
        Buffer.byteLength(out.compactCjk.viewportContent, "utf8") <
          Buffer.byteLength(out.compactCjk.fullContent, "utf8"),
        "only_within_viewport must be more compact than full_page",
      );
      assert.equal(out.compactCjk.fullContent.includes("\u200b"), false);
      assert.equal(typeof out.compactCjk.subtreeContent, "string", "Expected non-null ego.snapshot subtree content");
      assertRefsMatchContent(out.compactCjk.subtreeContent, out.compactCjk.subtreeRefs);
      assert.ok(out.compactCjk.subtreeContent.includes("重点订单卡片"));
      assert.equal(out.compactCjk.subtreeContent.includes("ORD-102"), false);
      assert.equal(typeof out.compactCjk.sdkSubtreeText, "string", "Expected non-null SDK p1.snapshot subtree content");
      assert.ok(out.compactCjk.sdkSubtreeText.includes("重点订单卡片"));
      assert.equal(out.compactCjk.sdkSubtreeText.includes("ORD-102"), false);

      // --- 3. Deduplication & locator/identity preservation ---
      assertAttrsBeforeRef(out.dedupe.content);
      assertRefsMatchContent(out.dedupe.content, out.dedupe.refs);
      assert.equal(
        hasDuplicateTextChild(out.dedupe.content, /^heading "Quarterly Report"/, "Quarterly Report"),
        false,
        "Exact duplicate StaticText child inside heading must be suppressed",
      );
      assert.equal(
        hasDuplicateTextChild(out.dedupe.content, /^button "Confirm Order"/, "Confirm Order"),
        false,
        "Exact duplicate StaticText child inside button must be suppressed",
      );
      assert.equal(
        hasDuplicateTextChild(out.dedupe.content, /^link "Open Settings"/, "Open Settings"),
        false,
        "Exact duplicate StaticText child inside link must be suppressed",
      );
      assert.match(out.dedupe.content, /Save Draft/, "Non-matching child text must be preserved");
      const deleteButtons = (out.dedupe.refs || []).filter(
        (r) => r.role === "button" && r.name === "Delete",
      );
      assert.equal(deleteButtons.length, 2, "Distinct sibling Delete buttons must both keep refs");
      assert.notEqual(deleteButtons[0].refId, deleteButtons[1].refId);
      assert.equal(out.dedupe.content.includes("loc=unstable"), false);
      assert.equal(out.dedupe.content.includes("loc=ambiguous"), false);
      assert.match(
        out.dedupe.content,
        /Export Summary CSV.*loc=role:button\[name="Export Summary CSV"\]/,
      );

      // --- 4. Password & secret redaction ---
      const canaries = Object.values(SECRET_CANARIES);
      assertNoSecretLeak(out.secrets.full, canaries, "secrets.full");
      assertNoSecretLeak(out.secrets.viewport, canaries, "secrets.viewport");
      assertNoSecretLeak(out.secrets.diffBase, canaries, "secrets.diffBase");
      assertNoSecretLeak(out.secrets.afterFull, canaries, "secrets.afterFull");
      assertNoSecretLeak(out.secrets.diffAfter, canaries, "secrets.diffAfter");
      assert.match(out.secrets.full.content, /Password.*protected/);
      assert.match(out.secrets.full.content, /Revealed Password.*protected/);
      assert.match(out.secrets.full.content, /One-Time Code.*protected/);
      assert.match(out.secrets.full.content, /Alice SafeUser/);
      assert.match(out.secrets.afterFull.content, /Alice UpdatedSafe/);

      // --- 5. Form toggle state updates ---
      assert.match(out.formToggle.before, /Subscribe Updates.*checked=false/);
      assert.match(out.formToggle.after, /Subscribe Updates.*checked=true/);
      assert.match(out.formToggle.after, /High.*checked=true/);
      assert.match(out.formToggle.before, /tab "Tab A" selected/);
      assert.match(out.formToggle.after, /tab "Tab B" selected/);
      assert.match(out.formToggle.before, /Toggle Drawer.*collapsed/);
      assert.match(out.formToggle.after, /Toggle Drawer.*expanded/);
      assert.match(out.formToggle.after, /Drawer body is now expanded/);
      assert.match(out.formToggle.after, /value="Published Beta"/);

      // --- 6. Diff cache hygiene & stable refs ---
      assert.equal(out.diff.same.unchanged, true);
      assert.equal(out.diff.same.refsOmitted, true);
      assert.ok(out.diff.sameLen < out.diff.baseLen * 0.05);
      assert.equal(out.diff.sameWithRefs.unchanged, true);
      assert.equal(out.diff.sameWithRefs.refsOmitted, false);
      assert.equal(out.diff.sameWithRefs.refsCount, out.diff.baseRefsCount);
      assert.equal(out.diff.mut.unchanged, false);
      assert.equal(out.diff.mut.refsFiltered, true);
      assert.match(out.diff.mut.content, /^\[diff \+\d+ -\d+\]/);
      assert.match(out.diff.mut.content, /Banner Version Two/);
      assert.ok(out.diff.mutLen < out.diff.baseLen * 0.15);
      // Returned refs on compact diff must be non-empty (mutated button) and only from added (`+ `) lines
      assert.ok(
        Array.isArray(out.diff.mut.refs) && out.diff.mut.refs.length >= 1,
        "Expected mutated button ref in compact diff refs to exercise refsFiltered",
      );
      const addedIds = extractAddedDiffRefIds(out.diff.mut.content);
      for (const ref of out.diff.mut.refs) {
        assert.ok(
          addedIds.has(String(ref.refId)),
          `Compact diff returned non-added refId=${ref.refId}`,
        );
      }
      // Stable ref check across dynamic DOM insertion above bulk items
      assert.notEqual(
        out.diff.stableRefs.item0Before,
        null,
        "Expected Item 0 refId before dynamic DOM insertion",
      );
      assert.equal(
        out.diff.stableRefs.item0After,
        out.diff.stableRefs.item0Before,
        "Inserting a node above existing controls must not churn Item 0 refId",
      );
      assert.equal(out.diff.optChange.full, true, "interactiveOnly change must reset baseline");
      assert.equal(out.diff.noLocChange.full, true, "includeStableLocator change must reset baseline");
      assert.equal(out.diff.scopeChange.full, true, "scope change must reset baseline");
      assert.equal(out.diff.maxCharsChange.full, true, "maxChars change must reset baseline");
      assert.ok(out.diff.subtree, "Expected subtree diff result");
      assert.equal(out.diff.subtree.full, true, "subtree change must reset baseline");
      assert.equal(out.diff.pushState.full, true, "history.pushState URL change must reset baseline");
      assert.equal(out.diff.navB.full, true, "cross-document navigation must reset baseline");
      assert.match(out.diff.navB.content, /Completely Different Page B/);

      // --- 6b. Anonymous / same-URL DOM reload + small diff ---
      assert.equal(out.anonReload.baseFull, true);
      assert.equal(
        out.anonReload.afterReload.full,
        true,
        "Same-URL location.reload() must NOT reuse pre-reload diff baseline",
      );
      assert.equal(out.anonReload.smallDiff.unchanged, false);
      assert.match(out.anonReload.smallDiff.content, /Mutated After Reload/);
      assert.equal(out.anonReload.afterWrite.unchanged, false);
      assert.match(out.anonReload.afterWrite.content, /Anonymous Written Doc/);
      assert.equal(
        out.anonReload.afterWrite.refs.some((r) => r.name === "Original Reload Action"),
        false,
        "Refs after document.open()/write() must NOT retain stale pre-write controls",
      );
      assert.match(out.anonReload.awFullContent, /Anonymous Written Doc/);
      assert.equal(
        out.anonReload.awFullContent.includes("Original Reload Doc"),
        false,
        "Post-write full snapshot must not contain stale DOM text",
      );
      assert.equal(out.anonReload.awSmallDiff.unchanged, false);
      assert.match(out.anonReload.awSmallDiff.content, /Anonymous Updated/);

      // --- 7. Nested frame & OOPIF navigation ---
      assertAttrsBeforeRef(out.frames.raw1Content);
      assertRefsMatchContent(out.frames.raw1Content, out.frames.raw1Refs);
      assertRefsMatchContent(out.frames.raw2Content, out.frames.raw2Refs);
      assert.match(out.frames.text1, /Outer Host Action/);
      assert.match(out.frames.text1, /Child One Action/);
      assert.match(out.frames.text1, /Deeply Nested Action/);
      assert.equal(out.frames.clickedChildNav, true);
      assert.match(out.frames.text2, /Child Two Action|Frame navigation updated successfully/);
      if (out.frames.clickedOopifNav) {
        assert.match(out.frames.text2, /OOPIF Second Action|Cross-origin navigated successfully/);
      }

      // --- 8. Actual SDK ref interaction flow ---
      assertAttrsBeforeRef(out.refsFlow.rfText);
      assert.equal(out.refsFlow.foundAll, true);
      assert.equal(out.refsFlow.rfOut, "Phase7-Ref-OK|final|true");
      assert.match(out.refsFlow.afterText, /Phase7-Ref-OK\|final\|true/);
    });
  },
);

test(
  "phase7 browser: --ego-background-tasks keeps agent window non-intrusive (full viewport, visible state, no foreground steal, handoff recoverable)",
  { skip: BROWSER_SKIP_REASON, timeout: 90000 },
  async () => {
    const extraArgs = ["--no-startup-window", BG_SWITCHES.enableBackgroundTasks];
    await withIsolatedBrowser(extraArgs, async ({ fixtures, browserPipe, runAgent, session }) => {
      const fgBefore = getForegroundWindowHandleWin32();

      const res = await runAgent(
        "p7-qa-bg",
        `
        const task = await taskSpace("p7-bg-task");
        const p1 = task.page("p1");
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/bg-check")});
        const metrics = await p1.evaluate(() => ({
          w: window.innerWidth,
          h: window.innerHeight,
          vis: document.visibilityState,
        }));
        const snap = await p1.snapshot({ scope: "full_page" });
        await p1.click("#bg-btn");
        const count = await p1.evaluate(() => document.getElementById("bg-count")?.textContent || "");
        await task.handOff("QA background handoff check");
        cliLog("__P7_BG__=" + JSON.stringify({
          spaceId: task.spaceId,
          metrics,
          snapHasBtn: snap.includes("Ping Background"),
          count,
        }));
      `,
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const out = parseJsonMarker(res.stdout, "__P7_BG__");
      const fgAfter = getForegroundWindowHandleWin32();

      assert.equal(out.snapHasBtn, true);
      assert.equal(out.count, "1");
      assert.ok(out.metrics.w > 0 && out.metrics.h >= 500, `Unexpected viewport: ${JSON.stringify(out.metrics)}`);
      assert.equal(out.metrics.vis, "visible", "kInactive background mode must keep visibilityState === 'visible'");

      if (fgBefore !== null && fgAfter !== null && fgBefore !== "0") {
        assert.equal(
          fgAfter,
          fgBefore,
          `--ego-background-tasks must not steal foreground window (before=${fgBefore}, after=${fgAfter})`,
        );
      }

      const humanShim = await createEgoShim(browserPipe);
      try {
        await humanShim.ego.hello({
          role: "human",
          agentLabel: "p7-qa-human-check",
          humanToken: session.humanToken,
        });
        const listed = await humanShim.ego.listTaskSpaces();
        const found = (listed?.taskSpaces || []).find((s) => s.id === out.spaceId);
        assert.ok(found, "Handed-off background task space must remain discoverable");
        assert.equal(found.ownership, "agentDelegatedToUser");
        humanShim.ego.useTaskSpace(out.spaceId);
        await humanShim.ego.takeOverTaskSpace();
        await humanShim.ego.closeTaskSpace();
      } finally {
        await humanShim.close().catch(() => {});
      }
    });
  },
);

test(
  "phase7 browser: --ego-visible-tasks overrides --ego-background-tasks without stealing foreground",
  { skip: BROWSER_SKIP_REASON, timeout: 90000 },
  async () => {
    // Pass --ego-background-tasks BEFORE --ego-visible-tasks to verify precedence.
    const extraArgs = [
      "--no-startup-window",
      BG_SWITCHES.enableBackgroundTasks,
      BG_SWITCHES.visibleOptOut,
    ];
    await withIsolatedBrowser(extraArgs, async ({ fixtures, runAgent }) => {
      const fgBefore = getForegroundWindowHandleWin32();
      const res = await runAgent(
        "p7-qa-vis",
        `
        const task = await taskSpace("p7-visible-override");
        const p1 = task.page("p1");
        await p1.goto(${JSON.stringify(fixtures.baseUrl + "/bg-check")});
        const metrics = await p1.evaluate(() => ({
          w: window.innerWidth,
          h: window.innerHeight,
          vis: document.visibilityState,
        }));
        await task.finish({ keep: [] });
        cliLog("__P7_VIS__=" + JSON.stringify({ metrics }));
      `,
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const out = parseJsonMarker(res.stdout, "__P7_VIS__");
      const fgAfter = getForegroundWindowHandleWin32();

      assert.ok(out.metrics.w > 0 && out.metrics.h >= 500);
      assert.equal(out.metrics.vis, "visible");
      if (fgBefore !== null && fgAfter !== null && fgBefore !== "0") {
        assert.equal(
          fgAfter,
          fgBefore,
          `--ego-visible-tasks still uses ShowInactive (before=${fgBefore}, after=${fgAfter})`,
        );
      }
    });
  },
);

test(
  "phase7 browser: preserved grouping boundaries, nested unannotated tables, split-text/code dedup, and keyboard activation",
  { skip: BROWSER_SKIP_REASON, timeout: 90000 },
  async () => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Grouping QA</title></head><body>
      <div><div></div></div><div><p>   \u00a0\u200b  </p></div><div id="one-wrap"><p>Single Child Text</p></div>
      <section id="grp-a"><h2>Clause</h2><p>First clause body</p><input id="clause-a" type="text" aria-label="Clause Value" value="alpha" /></section>
      <section id="grp-b"><h2>Clause</h2><p>Second clause body</p><input id="clause-b" type="text" aria-label="Clause Value" value="beta" /></section>
      <div role="group"><span>Group A</span><span>Detail A</span></div><div role="group"><span>Group B</span><span>Detail B</span></div>
      <table><thead><tr><th>Key</th><th>Nested</th><th>Code</th></tr></thead><tbody>
        <tr><td>Row One</td><td><table><thead><tr><th>SubA</th><th>SubB</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></td><td aria-label="XYZ"><code>XYZ</code></td></tr>
        <tr><td>Row Two</td><td>Plain</td><td><code>A1</code><button id="cell-btn" type="button">Inspect</button></td></tr>
      </tbody></table>
      <h2 aria-label="Heading Label">Distinct inner text</h2><h2><span>Title </span><span>10</span></h2>
      <button id="split-btn" type="button"><span>Run </span><span>Now</span></button>
      <button id="kbd-btn" type="button" onclick="window.__kbdHits=(window.__kbdHits||0)+1;document.getElementById('kbd-out').textContent='hits='+window.__kbdHits;">Key Target</button>
      <span id="kbd-out">hits=0</span>
    </body></html>`;
    const srv = http.createServer((req, res) => sendHtml(res, html));
    await new Promise((resolve, reject) => { srv.once("error", reject); srv.listen(0, "127.0.0.1", resolve); });
    const url = `http://127.0.0.1:${srv.address().port}/grouping`;
    try {
      await withIsolatedBrowser(["--no-startup-window"], async ({ runAgent }) => {
        const res = await runAgent(
          "p7-qa-grouping",
          `
          const task = await taskSpace("p7-grouping-qa");
          const p1 = task.page("p1");
          ego.useTaskSpace(task.spaceId);
          await p1.goto(${JSON.stringify(url)});
          const snap = await ego.snapshot({ scope: "full_page" });
          const sdkSnap = await p1.snapshot({ scope: "full_page" });
          const lines = sdkSnap.split(/\\r?\\n/).filter((l) => l.length > 0);
          const ind = (i) => lines[i].length - lines[i].trimStart().length;
          const secIdx = lines.findIndex((l) => l.includes("Second clause body"));
          if (secIdx < 0) throw new Error("Missing second clause body:\\n" + sdkSnap);
          let grpStart = secIdx - 1, maxInd = ind(secIdx);
          while (grpStart >= 0) {
            if (ind(grpStart) < maxInd) { maxInd = ind(grpStart); if (/^(sectionWithoutName|section|region|group|genericContainer)$/.test(lines[grpStart].trim())) break; }
            grpStart -= 1;
          }
          if (grpStart < 0) throw new Error("Missing second clause group wrapper:\\n" + sdkSnap);
          let secondRef = null;
          for (let i = grpStart + 1; i < lines.length && ind(i) > ind(grpStart); i += 1) {
            const m = lines[i].includes('textField "Clause Value"') && lines[i].match(/\\[ref=(\\d+)/);
            if (m) { secondRef = m[1]; break; }
          }
          if (!secondRef) throw new Error("Missing second clause textbox ref:\\n" + sdkSnap);
          await p1.fill("@" + secondRef, "beta-edited");
          const clauseVals = await p1.evaluate(() => ({ a: document.getElementById("clause-a")?.value || "", b: document.getElementById("clause-b")?.value || "" }));
          const kbdLine = lines.find((l) => l.includes('button "Key Target"'));
          const kbdRef = kbdLine ? (kbdLine.match(/\\[ref=(\\d+)/) || [])[1] : null;
          if (!kbdRef) throw new Error("Missing Key Target button ref");
          await p1.focus("@" + kbdRef);
          await p1.keyboard.press("Enter");
          await p1.waitForFunction(() => document.getElementById("kbd-out")?.textContent === "hits=1", undefined, { timeout: 5000 });
          await p1.keyboard.press("Space");
          await p1.waitForFunction(() => document.getElementById("kbd-out")?.textContent === "hits=2", undefined, { timeout: 5000 });
          const kbdOut = await p1.evaluate(() => document.getElementById("kbd-out")?.textContent || "");
          await task.finish({ keep: [] });
          cliLog("__P7_GRP__=" + JSON.stringify({ content: snap.content, refs: snap.refs, clauseVals, kbdOut }));
        `,
        );
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const out = parseJsonMarker(res.stdout, "__P7_GRP__");
        assertAttrsBeforeRef(out.content);
        assertRefsMatchContent(out.content, out.refs);
        assert.equal(out.content.includes("\u200b"), false, "Zero-width blank text must be omitted");

        const lines = out.content.split(/\r?\n/).filter((l) => l.length > 0);
        const ind = (i) => lines[i].length - lines[i].trimStart().length;
        const descOf = (i) => {
          const outList = [];
          for (let j = i + 1; j < lines.length && ind(j) > ind(i); j += 1) outList.push({ indent: ind(j), text: lines[j].trim() });
          return outList;
        };
        const kidsOf = (i) => descOf(i).filter((d) => d.indent === ind(i) + 2).map((d) => d.text);
        const wrapRe = /^(genericContainer|group|section|sectionWithoutName|region)$/;
        for (let i = 0; i < lines.length; i += 1) {
          if (wrapRe.test(lines[i].trim())) assert.ok(kidsOf(i).length >= 2, `Empty/one-child wrapper not pruned: ${lines[i]}`);
        }
        assert.ok(lines.some((l) => l.includes("Single Child Text")), "Single Child Text must remain visible");
        const secIdxs = lines.flatMap((l, i) => (wrapRe.test(l.trim()) && kidsOf(i).some((k) => k.startsWith('heading "Clause"'))) ? [i] : []);
        assert.equal(secIdxs.length, 2, "Both multi-child unnamed clause sections must stay distinct");
        assert.ok(descOf(secIdxs[0]).some((d) => d.text.includes("First clause body")) && !descOf(secIdxs[0]).some((d) => d.text.includes("Second clause body")));
        assert.ok(descOf(secIdxs[1]).some((d) => d.text.includes("Second clause body")) && !descOf(secIdxs[1]).some((d) => d.text.includes("First clause body")));
        const grpIdxs = lines.flatMap((l, i) => (l.trim() === "group" && kidsOf(i).some((k) => k.startsWith('text "Group '))) ? [i] : []);
        assert.equal(grpIdxs.length, 2, "Both sibling unnamed groups must be preserved");
        assert.deepEqual(out.clauseVals, { a: "alpha", b: "beta-edited" }, "Targeted edit must hit second clause only");

        const outerIdx = lines.findIndex((l) => /\btable\b.*rows=3\b.*cols=3\b/.test(l));
        assert.ok(outerIdx >= 0, "Unannotated outer HTML table must emit rows=3 cols=3");
        assert.ok(descOf(outerIdx).some((d) => /\btable\b.*rows=2\b.*cols=2\b/.test(d.text)), "Nested table must isolate rows=2 cols=2");

        const noChild = (prefix, re, msg) => {
          const idx = lines.findIndex((l) => l.trim().startsWith(prefix));
          assert.ok(idx >= 0 && !descOf(idx).some((d) => re.test(d.text)), msg);
        };
        noChild('heading "Title 10"', /^text /, "Split text under heading must deduplicate");
        noChild('button "Run Now"', /^text /, "Split text under button must deduplicate");
        noChild('cell "XYZ"', /^(code|text)\b/, "Simple code in cell must deduplicate");
        const hDistinctIdx = lines.findIndex((l) => l.trim().startsWith('heading "Heading Label"'));
        assert.ok(hDistinctIdx >= 0 && descOf(hDistinctIdx).some((d) => d.text.includes("Distinct inner text")), "Distinct child text must remain");
        assert.ok(out.content.includes("A1") && out.refs.some((r) => r.role === "button" && r.name === "Inspect"), "Cell text and interactive child must remain");
        assert.equal(out.kbdOut, "hits=2", "Focused ref must respond to Enter and Space");
      });
    } finally {
      await new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(resolve); });
    }
  },
);


test(
  "phase7 browser: inline static leaves, section alias, safe value dedup, and locator hygiene",
  { skip: BROWSER_SKIP_REASON, timeout: 90000 },
  async () => {
    const longVal = "L".repeat(210) + "_TAIL_END";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Compaction QA</title></head><body>
      <p id="inline-p">Full paragraph text</p>
      <p id="mixed-p">Use <code id="inline-code">--flag</code> and <strong>Bold</strong> <em>Ital</em> <mark>Hi</mark></p>
      <label for="val-short">Short Field</label><input id="val-short" type="text" value="ExactSafeValue" aria-describedby="short-desc" /><span id="short-desc">ExactSafeValue</span>
      <label for="val-search">Filter Box</label><input id="val-search" type="search" value="QueryTerm" />
      <label for="named-elsewhere">Read this before editing</label><input id="named-elsewhere" type="text" aria-label="Different name" />
      <label>Unrelated matching label</label><input aria-label="Unrelated matching label" />
      <label for="hidden-field">Keep this hint</label><input id="hidden-field" type="hidden" />
      <label for="composite">Edit <a href="/instructions">Instructions</a></label><input id="composite" />
      <label for="val-long">Long Field</label><input id="val-long" type="text" value="${longVal}" />
      <label for="val-ph">Hint Field</label><input id="val-ph" type="text" placeholder="KeepHint" aria-describedby="hint-desc" value="" /><span id="hint-desc">KeepDescription</span>
      <label for="val-dis">Locked Field</label><input id="val-dis" type="text" value="LockedVal" disabled />
      <label for="val-sel">Tier Select</label><select id="val-sel"><option value="a" selected>AlphaOpt</option><option value="b">BetaOpt</option></select>
      <label for="val-pw">Secret PW</label><input id="val-pw" type="password" value="${SECRET_CANARIES.passwordInitial}" />
      <label for="val-otp">Secret OTP</label><input id="val-otp" type="text" autocomplete="one-time-code" value="${SECRET_CANARIES.autocompleteOtp}" />
      <section id="sec-a"><h2>Part A</h2><p>Alpha body</p></section>
      <section id="sec-b"><h2>Part B</h2><p>Beta body</p></section>
      <section id="named-sec" tabindex="-1"><h2>Named Focus</h2><p>Inside focusable section</p></section>
      <button id="next-btn" type="button">Next &gt;&gt;</button>
      <a id="arrow-link" href="/step?a=1&gt;&gt;2">Arrow Link</a>
      <a id="ok-href" href="/valid-dest">Valid Link</a>
    </body></html>`;
    const srv = http.createServer((req, res) => sendHtml(res, html));
    await new Promise((resolve, reject) => { srv.once("error", reject); srv.listen(0, "127.0.0.1", resolve); });
    const url = `http://127.0.0.1:${srv.address().port}/compact-qa`;
    try {
      await withIsolatedBrowser(["--no-startup-window"], async ({ runAgent }) => {
        const res = await runAgent(
          "p7-qa-compact",
          `
          const task = await taskSpace("p7-compact-qa");
          const p1 = task.page("p1");
          ego.useTaskSpace(task.spaceId);
          await p1.goto(${JSON.stringify(url)});
          const full = await ego.snapshot({ scope: "full_page" });
          const full2 = await ego.snapshot({ scope: "full_page" });
          const inter = await ego.snapshot({ scope: "full_page", interactiveOnly: true });
          const diff1 = await snapshotDiff(p1, { scope: "full_page" });
          const diff2 = await snapshotDiff(p1, { scope: "full_page" });
          await task.finish({ keep: [] });
          cliLog("__P7_CMP__=" + JSON.stringify({ full, full2, inter, diff1, diff2 }));
        `,
        );
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const out = parseJsonMarker(res.stdout, "__P7_CMP__");
        const content = out.full.content;
        assertAttrsBeforeRef(content);
        assertRefsMatchContent(content, out.full.refs);
        assert.equal(content, out.full2.content, "Repeated full snapshot must be identical");
        assert.equal(out.diff2.unchanged, true, "Second unchanged diff must stay unchanged");
        const secrets = [SECRET_CANARIES.passwordInitial, SECRET_CANARIES.autocompleteOtp];
        assertNoSecretLeak(out.full, secrets, "compact.full");
        assertNoSecretLeak(out.diff1, secrets, "compact.diff1");

        const lines = nonEmptyLines(content);
        assert.ok(lines.includes('paragraph "Full paragraph text"'), "Single-child paragraph must inline exact text");
        assert.equal(hasDuplicateTextChild(content, /^paragraph "Full paragraph text"$/, "Full paragraph text"), false);
        assert.ok(lines.includes('code "--flag"'), "Single-child code must inline exact text");
        assert.ok(lines.includes('strong "Bold"'), "Single-child strong must inline exact text");
        assert.ok(lines.includes('emphasis "Ital"'), "Single-child emphasis must inline exact text");
        assert.ok(lines.includes('mark "Hi"'), "Single-child mark must inline exact text");
        assert.ok(lines.includes("paragraph"), "Mixed multi-child paragraph must remain a wrapper");

        assert.equal(hasDuplicateTextChild(content, /Short Field.*value="ExactSafeValue"/, "ExactSafeValue"), false);
        assert.equal(hasDuplicateTextChild(content, /Filter Box.*value="QueryTerm"/, "QueryTerm"), false);
        const shortLine = findLine(content, /^textField "Short Field"/) || "";
        assert.match(shortLine, /value="ExactSafeValue"/);
        assert.equal(shortLine.includes('desc="ExactSafeValue"'), false);
        assert.match(findLine(content, /^textField "Long Field"/) || "", /value="L+\.\.\."/);
        assert.ok(content.includes("_TAIL_END"), "The long input value must survive as a child when the attribute is shortened");
        assert.ok(content.includes("AlphaOpt") && content.includes("BetaOpt"), "Select options must be preserved");
        const hintLine = findLine(content, /^textField "Hint Field"/) || "";
        assert.match(hintLine, /placeholder="KeepHint"/);
        assert.match(hintLine, /desc="KeepDescription"/);
        assert.match(findLine(content, /^textField "Locked Field"/) || "", /disabled/);
        assert.doesNotMatch(content, /labelText "Short Field"/);
        assert.match(content, /labelText "Read this before editing"/);
        assert.match(content, /labelText "Unrelated matching label"/);
        assert.match(content, /labelText "Keep this hint"/);
        assert.match(content, /link "Instructions".*\[ref=/);
        assert.match(findLine(content, /^textField "Secret PW"/) || "", /protected/);
        assert.match(findLine(content, /^textField "Secret OTP"/) || "", /protected/);

        assert.equal(lines.some((l) => /\bsectionWithoutName\b/.test(l) && !/\[ref=/.test(l)), false);
        assert.ok(content.includes("Alpha body") && content.includes("Beta body"));
        assert.equal(out.inter.content.includes('paragraph "Full paragraph text"'), false);
        assert.equal(content.includes("loc=unstable") || content.includes("loc=ambiguous"), false);
        assert.match(findLine(content, /Next >>/) || "", /loc=role:button\[name="Next >>"\]/);
        const arrowLine = findLine(content, /Arrow Link/) || "";
        if (arrowLine.includes(">>")) assert.equal(arrowLine.includes("loc=href:"), false);
        assert.match(findLine(content, /Valid Link/) || "", /loc=href:\/valid-dest/);
      });
    } finally {
      await new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(resolve); });
    }
  },
);

test(
  "phase7 browser: pageDelta end-to-end refs, [unchanged], reset, isolation, navigation, and quote-aware deleted lines",
  { skip: BROWSER_SKIP_REASON, timeout: 90000 },
  async () => {
    const filler = Array.from(
      { length: 28 },
      (_, i) => `<p class="row">Spacer row ${i} for compact diff output</p>`,
    ).join("");
    const htmlA = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PageDelta A</title></head><body>
      <h1 id="pd-hdr">Delta Lab Alpha</h1>
      <button id="pd-tricky" type="button">Delete [ref=99]</button>
      <button id="pd-quote" type="button">Say &quot;hi&quot;</button>
      <p id="pd-literal">Literal [ref=42] text</p>
      <label for="pd-note">Note Field</label>
      <input id="pd-note" type="text" value="" />
      <button id="pd-mutate" type="button"
        onclick="const b=document.createElement('button');b.id='pd-new';b.textContent='Commit Ready';b.onclick=()=>{document.getElementById('pd-out').textContent=document.getElementById('pd-note').value+'|committed';};document.body.insertBefore(b,document.getElementById('pd-bulk'));document.getElementById('pd-tricky').remove();document.getElementById('pd-quote').remove();">
        Mutate Tree
      </button>
      <a id="pd-go-b" href="/delta-b">Go Delta B</a>
      <span id="pd-out">idle</span>
      <div id="pd-bulk">${filler}</div>
    </body></html>`;
    const htmlB = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PageDelta B</title></head><body>
      <h1>Delta Lab Beta</h1>
      <button id="pd-b-btn" type="button" onclick="document.getElementById('pd-b-out').textContent='beta-ok';">Beta Action</button>
      <span id="pd-b-out">waiting</span>
    </body></html>`;

    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/delta-a") return sendHtml(res, htmlA);
      if (u.pathname === "/delta-b") return sendHtml(res, htmlB);
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", resolve);
    });
    const urlA = `http://127.0.0.1:${srv.address().port}/delta-a`;
    const urlB = `http://127.0.0.1:${srv.address().port}/delta-b`;

    try {
      await withIsolatedBrowser(["--no-startup-window"], async ({ runAgent }) => {
        const res = await runAgent(
          "p7-qa-pagedelta",
          `
          const task = await taskSpace("p7-pagedelta-qa");
          const p1 = task.page("p1");
          ego.useTaskSpace(task.spaceId);
          await p1.goto(${JSON.stringify(urlA)});

          // 1. Baseline pageDelta + [unchanged] preserving actionable refs.
          const dBase = await pageDelta(p1);
          const dSame = await pageDelta(p1);
          const noteLine = dBase.split(/\\r?\\n/).find((l) => l.includes('textField "Note Field"'));
          const noteRef = noteLine ? (noteLine.match(/\\[ref=(\\d+)/) || [])[1] : null;
          if (!noteRef) throw new Error("Missing Note Field ref:\\n" + dBase);
          await p1.fill("@" + noteRef, "after-unchanged");

          // 2. Interleave low-level snapshotDiff() without disturbing pageDelta baseline.
          const raw1 = await snapshotDiff(p1, { scope: "full_page" });
          const raw2 = await snapshotDiff(p1, { scope: "full_page" });

          // 3. Mutate DOM (removes quoted-ref buttons, adds new button), then sole-source pageDelta.
          await p1.click("#pd-mutate");
          const dChanged = await pageDelta(p1);
          const newLine = dChanged.split(/\\r?\\n/).find((l) => l.startsWith("+ ") && l.includes('button "Commit Ready"'));
          const newRef = newLine ? (newLine.match(/\\[ref=(\\d+)/) || [])[1] : null;
          if (!newRef) throw new Error("Missing Commit Ready added ref:\\n" + dChanged);
          await p1.click("@" + newRef);
          const outText = await p1.evaluate(() => document.getElementById("pd-out")?.textContent || "");

          // 4. Reset baseline explicitly via { reset: true }.
          const dReset = await pageDelta(p1, { reset: true });

          // 5. Navigate to B; verify fresh baseline and actionable ref on B.
          await p1.goto(${JSON.stringify(urlB)});
          const dNav = await pageDelta(p1);
          const bLine = dNav.split(/\\r?\\n/).find((l) => l.includes('button "Beta Action"'));
          const bRef = bLine ? (bLine.match(/\\[ref=(\\d+)/) || [])[1] : null;
          if (!bRef) throw new Error("Missing Beta Action ref:\\n" + dNav);
          await p1.click("@" + bRef);
          const bOut = await p1.evaluate(() => document.getElementById("pd-b-out")?.textContent || "");

          await task.finish({ keep: [] });
          cliLog("__P7_DELTA__=" + JSON.stringify({
            dBase,
            dSame,
            raw1Full: raw1.full,
            raw2Unchanged: raw2.unchanged,
            raw2RefsOmitted: raw2.refsOmitted === true,
            raw2PageDelta: raw2.pageDelta,
            dChanged,
            outText,
            dReset,
            dNav,
            bOut,
          }));
        `,
        );
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const out = parseJsonMarker(res.stdout, "__P7_DELTA__");

        assert.match(out.dBase, /^\[p1 "PageDelta A"\]\nroot\b/);
        assert.equal(out.dSame, '[p1 "PageDelta A"]\n[unchanged]');
        assert.equal(out.raw1Full, true);
        assert.equal(out.raw2Unchanged, true);
        assert.equal(out.raw2RefsOmitted, true);
        assert.equal(out.raw2PageDelta, undefined);

        assert.match(out.dChanged, /^\[p1 "PageDelta A"\]\n\[diff \+\d+ -\d+\]\n/);
        const removedLines = out.dChanged
          .split(/\r?\n/)
          .filter((l) => l.startsWith("- "));
        assert.ok(removedLines.some((l) => l.includes('Delete [ref=99]')));
        assert.ok(removedLines.some((l) => l.includes('Say \\"hi\\"')));
        for (const rline of removedLines) {
          assert.equal(
            findSnapshotMetadataStart(rline.slice(2)),
            -1,
            `Deleted line must not expose trailing ref metadata: ${rline}`,
          );
        }
        assert.equal(out.outText, "after-unchanged|committed");
        assert.match(out.dReset, /^\[p1 "PageDelta A"\]\nroot\b/);
        assert.match(out.dNav, /^\[p1 "PageDelta B"\]\nroot\b/);
        assert.equal(out.dNav.includes("Delta Lab Alpha"), false);
        assert.equal(out.bOut, "beta-ok");
      });
    } finally {
      await new Promise((resolve) => {
        srv.closeAllConnections?.();
        srv.close(resolve);
      });
    }
  },
);

test(
  "phase7 browser: agent skill reuses Page refs across separate CLI rounds without replaying a full page",
  { skip: BROWSER_SKIP_REASON, timeout: 90_000 },
  async () => {
    await withIsolatedBrowser(["--no-startup-window"], async ({ fixtures, runAgent }) => {
      const open = `
        const task = await taskSpace("rounds-" + ${JSON.stringify(crypto.randomUUID())});
        const page = task.page("p1");
        const observe = () => pageDelta(page, { scope: "only_within_viewport", includeStableLocator: false });
      `;
      const round = async (code) => {
        const result = await runAgent("round-trip-qa", open + code);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        return parseJsonMarker(result.stdout, "OBS");
      };
      const first = await round(`
        await page.goto(${JSON.stringify(fixtures.baseUrl + "/compact-cjk")});
        cliLog("OBS=" + JSON.stringify({ id: task.spaceId, text: await observe() }));
      `);
      const id = /button "查看详情"[^\n]*?\[ref=(\d+)\]/.exec(first.text)?.[1];
      assert.ok(id, "Missing actionable button in compact observation");
      assert.doesNotMatch(first.text, /, loc=/);
      const second = await round(`
        const same = await observe();
        await page.click("@${id}");
        const changed = await observe();
        cliLog("OBS=" + JSON.stringify({ id: task.spaceId, same, changed }));
      `);
      assert.equal(second.id, first.id);
      assert.match(second.same, /\[unchanged\]/);
      assert.match(second.changed, /\[diff \+/);
      assert.match(second.changed, /^\+ .*Subtree clicked/m);
      const third = await round(`
        const reset = await pageDelta(page, { scope: "only_within_viewport", includeStableLocator: false, reset: true });
        await task.finish({keep: []});
        cliLog("OBS=" + JSON.stringify({ reset }));
      `);
      assert.match(third.reset, /订单管理中心/);
      assert.match(third.reset, /Subtree clicked/);
    });
  },
);
