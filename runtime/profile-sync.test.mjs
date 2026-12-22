import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CHROME_WEBSTORE_UPDATE_URL,
  discoverBrowserProfiles,
  extractChromeWebStoreExtensions,
  importCookiesViaCdp,
  normalizeChromeCookieForCdp,
  startCookieBridgeServer,
  syncBrowserProfile,
} from "./profile-sync.mjs";

const EXTENSION_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "extensions",
  "chrome-sync-bridge",
);

const CWS_EXT_1 = "cjpalhdlnbpafiamejdnhcphjbkeiagm"; // uBlock Origin ID format
const CWS_EXT_2 = "nngceckbapebfimnlniiiahkandclblb"; // Bitwarden ID format
const UNPACKED_EXT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMPONENT_EXT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

async function createTempDir(prefix = "my-ego-psync-test-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeRawHttpRequest({ port, method = "POST", path: reqPath = "/import", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("discoverBrowserProfiles: scans synthetic Chrome, Edge, and Brave Local State cleanly", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeUserData = path.join(localAppData, "Google", "Chrome", "User Data");
    const edgeUserData = path.join(localAppData, "Microsoft", "Edge", "User Data");
    const braveUserData = path.join(
      localAppData,
      "BraveSoftware",
      "Brave-Browser",
      "User Data",
    );

    await fsp.mkdir(path.join(chromeUserData, "Default"), { recursive: true });
    await fsp.mkdir(path.join(chromeUserData, "Profile 2"), { recursive: true });
    await fsp.mkdir(path.join(edgeUserData, "Default"), { recursive: true });
    await fsp.mkdir(path.join(braveUserData, "Default"), { recursive: true });

    await fsp.writeFile(
      path.join(chromeUserData, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Personal", user_name: "alice@example.com" },
            "Profile 2": { name: "Work", user_name: "alice@work.example" },
            "System Profile": { name: "System", is_omitted: true },
            "Guest Profile": { name: "Guest", is_ephemeral: true },
          },
        },
      }),
    );
    await fsp.writeFile(
      path.join(chromeUserData, "Default", "Bookmarks"),
      JSON.stringify({ version: 1, roots: { bookmark_bar: { children: [] } } }),
    );
    await fsp.writeFile(
      path.join(chromeUserData, "Default", "Preferences"),
      JSON.stringify({
        extensions: {
          settings: {
            [CWS_EXT_1]: {
              from_webstore: true,
              manifest: { name: "uBlock Origin", update_url: CHROME_WEBSTORE_UPDATE_URL },
            },
            [CWS_EXT_2]: {
              manifest: { name: "Bitwarden", update_url: CHROME_WEBSTORE_UPDATE_URL },
            },
            [UNPACKED_EXT]: {
              location: 4,
              manifest: { name: "Dev Unpacked" },
            },
            [COMPONENT_EXT]: {
              location: 5,
              manifest: { name: "Chrome PDF Viewer" },
            },
          },
        },
      }),
    );

    await fsp.writeFile(
      path.join(edgeUserData, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Edge Main", user_name: "" },
          },
        },
      }),
    );

    await fsp.writeFile(
      path.join(braveUserData, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Brave Privacy" },
          },
        },
      }),
    );

    const discovered = await discoverBrowserProfiles({ localAppData });
    assert.equal(discovered.length, 4);

    assert.deepEqual(discovered[0], {
      browser: "chrome",
      userDataDir: chromeUserData,
      profileDir: "Default",
      name: "Personal",
      email: "alice@example.com",
      hasBookmarks: true,
      extensionCount: 2,
    });

    assert.deepEqual(discovered[1], {
      browser: "chrome",
      userDataDir: chromeUserData,
      profileDir: "Profile 2",
      name: "Work",
      email: "alice@work.example",
      hasBookmarks: false,
      extensionCount: 0,
    });

    assert.deepEqual(discovered[2], {
      browser: "edge",
      userDataDir: edgeUserData,
      profileDir: "Default",
      name: "Edge Main",
      email: "",
      hasBookmarks: false,
      extensionCount: 0,
    });

    assert.deepEqual(discovered[3], {
      browser: "brave",
      userDataDir: braveUserData,
      profileDir: "Default",
      name: "Brave Privacy",
      email: "",
      hasBookmarks: false,
      extensionCount: 0,
    });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("syncBrowserProfile: copies Bookmarks, History, safe Preferences, Local State info_cache, and External Extensions", async () => {
  const root = await createTempDir();
  try {
    const sourceUserDataDir = path.join(root, "SourceChrome");
    const sourceProfileDir = "Profile 1";
    const sourceProfilePath = path.join(sourceUserDataDir, sourceProfileDir);
    const targetUserDataDir = path.join(root, "TargetMyEgo");
    const targetProfileDir = "Profile 1";

    await fsp.mkdir(sourceProfilePath, { recursive: true });
    await fsp.writeFile(
      path.join(sourceUserDataDir, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            [sourceProfileDir]: {
              name: "Work Chrome",
              user_name: "work@example.com",
              avatar_icon: "chrome://theme/IDR_PROFILE_AVATAR_5",
            },
          },
        },
      }),
    );

    const bookmarksData = JSON.stringify({
      version: 1,
      roots: { bookmark_bar: { children: [{ name: "Docs", url: "https://example.com" }] } },
    });
    const historyBytes = Buffer.from("SQLite format 3\0synthetic-history-db");
    const walBytes = Buffer.from("synthetic-wal-frame");

    await fsp.writeFile(path.join(sourceProfilePath, "Bookmarks"), bookmarksData);
    await fsp.writeFile(path.join(sourceProfilePath, "History"), historyBytes);
    await fsp.writeFile(path.join(sourceProfilePath, "History-wal"), walBytes);
    await fsp.writeFile(path.join(sourceProfilePath, "History-shm"), "do-not-copy");
    await fsp.writeFile(path.join(sourceProfilePath, "LOCK"), "live-lock");

    await fsp.writeFile(
      path.join(sourceProfilePath, "Preferences"),
      JSON.stringify({
        default_search_provider_data: {
          template_url_data: { short_name: "DuckDuckGo", url: "https://duckduckgo.com/?q={searchTerms}" },
        },
        homepage: "https://example.org",
        intl: { accept_languages: "zh-CN,en-US" },
        browser: { show_home_button: true, window_placement: { top: 100 } },
        account_info: [{ email: "secret-should-not-copy@example.com" }],
        extensions: {
          settings: {
            [CWS_EXT_1]: {
              from_webstore: true,
              manifest: { name: "uBlock Origin", update_url: CHROME_WEBSTORE_UPDATE_URL },
              path: "C:\\Users\\real\\Extensions\\should-not-copy",
            },
            [UNPACKED_EXT]: {
              location: 4,
              manifest: { name: "Local Dev" },
            },
          },
        },
      }),
    );

    // Phase 7 Option A: explicit opt-in `items` required; LOCK/WAL refuses unsafe raw History copy.
    const report = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir,
      sourceProfileDir,
      targetUserDataDir,
      targetProfileDir,
      items: ["bookmarks", "history", "preferences", "extensions"],
    });

    assert.equal(report.ok, true);
    assert.equal(report.profileName, "Work Chrome");
    assert.equal(report.items.bookmarks.synced, true);
    assert.equal(report.items.history.synced, false);
    assert.equal(report.items.history.skipped, true);
    assert.match(String(report.items.history.reason || ""), /^(source_locked|uncheckpointed_sqlite)$/);
    assert.equal(report.items.preferences.synced, true);
    assert.equal(report.items.extensions.synced, true);
    assert.equal(report.items.extensions.count, 1);
    assert.equal(report.items.localState.updated, true);

    const targetProfilePath = path.join(targetUserDataDir, targetProfileDir);
    assert.equal(
      await fsp.readFile(path.join(targetProfilePath, "Bookmarks"), "utf8"),
      bookmarksData,
    );
    assert.equal(fs.existsSync(path.join(targetProfilePath, "History")), false);
    assert.equal(fs.existsSync(path.join(targetProfilePath, "History-wal")), false);
    assert.equal(fs.existsSync(path.join(targetProfilePath, "History-shm")), false);
    assert.equal(fs.existsSync(path.join(targetProfilePath, "LOCK")), false);

    // Clean unlocked/checkpointed History (no LOCK, no -wal/-journal) syncs safely.
    await fsp.unlink(path.join(sourceProfilePath, "History-wal"));
    await fsp.unlink(path.join(sourceProfilePath, "LOCK"));
    const cleanReport = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir,
      sourceProfileDir,
      targetUserDataDir,
      targetProfileDir,
      items: ["history"],
    });
    assert.equal(cleanReport.items.history.synced, true);
    assert.deepEqual(
      await fsp.readFile(path.join(targetProfilePath, "History")),
      historyBytes,
    );

    const targetPrefs = JSON.parse(
      await fsp.readFile(path.join(targetProfilePath, "Preferences"), "utf8"),
    );
    assert.equal(
      targetPrefs.default_search_provider_data.template_url_data.short_name,
      "DuckDuckGo",
    );
    assert.equal(targetPrefs.homepage, "https://example.org");
    assert.equal(targetPrefs.browser.show_home_button, true);
    assert.equal(targetPrefs.browser.window_placement, undefined);
    assert.equal(targetPrefs.account_info, undefined);
    assert.equal(targetPrefs.extensions, undefined);

    const targetLocalState = JSON.parse(
      await fsp.readFile(path.join(targetUserDataDir, "Local State"), "utf8"),
    );
    assert.equal(
      targetLocalState.profile.info_cache[targetProfileDir].name,
      "Work Chrome",
    );
    assert.equal(
      targetLocalState.profile.info_cache[targetProfileDir].user_name,
      "work@example.com",
    );
    assert.equal(
      targetLocalState.profile.info_cache[targetProfileDir].is_omitted,
      false,
    );
    assert.ok(targetLocalState.profile.profiles_order.includes(targetProfileDir));

    const extManifestPath = path.join(
      targetUserDataDir,
      "External Extensions",
      `${CWS_EXT_1}.json`,
    );
    assert.equal(fs.existsSync(extManifestPath), true);
    assert.deepEqual(
      JSON.parse(await fsp.readFile(extManifestPath, "utf8")),
      { external_update_url: CHROME_WEBSTORE_UPDATE_URL },
    );
    assert.equal(
      fs.existsSync(
        path.join(targetUserDataDir, "External Extensions", `${UNPACKED_EXT}.json`),
      ),
      false,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("syncBrowserProfile: handles locked History via fallback and graceful skip without touching source locks", async () => {
  const root = await createTempDir();
  try {
    const sourceUserDataDir = path.join(root, "Source");
    const targetUserDataDir = path.join(root, "Target");
    await fsp.mkdir(path.join(sourceUserDataDir, "Default"), { recursive: true });
    await fsp.writeFile(
      path.join(sourceUserDataDir, "Default", "Bookmarks"),
      "{}",
    );
    await fsp.writeFile(
      path.join(sourceUserDataDir, "Default", "History"),
      "history-payload",
    );
    const lockPath = path.join(sourceUserDataDir, "LOCK");
    await fsp.writeFile(lockPath, "chrome-lock");

    // 1. Phase 7 Option A: active source LOCK refuses raw History copy cleanly without touching LOCK
    const reportSourceLocked = await syncBrowserProfile({
      sourceUserDataDir,
      sourceProfileDir: "Default",
      targetUserDataDir,
      targetProfileDir: "Default",
      items: ["bookmarks", "history"],
    });
    assert.equal(reportSourceLocked.items.bookmarks.synced, true);
    assert.equal(reportSourceLocked.items.history.synced, false);
    assert.equal(reportSourceLocked.items.history.skipped, true);
    assert.equal(reportSourceLocked.items.history.reason, "source_locked");
    assert.equal(await fsp.readFile(lockPath, "utf8"), "chrome-lock");

    // 2. Without LOCK, simulated transient lock resolved by fd-fallback works
    await fsp.unlink(lockPath);
    const reportFallback = await syncBrowserProfile({
      sourceUserDataDir,
      sourceProfileDir: "Default",
      targetUserDataDir: path.join(root, "TargetFallback"),
      targetProfileDir: "Default",
      items: ["bookmarks", "history"],
      _copyFileHelper: async (src, dest) => {
        if (path.basename(src) === "History") {
          const data = await fsp.readFile(src);
          await fsp.writeFile(dest, data);
          return { ok: true, method: "fd-fallback", bytes: data.length };
        }
        await fsp.copyFile(src, dest);
        const st = await fsp.stat(dest);
        return { ok: true, method: "copy", bytes: st.size };
      },
    });
    assert.equal(reportFallback.items.history.synced, true);
    assert.equal(reportFallback.items.history.method, "temp-copy-fallback");

    // 3. Simulated unrecoverable exclusive EBUSY lock -> graceful skip
    const target2 = path.join(root, "Target2");
    const reportLocked = await syncBrowserProfile({
      sourceUserDataDir,
      sourceProfileDir: "Default",
      targetUserDataDir: target2,
      targetProfileDir: "Default",
      items: ["bookmarks", "history"],
      _copyFileHelper: async (src, dest) => {
        if (path.basename(src) === "History") {
          const err = new Error("EBUSY: resource busy or locked");
          err.code = "EBUSY";
          throw err;
        }
        await fsp.copyFile(src, dest);
        const st = await fsp.stat(dest);
        return { ok: true, method: "copy", bytes: st.size };
      },
    });
    assert.equal(reportLocked.ok, true);
    assert.equal(reportLocked.items.bookmarks.synced, true);
    assert.equal(reportLocked.items.history.synced, false);
    assert.equal(reportLocked.items.history.skipped, true);
    assert.equal(reportLocked.items.history.reason, "locked");
    assert.equal(reportLocked.warnings.length, 1);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("syncBrowserProfile: refuses writing into real browser User Data dirs or unsafe profile paths", async () => {
  const root = await createTempDir();
  try {
    const fakeLocalAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(fakeLocalAppData, "Google", "Chrome", "User Data");
    await fsp.mkdir(path.join(chromeDir, "Default"), { recursive: true });

    await assert.rejects(
      () =>
        syncBrowserProfile({
          localAppData: fakeLocalAppData,
          sourceUserDataDir: chromeDir,
          sourceProfileDir: "Default",
          targetUserDataDir: chromeDir,
          targetProfileDir: "Default",
        }),
      /Refusing to write into real chrome user data directory/,
    );

    await assert.rejects(
      () =>
        syncBrowserProfile({
          localAppData: fakeLocalAppData,
          sourceUserDataDir: chromeDir,
          sourceProfileDir: "../Escape",
          targetUserDataDir: path.join(root, "SafeTarget"),
        }),
      /unsafe path characters/,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("extractChromeWebStoreExtensions & normalizeChromeCookieForCdp", () => {
  const extracted = extractChromeWebStoreExtensions({
    extensions: {
      settings: {
        [CWS_EXT_1]: {
          from_webstore: true,
          manifest: { name: "uBlock" },
        },
        notanid: { from_webstore: true },
        [UNPACKED_EXT]: { location: 4, from_webstore: false },
      },
    },
  });
  assert.deepEqual(extracted, [
    { id: CWS_EXT_1, name: "uBlock", updateUrl: CHROME_WEBSTORE_UPDATE_URL },
  ]);

  const hostCookie = normalizeChromeCookieForCdp({
    name: "__Host-session",
    value: "abc123",
    domain: "app.example.com",
    hostOnly: true,
    path: "/ignored",
    secure: false,
    httpOnly: true,
    sameSite: "lax",
    session: false,
    expirationDate: 1900000000,
  });
  assert.deepEqual(hostCookie, {
    name: "__Host-session",
    value: "abc123",
    path: "/",
    secure: true,
    httpOnly: true,
    url: "https://app.example.com/ignored",
    sameSite: "Lax",
    expires: 1900000000,
  });
  assert.equal("domain" in hostCookie, false);

  const domainCookie = normalizeChromeCookieForCdp({
    name: "pref",
    value: "dark",
    domain: ".example.com",
    hostOnly: false,
    path: "/",
    secure: false,
    httpOnly: false,
    sameSite: "no_restriction",
    session: true,
  });
  assert.deepEqual(domainCookie, {
    name: "pref",
    value: "dark",
    path: "/",
    secure: true,
    httpOnly: false,
    url: "https://example.com/",
    domain: ".example.com",
    sameSite: "None",
  });
});

test("startCookieBridgeServer: enforces 256-bit single-use Bearer, origin/method validation, and auto-closes after transfer", async () => {
  let receivedCookies = null;
  let receivedMeta = null;
  const bridge = await startCookieBridgeServer({
    timeoutMs: 5000,
    onImportCookies: async (cookies, meta) => {
      receivedCookies = cookies;
      receivedMeta = meta;
      return { imported: cookies.length };
    },
  });

  try {
    assert.equal(bridge.host, "127.0.0.1");
    assert.ok(bridge.port > 0);
    assert.match(bridge.token, /^[0-9a-f]{64}$/);

    // 1. Reject GET (405)
    const getRes = await makeRawHttpRequest({
      port: bridge.port,
      method: "GET",
      headers: { Host: `127.0.0.1:${bridge.port}` },
    });
    assert.equal(getRes.status, 405);

    // 2. Reject forged Host header (403)
    const hostRes = await makeRawHttpRequest({
      port: bridge.port,
      method: "POST",
      headers: {
        Host: "evil.example:80",
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ cookies: [] }),
    });
    assert.equal(hostRes.status, 403);

    // 3. Reject web Origin header (403 CSRF protection)
    const originRes = await makeRawHttpRequest({
      port: bridge.port,
      method: "POST",
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: "https://evil.example",
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ cookies: [] }),
    });
    assert.equal(originRes.status, 403);

    // 4. Reject invalid Bearer token (401)
    const authRes = await makeRawHttpRequest({
      port: bridge.port,
      method: "POST",
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: "Bearer deadbeef",
      },
      body: JSON.stringify({ cookies: [] }),
    });
    assert.equal(authRes.status, 401);

    // 5. Accept valid chrome-extension Origin + 256-bit Bearer token
    const transferRes = await makeRawHttpRequest({
      port: bridge.port,
      method: "POST",
      headers: {
        Host: `127.0.0.1:${bridge.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: `Bearer ${bridge.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [
          {
            name: "sid",
            value: "xyz",
            domain: ".github.com",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
            expirationDate: 1893456000,
          },
        ],
      }),
    });

    assert.equal(transferRes.status, 200);
    assert.equal(transferRes.json.ok, true);
    assert.equal(transferRes.json.importedCount, 1);
    assert.equal(receivedCookies.length, 1);
    assert.equal(receivedCookies[0].name, "sid");
    assert.deepEqual(receivedMeta.domains, ["github.com"]);

    const outcome = await bridge.waitForTransfer();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.reason, "transferred");
    assert.equal(outcome.count, 1);

    // 6. Server auto-closed: replay must fail (ECONNREFUSED or 410)
    await assert.rejects(() =>
      makeRawHttpRequest({
        port: bridge.port,
        method: "POST",
        headers: {
          Host: `127.0.0.1:${bridge.port}`,
          Authorization: `Bearer ${bridge.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ cookies: [] }),
      }),
    );
  } finally {
    await bridge.close();
  }
});

test("startCookieBridgeServer: auto-closes on timeout and supports importCookiesViaCdp", async () => {
  const bridge = await startCookieBridgeServer({
    timeoutMs: 60,
    onImportCookies: async () => {},
  });
  const outcome = await bridge.waitForTransfer();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "timeout");

  // Brute-force protection: 5 invalid auth attempts auto-close server
  const bruteBridge = await startCookieBridgeServer({
    timeoutMs: 5000,
    onImportCookies: async () => {},
  });
  try {
    const crossSiteRes = await makeRawHttpRequest({
      port: bruteBridge.port,
      method: "POST",
      headers: {
        Host: `127.0.0.1:${bruteBridge.port}`,
        "Sec-Fetch-Site": "cross-site",
        Authorization: `Bearer ${bruteBridge.token}`,
      },
      body: JSON.stringify({ cookies: [] }),
    });
    assert.equal(crossSiteRes.status, 403);

    for (let i = 0; i < 5; i += 1) {
      const bad = await makeRawHttpRequest({
        port: bruteBridge.port,
        method: "POST",
        headers: {
          Host: `127.0.0.1:${bruteBridge.port}`,
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ cookies: [] }),
      });
      assert.equal(bad.status, 401);
    }
    const bruteOutcome = await bruteBridge.waitForTransfer();
    assert.equal(bruteOutcome.ok, false);
    assert.equal(bruteOutcome.reason, "auth_failures");
  } finally {
    await bruteBridge.close();
  }

  const cdpCalls = [];
  const summary = await importCookiesViaCdp(
    async (method, params) => {
      cdpCalls.push({ method, params });
      return { success: params.name !== "bad" };
    },
    [
      { name: "ok", value: "1", domain: "example.com" },
      { name: "bad", value: "2", domain: "example.com" },
    ],
  );
  assert.equal(cdpCalls.length, 2);
  assert.equal(cdpCalls[0].method, "Network.setCookie");
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 1);
});

test("extensions/chrome-sync-bridge: valid MV3 manifest and CSP-clean popup", async () => {
  const manifest = JSON.parse(
    await fsp.readFile(path.join(EXTENSION_DIR, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes("cookies"));
  assert.ok(manifest.permissions.includes("tabs"));
  assert.ok(manifest.host_permissions.includes("http://127.0.0.1/*"));
  assert.equal(manifest.action.default_popup, "popup.html");

  const popupHtml = await fsp.readFile(
    path.join(EXTENSION_DIR, "popup.html"),
    "utf8",
  );
  assert.match(popupHtml, /<script src="popup\.js"><\/script>/);
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)/i);
  assert.equal(fs.existsSync(path.join(EXTENSION_DIR, "popup.js")), true);
  assert.equal(fs.existsSync(path.join(EXTENSION_DIR, "README.md")), true);
});
