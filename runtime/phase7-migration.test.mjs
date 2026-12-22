import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  checkWidevineStatus,
  copyWidevineCdmReadOnly,
  startOnboardUiServer,
  syncProfileWithCompanionHistory,
} from "./onboard-ui.mjs";
import {
  BACKUP_DIR_NAME,
  CHROME_WEBSTORE_UPDATE_URL,
  IMPORT_META_FILENAME,
  inspectHistorySafety,
  planProfileSync,
  startCookieBridgeServer,
  syncBrowserProfile,
} from "./profile-sync.mjs";

const EXTENSION_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "extensions",
  "chrome-sync-bridge",
);

const CWS_EXT_1 = "cjpalhdlnbpafiamejdnhcphjbkeiagm";

async function createTempDir(prefix = "my-ego-p7-mig-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeRawHttpRequest({
  port,
  method = "GET",
  path: reqPath = "/",
  headers = {},
  body = "",
}) {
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

async function seedSourceProfile({
  userDataDir,
  profileDir = "Default",
  name,
  email,
  bookmarks,
  history,
  historyWal,
  historyJournal,
  homepage,
  extensionIds = [],
  writeLock = false,
}) {
  const profilePath = path.join(userDataDir, profileDir);
  await fsp.mkdir(profilePath, { recursive: true });
  await fsp.writeFile(
    path.join(userDataDir, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          [profileDir]: { name, user_name: email },
        },
      },
    }),
  );
  if (bookmarks !== undefined) {
    await fsp.writeFile(path.join(profilePath, "Bookmarks"), bookmarks);
  }
  if (history !== undefined) {
    await fsp.writeFile(path.join(profilePath, "History"), history);
  }
  if (historyWal !== undefined) {
    await fsp.writeFile(path.join(profilePath, "History-wal"), historyWal);
  }
  if (historyJournal !== undefined) {
    await fsp.writeFile(
      path.join(profilePath, "History-journal"),
      historyJournal,
    );
  }
  if (writeLock) {
    await fsp.writeFile(path.join(userDataDir, "LOCK"), "synthetic-lock");
  }
  const settings = {};
  for (const id of extensionIds) {
    settings[id] = {
      from_webstore: true,
      manifest: { name: `Ext ${id.slice(0, 6)}`, update_url: CHROME_WEBSTORE_UPDATE_URL },
    };
  }
  await fsp.writeFile(
    path.join(profilePath, "Preferences"),
    JSON.stringify({
      ...(homepage ? { homepage } : {}),
      extensions: { settings },
    }),
  );
}

test("phase7 migration: cross-browser imports into same target dir allocate non-colliding profile without overwriting", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(root, "ChromeUserData");
    const edgeDir = path.join(root, "EdgeUserData");
    const targetDir = path.join(root, "MyEgoUserData");

    const chromeBookmarks = JSON.stringify({ roots: { bookmark_bar: { children: [{ name: "ChromeOnly" }] } } });
    const edgeBookmarks = JSON.stringify({ roots: { bookmark_bar: { children: [{ name: "EdgeOnly" }] } } });

    await seedSourceProfile({
      userDataDir: chromeDir,
      name: "Chrome Personal",
      email: "chrome@example.test",
      bookmarks: chromeBookmarks,
      history: "CHROME_HISTORY_SENTINEL",
      homepage: "https://chrome.example.test",
      extensionIds: [CWS_EXT_1],
    });
    await seedSourceProfile({
      userDataDir: edgeDir,
      name: "Edge Work",
      email: "edge@example.test",
      bookmarks: edgeBookmarks,
      history: "EDGE_HISTORY_SENTINEL",
      homepage: "https://edge.example.test",
      extensionIds: [CWS_EXT_1],
    });

    const r1 = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks", "history", "preferences", "extensions"],
      localAppData,
    });
    assert.equal(r1.targetProfileDir, "Default");
    assert.equal(r1.collisionDetected, false);
    assert.equal(r1.wroteAnything, true);

    // Import metadata must not leak raw source OS paths.
    const meta1 = JSON.parse(
      await fsp.readFile(path.join(targetDir, "Default", IMPORT_META_FILENAME), "utf8"),
    );
    assert.equal(meta1.browser, "chrome");
    assert.match(meta1.sourceFingerprint, /^[0-9a-f]{16}$/);
    assert.equal(JSON.stringify(meta1).includes(chromeDir), false);

    // Second import from Edge targeting the same Default profile dir.
    const r2 = await syncBrowserProfile({
      browser: "edge",
      sourceUserDataDir: edgeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks", "history", "preferences", "extensions"],
      localAppData,
    });
    assert.equal(r2.collisionDetected, true);
    assert.equal(r2.collisionResolved, true);
    assert.equal(r2.collisionReason, "cross_browser");
    assert.equal(r2.requestedTargetProfileDir, "Default");
    assert.equal(r2.targetProfileDir, "edge-Default");
    assert.equal(r2.effectiveStrategy, "new-profile");
    assert.ok(r2.warnings.some((w) => /edge-Default/.test(w)));

    // Chrome's original data MUST be 100% preserved.
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "Bookmarks"), "utf8"),
      chromeBookmarks,
    );
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "History"), "utf8"),
      "CHROME_HISTORY_SENTINEL",
    );
    // Edge data lives cleanly in its own profile folder.
    assert.equal(
      await fsp.readFile(path.join(targetDir, "edge-Default", "Bookmarks"), "utf8"),
      edgeBookmarks,
    );
    assert.equal(
      await fsp.readFile(path.join(targetDir, "edge-Default", "History"), "utf8"),
      "EDGE_HISTORY_SENTINEL",
    );

    const localState = JSON.parse(
      await fsp.readFile(path.join(targetDir, "Local State"), "utf8"),
    );
    assert.equal(localState.profile.info_cache.Default.name, "Chrome Personal");
    assert.equal(localState.profile.info_cache["edge-Default"].name, "Edge Work");
    assert.equal(localState.profile.last_used, "Default");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 migration: same-source reimport backs up existing files; unowned target dir never overwritten; skip/new-profile/overwrite strategies honored", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(root, "ChromeUserData");
    const targetDir = path.join(root, "MyEgoUserData");

    await seedSourceProfile({
      userDataDir: chromeDir,
      name: "Chrome Main",
      email: "user@example.test",
      bookmarks: "CHROME_BM_V1",
      homepage: "https://v1.example.test",
    });

    await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks", "preferences"],
      localAppData,
    });

    // Simulate user editing bookmarks inside my-ego.
    await fsp.writeFile(
      path.join(targetDir, "Default", "Bookmarks"),
      "USER_EDITED_MY_EGO_BOOKMARKS",
    );
    // Source bookmarks updated.
    await fsp.writeFile(
      path.join(chromeDir, "Default", "Bookmarks"),
      "CHROME_BM_V2",
    );

    // 1. Same-source reimport (auto -> backup) preserves user-edited bookmarks in backup dir!
    const reimport = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks"],
      localAppData,
    });
    assert.equal(reimport.collisionDetected, true);
    assert.equal(reimport.collisionReason, "same_source_reimport");
    assert.equal(reimport.effectiveStrategy, "backup");
    assert.equal(reimport.backups.length, 1);
    assert.ok(reimport.items.bookmarks.backupPath);
    assert.equal(
      await fsp.readFile(reimport.items.bookmarks.backupPath, "utf8"),
      "USER_EDITED_MY_EGO_BOOKMARKS",
    );
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "Bookmarks"), "utf8"),
      "CHROME_BM_V2",
    );
    assert.ok(reimport.warnings.some((w) => w.includes(BACKUP_DIR_NAME)));

    // 2. Skip strategy preserves existing file untouched and writes nothing.
    await fsp.writeFile(path.join(chromeDir, "Default", "Bookmarks"), "CHROME_BM_V3");
    const skipped = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks"],
      conflictStrategy: "skip",
      localAppData,
    });
    assert.equal(skipped.items.bookmarks.synced, false);
    assert.equal(skipped.items.bookmarks.reason, "exists");
    assert.equal(skipped.wroteAnything, false);
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "Bookmarks"), "utf8"),
      "CHROME_BM_V2",
    );

    // 3. Explicit new-profile strategy allocates new sibling even for same source.
    const forcedNew = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks"],
      conflictStrategy: "new-profile",
      localAppData,
    });
    assert.equal(forcedNew.collisionResolved, true);
    assert.equal(forcedNew.targetProfileDir, "chrome-Default");
    assert.equal(
      await fsp.readFile(path.join(targetDir, "chrome-Default", "Bookmarks"), "utf8"),
      "CHROME_BM_V3",
    );

    // 4. Explicit overwrite emits warning and marks overwritten=true.
    const overwritten = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks"],
      conflictStrategy: "overwrite",
      localAppData,
    });
    assert.equal(overwritten.effectiveStrategy, "overwrite");
    assert.equal(overwritten.items.bookmarks.overwritten, true);
    assert.ok(overwritten.warnings.length > 0);

    // 5. Existing unowned profile directory (no import meta) is never overwritten in auto mode.
    const unownedTarget = path.join(root, "UnownedTarget");
    await fsp.mkdir(path.join(unownedTarget, "Default"), { recursive: true });
    await fsp.writeFile(
      path.join(unownedTarget, "Default", "Bookmarks"),
      "EXISTING_MANUAL_USER_DATA",
    );
    const rUnowned = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: unownedTarget,
      items: ["bookmarks"],
      localAppData,
    });
    assert.equal(rUnowned.collisionDetected, true);
    assert.equal(rUnowned.collisionReason, "existing_unowned_profile");
    assert.equal(rUnowned.targetProfileDir, "chrome-Default");
    assert.equal(
      await fsp.readFile(path.join(unownedTarget, "Default", "Bookmarks"), "utf8"),
      "EXISTING_MANUAL_USER_DATA",
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 migration: zero writes when nothing is selected (including existing Local State untouched)", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(root, "ChromeUserData");
    const freshTarget = path.join(root, "FreshTarget");
    const existingTarget = path.join(root, "ExistingTarget");

    await seedSourceProfile({
      userDataDir: chromeDir,
      name: "Should Not Write",
      email: "leak-check@example.test",
      bookmarks: "BM",
      history: "HIST",
      extensionIds: [CWS_EXT_1],
    });

    // 1. Fresh target directory must NOT even be created.
    const emptyArrReport = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: freshTarget,
      items: [],
      localAppData,
    });
    assert.equal(emptyArrReport.noOp, true);
    assert.equal(emptyArrReport.wroteAnything, false);
    assert.equal(emptyArrReport.items.localState.updated, false);
    assert.equal(fs.existsSync(freshTarget), false);

    // 2. Object with all false values via wrapper must also write nothing.
    const allFalseReport = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: freshTarget,
      items: { bookmarks: false, history: false, preferences: false, extensions: false },
      localAppData,
    });
    assert.equal(allFalseReport.noOp, true);
    assert.equal(allFalseReport.wroteAnything, false);
    assert.equal(fs.existsSync(freshTarget), false);

    // 3. Existing target Local State must remain byte-for-byte unchanged.
    await fsp.mkdir(existingTarget, { recursive: true });
    const origLocalState = JSON.stringify({ profile: { info_cache: { Default: { name: "KeepMe", user_name: "keep@example.test" } }, last_used: "Default" } });
    await fsp.writeFile(path.join(existingTarget, "Local State"), origLocalState);

    await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: existingTarget,
      items: [],
      localAppData,
    });
    assert.equal(
      await fsp.readFile(path.join(existingTarget, "Local State"), "utf8"),
      origLocalState,
    );

    // 4. Omitted items defaults strictly to opt-in (all false, zero writes).
    const omittedTarget = path.join(root, "OmittedTarget");
    const omittedReport = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: omittedTarget,
      localAppData,
    });
    assert.equal(omittedReport.noOp, true);
    assert.equal(omittedReport.wroteAnything, false);
    assert.equal(fs.existsSync(omittedTarget), false);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 migration: External Extensions manifest conflict backed up or skipped; companion history respects collision dir", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(root, "ChromeUserData");
    const edgeDir = path.join(root, "EdgeUserData");
    const targetDir = path.join(root, "MyEgoUserData");

    await seedSourceProfile({
      userDataDir: chromeDir,
      name: "Chrome",
      email: "c@example.test",
      history: "CHROME_HIST",
      historyJournal: "CHROME_JOURNAL",
      extensionIds: [CWS_EXT_1],
    });
    await seedSourceProfile({
      userDataDir: edgeDir,
      name: "Edge",
      email: "e@example.test",
      history: "EDGE_HIST",
      historyWal: "EDGE_WAL",
    });

    const extDir = path.join(targetDir, "External Extensions");
    await fsp.mkdir(extDir, { recursive: true });
    const manifestPath = path.join(extDir, `${CWS_EXT_1}.json`);
    const customManifest = JSON.stringify({ external_update_url: "https://custom.example/update" });
    await fsp.writeFile(manifestPath, customManifest);

    const extReport = await syncBrowserProfile({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["extensions"],
      conflictStrategy: "backup",
      localAppData,
    });
    assert.ok(extReport.backups.length >= 1);
    assert.equal(await fsp.readFile(extReport.backups[0], "utf8"), customManifest);

    // Companion history refuses unsafe non-empty History-journal / History-wal / LOCK,
    // and copies clean History into collision-resolved edge-Default without touching Chrome.
    const unsafeHistReport = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["history"],
      localAppData,
    });
    assert.equal(unsafeHistReport.items.history.synced, false);
    assert.equal(unsafeHistReport.items.history.skipped, true);
    assert.equal(unsafeHistReport.items.history.reason, "uncheckpointed_sqlite");
    assert.equal(fs.existsSync(path.join(targetDir, "Default", "History")), false);

    // Clean Chrome & Edge profiles copy cleanly and never collide.
    await fsp.unlink(path.join(chromeDir, "Default", "History-journal"));
    await fsp.unlink(path.join(edgeDir, "Default", "History-wal"));

    const chromeClean = await syncProfileWithCompanionHistory({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["history"],
      localAppData,
    });
    assert.equal(chromeClean.items.history.synced, true);
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "History"), "utf8"),
      "CHROME_HIST",
    );

    const edgeHistReport = await syncProfileWithCompanionHistory({
      browser: "edge",
      sourceUserDataDir: edgeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["history"],
      localAppData,
    });
    assert.equal(edgeHistReport.targetProfileDir, "edge-Default");
    assert.equal(
      await fsp.readFile(path.join(targetDir, "Default", "History"), "utf8"),
      "CHROME_HIST",
    );
    assert.equal(
      await fsp.readFile(path.join(targetDir, "edge-Default", "History"), "utf8"),
      "EDGE_HIST",
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 migration: planProfileSync and inspectHistorySafety are strictly read-only and surface lock/WAL/mixed hazards", async () => {
  const root = await createTempDir();
  try {
    const localAppData = path.join(root, "LocalAppData");
    const chromeDir = path.join(root, "ChromeUserData");
    const targetDir = path.join(root, "PlanTarget");

    await seedSourceProfile({
      userDataDir: chromeDir,
      name: "Active Chrome",
      email: "a@example.test",
      bookmarks: "BM",
      history: "HIST",
      historyWal: "WAL_DATA",
      historyJournal: "JOURNAL_DATA",
      writeLock: true,
      extensionIds: [CWS_EXT_1],
    });

    const safety = await inspectHistorySafety(chromeDir, "Default");
    assert.equal(safety.safe, false);
    assert.equal(safety.hasBrowserLock, true);
    assert.equal(safety.hasWal, true);
    assert.equal(safety.hasJournal, true);
    assert.equal(safety.mixedWalAndJournal, true);
    assert.ok(safety.warnings.some((w) => /active or locked/i.test(w)));
    assert.ok(safety.warnings.some((w) => /both non-empty/i.test(w)));

    const plan = await planProfileSync({
      browser: "chrome",
      sourceUserDataDir: chromeDir,
      sourceProfileDir: "Default",
      targetUserDataDir: targetDir,
      items: ["bookmarks", "history"],
      localAppData,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.resolvedTargetProfileDir, "Default");
    assert.equal(plan.historySafety.mixedWalAndJournal, true);
    assert.equal(fs.existsSync(targetDir), false);
    assert.ok(plan.warnings.length > 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("phase7 migration: startCookieBridgeServer reports offline (503), partial (207), and total failure (502) honestly", async () => {
  // 1. Offline failure -> 503 ok:false
  const offlineBridge = await startCookieBridgeServer({
    timeoutMs: 5000,
    onImportCookies: async () => ({
      ok: false,
      mode: "failed_offline",
      succeeded: 0,
      failed: 2,
      error: "Browser pipe offline",
    }),
  });
  try {
    const res = await makeRawHttpRequest({
      port: offlineBridge.port,
      method: "POST",
      path: "/import",
      headers: {
        Host: `127.0.0.1:${offlineBridge.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: `Bearer ${offlineBridge.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [
          { name: "a", value: "1", domain: "example.com" },
          { name: "b", value: "2", domain: "example.com" },
        ],
      }),
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.receivedCount, 2);
    assert.equal(res.json.importedCount, 0);
    assert.equal(res.json.failedCount, 2);
    const out = await offlineBridge.waitForTransfer();
    assert.equal(out.ok, false);
    assert.equal(out.reason, "failed_offline");
  } finally {
    await offlineBridge.close();
  }

  // 2. Partial failure -> 207 ok:false partial:true
  const partialBridge = await startCookieBridgeServer({
    timeoutMs: 5000,
    onImportCookies: async () => ({
      mode: "cdp",
      succeeded: 1,
      failed: 1,
      errors: [{ name: "bad", error: "rejected" }],
    }),
  });
  try {
    const res = await makeRawHttpRequest({
      port: partialBridge.port,
      method: "POST",
      path: "/import",
      headers: {
        Host: `127.0.0.1:${partialBridge.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: `Bearer ${partialBridge.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [
          { name: "good", value: "1", domain: "example.com" },
          { name: "bad", value: "2", domain: "example.com" },
        ],
      }),
    });
    assert.equal(res.status, 207);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.partial, true);
    assert.equal(res.json.receivedCount, 2);
    assert.equal(res.json.importedCount, 1);
    assert.equal(res.json.failedCount, 1);
    const out = await partialBridge.waitForTransfer();
    assert.equal(out.ok, false);
    assert.equal(out.reason, "partial");
  } finally {
    await partialBridge.close();
  }

  // 3. Total CDP rejection -> 502 ok:false
  const failBridge = await startCookieBridgeServer({
    timeoutMs: 5000,
    onImportCookies: async () => ({
      mode: "cdp",
      succeeded: 0,
      failed: 1,
      errors: [{ name: "bad", error: "rejected" }],
    }),
  });
  try {
    const res = await makeRawHttpRequest({
      port: failBridge.port,
      method: "POST",
      path: "/import",
      headers: {
        Host: `127.0.0.1:${failBridge.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: `Bearer ${failBridge.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [{ name: "bad", value: "2", domain: "example.com" }],
      }),
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.importedCount, 0);
    assert.equal(res.json.failedCount, 1);
  } finally {
    await failBridge.close();
  }
});

test("phase7 migration: chrome-sync-bridge minimizes permissions, avoids auto-scan, and previews exact scope", async () => {
  const manifest = JSON.parse(
    await fsp.readFile(path.join(EXTENSION_DIR, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.equal(manifest.host_permissions.includes("<all_urls>"), false);
  assert.ok(Array.isArray(manifest.optional_host_permissions));
  assert.ok(manifest.optional_host_permissions.includes("https://*/*"));

  const popupHtml = await fsp.readFile(path.join(EXTENSION_DIR, "popup.html"), "utf8");
  const popupJs = await fsp.readFile(path.join(EXTENSION_DIR, "popup.js"), "utf8");
  const readme = await fsp.readFile(path.join(EXTENSION_DIR, "README.md"), "utf8");

  assert.match(popupHtml, /id="scopePreview"/);
  assert.match(popupHtml, /id="consentChk"/);
  assert.match(popupHtml, /id="previewScopeBtn"/);
  assert.match(popupHtml, /<script src="popup\.js"><\/script>/);
  assert.doesNotMatch(popupHtml, /<script(?![^>]*\bsrc=)/i);

  assert.doesNotMatch(popupJs, /chrome\.cookies\.getAll\(\s*\{\s*\}\s*\)/);
  assert.match(popupJs, /chrome\.permissions\.request/);
  assert.match(popupJs, /partitionKey/);
  assert.match(popupJs, /response\.status === 207/);
  assert.match(popupJs, /response\.status === 502/);
  assert.match(popupJs, /response\.status === 503/);
  assert.doesNotMatch(readme, /g:\\ego\\my-ego/i);
});

test("phase7 migration: onboard-ui defaults opt-in unchecked, warns on plaintext CSV, removes CDM copy promotion, and exposes read-only preview", async () => {
  const root = await createTempDir();
  const localAppData = path.join(root, "LocalAppData");
  const chromeDir = path.join(root, "ChromeUserData");
  const targetDir = path.join(root, "TargetUserData");
  const chromeAppDir = path.join(root, "ProgramFiles", "Google", "Chrome", "Application");
  const wvSrc = path.join(chromeAppDir, "132.0.1.0", "WidevineCdm");
  const wvDllDir = path.join(wvSrc, "_platform_specific", "win_x64");

  await seedSourceProfile({
    userDataDir: chromeDir,
    name: "Synthetic",
    email: "s@example.test",
    bookmarks: "BM",
  });
  await fsp.mkdir(wvDllDir, { recursive: true });
  await fsp.writeFile(path.join(wvSrc, "manifest.json"), JSON.stringify({ version: "4.10.2891.0" }));
  await fsp.writeFile(path.join(wvDllDir, "widevinecdm.dll"), "dummy");

  const ui = await startOnboardUiServer({
    targetUserDataDir: targetDir,
    localAppData,
    discoverOptions: { browserRoots: { chrome: chromeDir }, browsers: ["chrome"] },
    widevineSearchRoots: [{ browser: "chrome", baseDir: chromeAppDir, kind: "app-versioned" }],
  });

  try {
    // 1. HTML defaults must be strictly opt-in (unchecked) + plaintext CSV warning + no CDM copy button
    const htmlRes = await makeRawHttpRequest({
      port: ui.port,
      path: `/?token=${ui.token}`,
      headers: { Host: `127.0.0.1:${ui.port}` },
    });
    assert.equal(htmlRes.status, 200);
    for (const id of ["chkBookmarks", "chkHistory", "chkPreferences", "chkExtensions", "chkSyncConsent", "chkSetDefault"]) {
      const m = htmlRes.text.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
      assert.ok(m, `Expected checkbox ${id}`);
      assert.doesNotMatch(m[0], /\bchecked\b/i, `Checkbox ${id} must default to unchecked`);
    }
    assert.match(htmlRes.text, /UNENCRYPTED PLAINTEXT CSV/i);
    assert.match(htmlRes.text, /Sign in directly/i);
    assert.doesNotMatch(htmlRes.text, /copyWidevineBtn/);

    // 2. Read-only /api/sync-profile/preview must not create targetDir
    const prevRes = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile/preview",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeDir,
        profileDir: "Default",
        items: ["bookmarks"],
      }),
    });
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.json.plan.resolvedTargetProfileDir, "Default");
    assert.equal(fs.existsSync(targetDir), false);

    // 3. Widevine API does not promote copying and blocks /api/widevine/copy (403)
    const wvRes = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/widevine",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(wvRes.status, 200);
    assert.equal(wvRes.json.copyAllowedByDefault, false);
    assert.match(wvRes.json.hint, /disabled by default/i);

    const wvCopyApi = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/widevine/copy",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sourcePath: wvSrc }),
    });
    assert.equal(wvCopyApi.status, 403);
    assert.match(wvCopyApi.json.error, /licensing/i);

    // Direct helper checkWidevineStatus + copyWidevineCdmReadOnly warning
    const stDirect = await checkWidevineStatus({
      releaseDir: path.join(root, "EmptyRelease"),
      userDataDir: targetDir,
      searchRoots: [],
    });
    assert.equal(stDirect.copyAllowedByDefault, false);
    const copiedDirect = await copyWidevineCdmReadOnly({
      sourcePath: wvSrc,
      targetUserDataDir: targetDir,
      localAppData,
    });
    assert.match(copiedDirect.licenseWarning, /proprietary licensed/i);

    // 4. POST /api/sync-profile without explicit consent:true returns 400 and writes nothing.
    const consentTarget = path.join(root, "ConsentTarget");
    const noConsentRes = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeDir,
        profileDir: "Default",
        targetUserDataDir: consentTarget,
        items: ["bookmarks"],
      }),
    });
    assert.equal(noConsentRes.status, 400);
    assert.equal(noConsentRes.json.ok, false);
    assert.match(noConsentRes.json.error, /consent/i);
    assert.equal(fs.existsSync(consentTarget), false);

    // With explicit consent:true it proceeds.
    const withConsentRes = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/sync-profile",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        browser: "chrome",
        userDataDir: chromeDir,
        profileDir: "Default",
        targetUserDataDir: consentTarget,
        items: ["bookmarks"],
        consent: true,
      }),
    });
    assert.equal(withConsentRes.status, 200);
    assert.equal(withConsentRes.json.report.items.bookmarks.synced, true);

    // 5. Offline cookie bridge returns 503 ok:false and NEVER increments synced counters.
    const startOff = await makeRawHttpRequest({
      port: ui.port,
      method: "POST",
      path: "/api/cookie-bridge/start",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(startOff.status, 200);

    const pushOff = await makeRawHttpRequest({
      port: startOff.json.port,
      method: "POST",
      path: "/import",
      headers: {
        Host: `127.0.0.1:${startOff.json.port}`,
        Origin: `chrome-extension://${CWS_EXT_1}`,
        Authorization: `Bearer ${startOff.json.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cookies: [{ name: "sid", value: "x", domain: ".offline.example" }],
      }),
    });
    assert.equal(pushOff.status, 503);
    assert.equal(pushOff.json.ok, false);
    assert.equal(pushOff.json.receivedCount, 1);
    assert.equal(pushOff.json.importedCount, 0);
    assert.equal(pushOff.json.failedCount, 1);

    const stOff = await makeRawHttpRequest({
      port: ui.port,
      path: "/api/cookie-bridge/status",
      headers: {
        Host: `127.0.0.1:${ui.port}`,
        Authorization: `Bearer ${ui.token}`,
      },
    });
    assert.equal(stOff.status, 200);
    assert.equal(stOff.json.syncedSitesCount, 0);
    assert.equal(stOff.json.transferredCookiesCount, 0);
    assert.equal(stOff.json.failedCookiesCount, 1);
    assert.equal(stOff.json.receivedCookiesCount, 1);
    assert.deepEqual(stOff.json.domains, []);
    assert.equal(stOff.json.lastMode, "failed_offline");
    assert.ok(stOff.json.lastError);
  } finally {
    await ui.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
