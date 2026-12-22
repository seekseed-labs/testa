/**
 * Read-only Windows browser profile discovery, safe profile sync into `my-ego`,
 * and one-time localhost Cookie Bridge server for Chrome Manifest V3 handoff.
 *
 * Security invariants:
 * - Source Chrome / Edge / Brave User Data directories are accessed strictly
 *   read-only; lock files (`LOCK`, `lockfile`, `Singleton*`, `*-shm`) are
 *   never created, modified, or copied.
 * - `syncBrowserProfile` refuses to write into any real Chrome / Edge / Brave
 *   User Data directory.
 * - `startCookieBridgeServer` binds strictly to `127.0.0.1` on an ephemeral
 *   port, enforces a single-use 256-bit Bearer token (`timingSafeEqual`),
 *   validates `Host` / `Origin` / `POST` method, and auto-closes after transfer
 *   or timeout.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const SUPPORTED_BROWSERS = Object.freeze(["chrome", "edge", "brave"]);

export const CHROME_WEBSTORE_UPDATE_URL =
  "https://clients2.google.com/service/update2/crx";

const DEFAULT_AVATAR_ICON = "chrome://theme/IDR_PROFILE_AVATAR_26";
const DEFAULT_COOKIE_BRIDGE_TIMEOUT_MS = 120_000;
const MAX_COOKIE_BRIDGE_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_AUTH_FAILURES = 5;
const LOCK_RETRY_DELAYS_MS = [25, 60, 120];
const VALID_EXTENSION_ID_RE = /^[a-p]{32}$/;
const VALID_EXTENSION_ORIGIN_RE = /^(?:chrome-extension|extension):\/\/[a-p]{32}$/;

export const IMPORT_META_FILENAME = ".my-ego-import-meta.json";
export const BACKUP_DIR_NAME = ".my-ego-backups";
export const VALID_CONFLICT_STRATEGIES = Object.freeze([
  "auto",
  "new-profile",
  "backup",
  "skip",
  "overwrite",
]);

const BROWSER_LOCK_FILENAMES = Object.freeze([
  "LOCK",
  "lockfile",
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
]);

const SAFE_PREFERENCE_KEYS = Object.freeze([
  "default_search_provider_data",
  "default_search_provider",
  "search_provider_overrides",
  "intl",
  "homepage",
  "homepage_is_newtabpage",
  "bookmark_bar",
  "session",
  "spellcheck",
  "translate",
  "autofill",
]);

const SAFE_BROWSER_SUBKEYS = Object.freeze([
  "show_home_button",
  "custom_chrome_frame",
  "has_seen_welcome_page",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveLocalAppData(explicitLocalAppData) {
  if (explicitLocalAppData) {
    return path.resolve(explicitLocalAppData);
  }
  return (
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
  );
}

/**
 * Returns default Windows User Data directory paths for supported browsers.
 * @param {string} [localAppData]
 * @returns {{ chrome: string, edge: string, brave: string }}
 */
export function getDefaultBrowserRoots(localAppData) {
  const base = resolveLocalAppData(localAppData);
  return {
    chrome: path.join(base, "Google", "Chrome", "User Data"),
    edge: path.join(base, "Microsoft", "Edge", "User Data"),
    brave: path.join(base, "BraveSoftware", "Brave-Browser", "User Data"),
  };
}

/**
 * Resolves the default `my-ego` target User Data directory.
 * @returns {string}
 */
export function resolveDefaultTargetUserDataDir() {
  if (process.env.MY_EGO_USER_DATA_DIR) {
    return path.resolve(process.env.MY_EGO_USER_DATA_DIR);
  }
  if (process.platform === "win32") {
    return path.join(resolveLocalAppData(), "my-ego", "UserData");
  }
  return path.join(os.homedir(), ".config", "my-ego", "UserData");
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(candidatePath, protectedRoot) {
  const candidate = normalizePathForCompare(candidatePath);
  const root = normalizePathForCompare(protectedRoot);
  if (candidate === root) {
    return true;
  }
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertNotRealBrowserDir(targetUserDataDir, localAppData) {
  const roots = getDefaultBrowserRoots(localAppData);
  for (const [browser, root] of Object.entries(roots)) {
    if (isSameOrInsideDir(targetUserDataDir, root)) {
      throw new Error(
        `Refusing to write into real ${browser} user data directory: ${targetUserDataDir}`,
      );
    }
  }
}

function assertSafeProfileDirName(profileDir, label = "profileDir") {
  if (typeof profileDir !== "string" || profileDir.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (
    profileDir === "." ||
    profileDir === ".." ||
    profileDir.includes("/") ||
    profileDir.includes("\\") ||
    profileDir.includes("\0")
  ) {
    throw new Error(`${label} contains unsafe path characters: ${profileDir}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLockOrBusyError(err) {
  const code = err && typeof err === "object" ? err.code : undefined;
  return code === "EBUSY" || code === "EACCES" || code === "EPERM";
}

async function copyFileViaReadFd(srcPath, destPath) {
  const fh = await fsp.open(srcPath, fs.constants.O_RDONLY);
  const out = await fsp.open(destPath, "w");
  try {
    const chunkSize = 64 * 1024;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    while (true) {
      const { bytesRead } = await fh.read(buffer, 0, chunkSize, offset);
      if (bytesRead === 0) {
        break;
      }
      await out.write(buffer, 0, bytesRead);
      offset += bytesRead;
    }
    return offset;
  } finally {
    await out.close().catch(() => {});
    await fh.close().catch(() => {});
  }
}

/**
 * Safely copies a possibly live-locked source file to a destination path in
 * our own temp/target area without ever opening the source for write or
 * touching lock files.
 *
 * Strategy:
 * 1. Try `fsp.copyFile` directly (with short retries on EBUSY/EACCES/EPERM).
 * 2. Fall back to `fsp.open(src, O_RDONLY)` chunked read into a temp file.
 *
 * @param {string} srcPath
 * @param {string} destPath
 * @returns {Promise<{ ok: boolean, method: "copy" | "fd-fallback", bytes: number }>}
 */
async function safeReadOnlyCopyToTemp(srcPath, destPath) {
  let lastError = null;
  for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await fsp.copyFile(srcPath, destPath);
      const st = await fsp.stat(destPath);
      return { ok: true, method: "copy", bytes: st.size };
    } catch (err) {
      lastError = err;
      if (!isLockOrBusyError(err)) {
        throw err;
      }
      if (attempt < LOCK_RETRY_DELAYS_MS.length) {
        await sleep(LOCK_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  try {
    const bytes = await copyFileViaReadFd(srcPath, destPath);
    return { ok: true, method: "fd-fallback", bytes };
  } catch (fallbackErr) {
    throw fallbackErr || lastError;
  }
}

async function readFileReadOnlyUtf8(filePath) {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (!isLockOrBusyError(err)) {
      throw err;
    }
    const tmpDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "my-ego-ro-read-"),
    );
    try {
      const tmpFile = path.join(tmpDir, "payload");
      await safeReadOnlyCopyToTemp(filePath, tmpFile);
      return await fsp.readFile(tmpFile, "utf8");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function readJsonSafe(filePath) {
  try {
    const raw = await readFileReadOnlyUtf8(filePath);
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${rand}`,
  );
  await fsp.writeFile(tmpPath, data);
  try {
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function fileExistsNonEmpty(filePath) {
  try {
    const st = await fsp.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function fileExists(filePath) {
  try {
    const st = await fsp.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function getFileSizeOrNull(filePath) {
  try {
    const st = await fsp.stat(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

function normalizeConflictStrategy(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return "auto";
  }
  const normalized = String(raw).toLowerCase().trim();
  if (!VALID_CONFLICT_STRATEGIES.includes(normalized)) {
    throw new Error(
      `Unsupported conflictStrategy "${raw}". Expected one of: ${VALID_CONFLICT_STRATEGIES.join(", ")}`,
    );
  }
  return normalized;
}

/**
 * Computes a short non-reversible fingerprint of the source profile path so
 * same-source reimports can be distinguished from cross-browser or
 * different-source collisions without storing private OS paths in UserData.
 *
 * @param {string} sourceUserDataDir
 * @param {string} sourceProfileDir
 * @returns {string}
 */
export function computeSourceFingerprint(sourceUserDataDir, sourceProfileDir) {
  const normalized = normalizePathForCompare(
    path.join(path.resolve(sourceUserDataDir), sourceProfileDir),
  );
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function sanitizeProfileDirSlug(raw) {
  const cleaned = String(raw || "Profile")
    .trim()
    .replace(/[\\/:*?"<>|\0]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || "Profile";
}

async function dirHasProfileData(dirPath) {
  let entries;
  try {
    entries = await fsp.readdir(dirPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
  return entries.some(
    (name) => name !== BACKUP_DIR_NAME && name !== IMPORT_META_FILENAME,
  );
}

async function readImportMeta(profilePath) {
  return readJsonSafe(path.join(profilePath, IMPORT_META_FILENAME));
}

async function writeImportMeta(profilePath, meta) {
  await writeFileAtomic(
    path.join(profilePath, IMPORT_META_FILENAME),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
}

async function allocateNonCollidingProfileDir(
  targetUserDataDir,
  requestedProfileDir,
  browser,
  targetInfoCache,
) {
  const baseSlug = sanitizeProfileDirSlug(requestedProfileDir);
  const candidates = [];
  if (browser) {
    candidates.push(`${sanitizeProfileDirSlug(browser)}-${baseSlug}`);
  }
  for (let i = 2; i <= 1000; i += 1) {
    candidates.push(
      browser
        ? `${sanitizeProfileDirSlug(browser)}-${baseSlug}-${i}`
        : `${baseSlug}-${i}`,
    );
  }

  for (const candidate of candidates) {
    assertSafeProfileDirName(candidate, "allocatedProfileDir");
    if (targetInfoCache && Object.prototype.hasOwnProperty.call(targetInfoCache, candidate)) {
      continue;
    }
    const candidatePath = path.join(targetUserDataDir, candidate);
    if (await dirHasProfileData(candidatePath)) {
      continue;
    }
    return candidate;
  }
  throw new Error(
    `Unable to allocate a non-colliding profile directory for "${requestedProfileDir}"`,
  );
}

function createBackupSessionDir(baseDir) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(4).toString("hex");
  return path.join(baseDir, BACKUP_DIR_NAME, `${ts}-${rand}`);
}

/**
 * Copies an existing target file into a timestamped backup directory and
 * verifies its byte size before any replacement or removal occurs.
 */
async function backupFileBeforeChange(targetRoot, filePath, backupSessionDir) {
  const srcStat = await fsp.stat(filePath);
  const rel = path.relative(targetRoot, filePath);
  const safeRel =
    rel && !rel.startsWith("..") && !path.isAbsolute(rel)
      ? rel
      : path.basename(filePath);
  const backupPath = path.join(backupSessionDir, safeRel);
  await fsp.mkdir(path.dirname(backupPath), { recursive: true });
  await fsp.copyFile(filePath, backupPath);
  const bakStat = await fsp.stat(backupPath);
  if (bakStat.size !== srcStat.size) {
    throw new Error(
      `Backup verification failed for ${filePath} (expected ${srcStat.size} bytes, got ${bakStat.size})`,
    );
  }
  return backupPath;
}

/**
 * Read-only inspection of source SQLite History lock and companion files.
 * Reports whether raw file copying is potentially unsafe due to live browser
 * locks, WAL frames, rollback journals, or mixed WAL+journal state.
 *
 * @param {string} sourceUserDataDir
 * @param {string} sourceProfileDir
 */
export async function inspectHistorySafety(sourceUserDataDir, sourceProfileDir) {
  const rootDir = path.resolve(sourceUserDataDir);
  const profilePath = path.join(rootDir, sourceProfileDir);

  const lockFiles = [];
  for (const name of BROWSER_LOCK_FILENAMES) {
    const rootLock = path.join(rootDir, name);
    if ((await getFileSizeOrNull(rootLock)) !== null) {
      lockFiles.push(name);
    }
    const profLock = path.join(profilePath, name);
    if ((await getFileSizeOrNull(profLock)) !== null) {
      lockFiles.push(`${sourceProfileDir}/${name}`);
    }
  }

  const [walBytes, journalBytes, shmBytes] = await Promise.all([
    getFileSizeOrNull(path.join(profilePath, "History-wal")),
    getFileSizeOrNull(path.join(profilePath, "History-journal")),
    getFileSizeOrNull(path.join(profilePath, "History-shm")),
  ]);

  const hasBrowserLock = lockFiles.length > 0;
  const hasWal = walBytes !== null && walBytes > 0;
  const hasJournal = journalBytes !== null && journalBytes > 0;
  const hasShm = shmBytes !== null;
  const mixedWalAndJournal = hasWal && hasJournal;

  const warnings = [];
  if (hasBrowserLock) {
    warnings.push(
      `Source browser appears active or locked (${lockFiles.join(", ")}); raw History copy may be inconsistent.`,
    );
  }
  if (mixedWalAndJournal) {
    warnings.push(
      "Source profile has both non-empty History-wal and History-journal; raw copying both is unsafe for SQLite consistency.",
    );
  } else if (hasWal) {
    warnings.push(
      "Source profile has an uncheckpointed History-wal file; close the source browser before copying History for best consistency.",
    );
  } else if (hasJournal) {
    warnings.push(
      "Source profile has a non-empty History-journal file; close the source browser before copying History.",
    );
  }

  return {
    safe: !hasBrowserLock && !mixedWalAndJournal && !hasWal && !hasJournal,
    hasBrowserLock,
    lockFiles,
    hasWal,
    walBytes: walBytes ?? 0,
    hasJournal,
    journalBytes: journalBytes ?? 0,
    hasShm,
    mixedWalAndJournal,
    warnings,
  };
}

function isChromeWebStoreUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("https://clients2.google.com/service/update2/crx") ||
    trimmed.startsWith("http://clients2.google.com/service/update2/crx") ||
    trimmed.startsWith("https://chrome.google.com/webstore") ||
    trimmed.startsWith("https://chromewebstore.google.com/")
  );
}

/**
 * Extracts Chrome Web Store extension metadata from a parsed Chrome
 * `Preferences` object (`extensions.settings`).
 *
 * Excludes component/internal extensions (`location === 5 || location === 10`),
 * unpacked sideloaded extensions (`location === 4`), and default-installed
 * non-webstore extensions.
 *
 * @param {Record<string, unknown> | null | undefined} prefs
 * @returns {Array<{ id: string, name: string, updateUrl: string }>}
 */
export function extractChromeWebStoreExtensions(prefs) {
  if (!isPlainObject(prefs)) return [];
  const extensions = prefs.extensions;
  if (!isPlainObject(extensions)) return [];
  const settings = extensions.settings;
  if (!isPlainObject(settings)) return [];

  const found = [];
  for (const [rawId, entry] of Object.entries(settings)) {
    const id = rawId.toLowerCase();
    if (!VALID_EXTENSION_ID_RE.test(id)) {
      continue;
    }
    if (!isPlainObject(entry)) {
      continue;
    }
    const location = entry.location;
    if (location === 4 || location === 5 || location === 10) {
      continue;
    }
    if (entry.was_installed_by_default === true && entry.from_webstore !== true) {
      continue;
    }
    const manifest = isPlainObject(entry.manifest) ? entry.manifest : null;
    const updateUrl =
      (manifest && typeof manifest.update_url === "string"
        ? manifest.update_url
        : undefined) ||
      (typeof entry.update_url === "string" ? entry.update_url : undefined);

    const isCws =
      entry.from_webstore === true || isChromeWebStoreUrl(updateUrl);
    if (!isCws) {
      continue;
    }

    const name =
      manifest && typeof manifest.name === "string" && manifest.name.trim()
        ? manifest.name.trim()
        : id;

    found.push({
      id,
      name,
      updateUrl: CHROME_WEBSTORE_UPDATE_URL,
    });
  }

  found.sort((a, b) => a.id.localeCompare(b.id));
  return found;
}

function compareProfileDirNames(a, b) {
  if (a === "Default" && b !== "Default") return -1;
  if (b === "Default" && a !== "Default") return 1;
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Performs a strictly read-only scan of Windows installed Google Chrome,
 * Microsoft Edge, and Brave User Data directories by reading `Local State`
 * `profile.info_cache`, `Bookmarks`, and `Preferences`.
 *
 * @param {object} [options]
 * @param {string} [options.localAppData] Override `%LOCALAPPDATA%` root.
 * @param {Partial<Record<"chrome" | "edge" | "brave", string>>} [options.browserRoots]
 *   Override per-browser User Data directories (primarily for testing).
 * @param {Array<"chrome" | "edge" | "brave">} [options.browsers]
 *   Optional subset of browsers to scan.
 * @returns {Promise<Array<{
 *   browser: "chrome" | "edge" | "brave",
 *   userDataDir: string,
 *   profileDir: string,
 *   name: string,
 *   email: string,
 *   hasBookmarks: boolean,
 *   extensionCount: number,
 * }>>}
 */
export async function discoverBrowserProfiles(options = {}) {
  const defaultRoots = getDefaultBrowserRoots(options.localAppData);
  const roots = {
    ...defaultRoots,
    ...(isPlainObject(options.browserRoots) ? options.browserRoots : {}),
  };

  const browserList = Array.isArray(options.browsers)
    ? options.browsers
        .map((b) => String(b).toLowerCase().trim())
        .filter((b) => SUPPORTED_BROWSERS.includes(b))
    : SUPPORTED_BROWSERS;

  const profiles = [];

  for (const browser of browserList) {
    const userDataDir = roots[browser];
    if (typeof userDataDir !== "string" || userDataDir.trim().length === 0) {
      continue;
    }
    const localStatePath = path.join(userDataDir, "Local State");
    const localState = await readJsonSafe(localStatePath);
    const infoCache =
      localState &&
      isPlainObject(localState.profile) &&
      isPlainObject(localState.profile.info_cache)
        ? localState.profile.info_cache
        : null;
    if (!infoCache) {
      continue;
    }

    const dirNames = Object.keys(infoCache).sort(compareProfileDirNames);
    for (const profileDir of dirNames) {
      if (
        profileDir === "System Profile" ||
        profileDir === "Guest Profile" ||
        profileDir.includes("/") ||
        profileDir.includes("\\") ||
        profileDir.includes("..")
      ) {
        continue;
      }
      const entry = infoCache[profileDir];
      if (!isPlainObject(entry)) {
        continue;
      }
      if (entry.is_omitted === true || entry.is_ephemeral === true) {
        continue;
      }

      const profilePath = path.join(userDataDir, profileDir);
      const [hasBookmarks, prefs] = await Promise.all([
        fileExistsNonEmpty(path.join(profilePath, "Bookmarks")),
        readJsonSafe(path.join(profilePath, "Preferences")),
      ]);
      const cwsExtensions = extractChromeWebStoreExtensions(prefs);

      const name =
        typeof entry.name === "string" && entry.name.trim().length > 0
          ? entry.name.trim()
          : profileDir;
      const email =
        typeof entry.user_name === "string" ? entry.user_name.trim() : "";

      profiles.push({
        browser,
        userDataDir,
        profileDir,
        name,
        email,
        hasBookmarks,
        extensionCount: cwsExtensions.length,
      });
    }
  }

  return profiles;
}

function normalizeSyncItems(items) {
  const none = {
    bookmarks: false,
    history: false,
    preferences: false,
    extensions: false,
  };
  if (items === undefined || items === null) {
    return none;
  }
  if (Array.isArray(items)) {
    const result = {
      bookmarks: false,
      history: false,
      preferences: false,
      extensions: false,
    };
    for (const raw of items) {
      const key = String(raw).toLowerCase().trim();
      if (key === "bookmarks") result.bookmarks = true;
      else if (key === "history") result.history = true;
      else if (
        key === "preferences" ||
        key === "search_engines" ||
        key === "searchengines"
      ) {
        result.preferences = true;
      } else if (key === "extensions") result.extensions = true;
    }
    return result;
  }
  if (isPlainObject(items)) {
    return {
      bookmarks: Boolean(items.bookmarks),
      history: Boolean(items.history),
      preferences: Boolean(
        items.preferences ?? items.searchEngines ?? items.search_engines,
      ),
      extensions: Boolean(items.extensions),
    };
  }
  throw new TypeError("items must be an array of item names or a plain object");
}

function mergeSafePreferences(sourcePrefs, existingTargetPrefs, profileName) {
  const target = isPlainObject(existingTargetPrefs)
    ? { ...existingTargetPrefs }
    : {};
  const copiedKeys = [];

  for (const key of SAFE_PREFERENCE_KEYS) {
    if (sourcePrefs[key] !== undefined) {
      target[key] = structuredClone(sourcePrefs[key]);
      copiedKeys.push(key);
    }
  }

  if (isPlainObject(sourcePrefs.browser)) {
    const targetBrowser = isPlainObject(target.browser)
      ? { ...target.browser }
      : {};
    let browserCopied = false;
    for (const subkey of SAFE_BROWSER_SUBKEYS) {
      if (sourcePrefs.browser[subkey] !== undefined) {
        targetBrowser[subkey] = structuredClone(sourcePrefs.browser[subkey]);
        browserCopied = true;
      }
    }
    if (browserCopied) {
      target.browser = targetBrowser;
      copiedKeys.push("browser");
    }
  }

  target.profile = {
    ...(isPlainObject(target.profile) ? target.profile : {}),
    name: profileName,
  };

  return { merged: target, copiedKeys };
}

async function resolveConflictContext({
  browser,
  sourceUserDataDir,
  sourceProfileDir,
  targetUserDataDir,
  requestedTargetProfileDir,
  conflictStrategy,
  targetInfoCache,
}) {
  const sourceFingerprint = computeSourceFingerprint(
    sourceUserDataDir,
    sourceProfileDir,
  );
  const requestedTargetPath = path.join(
    targetUserDataDir,
    requestedTargetProfileDir,
  );
  const hasExistingData = await dirHasProfileData(requestedTargetPath);
  const inInfoCache = Boolean(
    targetInfoCache &&
      Object.prototype.hasOwnProperty.call(
        targetInfoCache,
        requestedTargetProfileDir,
      ),
  );
  const targetOccupied = hasExistingData || inInfoCache;

  if (!targetOccupied) {
    return {
      sourceFingerprint,
      targetProfileDir: requestedTargetProfileDir,
      targetProfilePath: requestedTargetPath,
      collisionDetected: false,
      collisionResolved: false,
      collisionReason: null,
      effectiveStrategy: "create",
      existingMeta: null,
      warning: null,
    };
  }

  const existingMeta = await readImportMeta(requestedTargetPath);
  const sameSource = Boolean(
    existingMeta &&
      existingMeta.sourceFingerprint === sourceFingerprint &&
      (existingMeta.browser || null) === (browser || null),
  );
  const collisionReason = sameSource
    ? "same_source_reimport"
    : existingMeta &&
        existingMeta.browser &&
        browser &&
        existingMeta.browser !== browser
      ? "cross_browser"
      : existingMeta
        ? "different_source"
        : "existing_unowned_profile";

  if (
    conflictStrategy === "new-profile" ||
    (conflictStrategy === "auto" && !sameSource)
  ) {
    const allocatedDir = await allocateNonCollidingProfileDir(
      targetUserDataDir,
      requestedTargetProfileDir,
      browser,
      targetInfoCache,
    );
    return {
      sourceFingerprint,
      targetProfileDir: allocatedDir,
      targetProfilePath: path.join(targetUserDataDir, allocatedDir),
      collisionDetected: true,
      collisionResolved: true,
      collisionReason,
      effectiveStrategy: "new-profile",
      existingMeta,
      warning: `Target profile "${requestedTargetProfileDir}" already exists (${collisionReason}); importing into new profile "${allocatedDir}" to preserve existing data.`,
    };
  }

  const effectiveStrategy =
    conflictStrategy === "auto" ? "backup" : conflictStrategy;
  const warning =
    effectiveStrategy === "backup"
      ? `Target profile "${requestedTargetProfileDir}" already exists (${collisionReason}); existing colliding files will be backed up to ${BACKUP_DIR_NAME}/ before replacement.`
      : effectiveStrategy === "skip"
        ? `Target profile "${requestedTargetProfileDir}" already exists (${collisionReason}); existing colliding files will be preserved (skipped).`
        : `Target profile "${requestedTargetProfileDir}" already exists (${collisionReason}); explicit overwrite strategy selected.`;

  return {
    sourceFingerprint,
    targetProfileDir: requestedTargetProfileDir,
    targetProfilePath: requestedTargetPath,
    collisionDetected: true,
    collisionResolved: false,
    collisionReason,
    effectiveStrategy,
    existingMeta,
    warning,
  };
}

/**
 * Strictly read-only preview of what `syncBrowserProfile` would do, including
 * collision resolution, existing file counts, extension manifest diffs, and
 * SQLite History lock/WAL safety status. Never creates directories or writes
 * any file.
 *
 * @param {object} options
 */
export async function planProfileSync(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("planProfileSync(options) requires an options object");
  }

  const browser = options.browser
    ? String(options.browser).toLowerCase().trim()
    : undefined;
  if (browser && !SUPPORTED_BROWSERS.includes(browser)) {
    throw new Error(
      `Unsupported browser "${options.browser}". Expected one of: ${SUPPORTED_BROWSERS.join(", ")}`,
    );
  }

  const roots = getDefaultBrowserRoots(options.localAppData);
  const sourceUserDataDir = options.sourceUserDataDir
    ? path.resolve(options.sourceUserDataDir)
    : browser
      ? roots[browser]
      : null;
  if (!sourceUserDataDir) {
    throw new TypeError("planProfileSync requires sourceUserDataDir or browser");
  }

  const sourceProfileDir = options.sourceProfileDir ?? "Default";
  assertSafeProfileDirName(sourceProfileDir, "sourceProfileDir");

  const targetUserDataDir = path.resolve(
    options.targetUserDataDir || resolveDefaultTargetUserDataDir(),
  );
  const requestedTargetProfileDir = options.targetProfileDir ?? sourceProfileDir;
  assertSafeProfileDirName(requestedTargetProfileDir, "targetProfileDir");
  assertNotRealBrowserDir(targetUserDataDir, options.localAppData);

  const conflictStrategy = normalizeConflictStrategy(
    options.conflictStrategy ?? options.onConflict,
  );
  const sourceProfilePath = path.join(sourceUserDataDir, sourceProfileDir);
  let sourceStat;
  try {
    sourceStat = await fsp.stat(sourceProfilePath);
  } catch {
    sourceStat = null;
  }
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new Error(
      `Source profile directory does not exist: ${sourceProfilePath}`,
    );
  }

  const requested = normalizeSyncItems(options.items);
  const nothingSelected =
    !requested.bookmarks &&
    !requested.history &&
    !requested.preferences &&
    !requested.extensions;

  const [sourceLocalState, sourcePrefs, targetLocalState, historySafety] =
    await Promise.all([
      readJsonSafe(path.join(sourceUserDataDir, "Local State")),
      readJsonSafe(path.join(sourceProfilePath, "Preferences")),
      readJsonSafe(path.join(targetUserDataDir, "Local State")),
      inspectHistorySafety(sourceUserDataDir, sourceProfileDir),
    ]);

  const targetInfoCache =
    targetLocalState &&
    isPlainObject(targetLocalState.profile) &&
    isPlainObject(targetLocalState.profile.info_cache)
      ? targetLocalState.profile.info_cache
      : null;

  const conflict = await resolveConflictContext({
    browser: browser || null,
    sourceUserDataDir,
    sourceProfileDir,
    targetUserDataDir,
    requestedTargetProfileDir,
    conflictStrategy,
    targetInfoCache,
  });

  const sourceCacheEntry =
    sourceLocalState &&
    isPlainObject(sourceLocalState.profile) &&
    isPlainObject(sourceLocalState.profile.info_cache) &&
    isPlainObject(sourceLocalState.profile.info_cache[sourceProfileDir])
      ? sourceLocalState.profile.info_cache[sourceProfileDir]
      : null;

  const profileName =
    (typeof options.profileName === "string" && options.profileName.trim()) ||
    (sourceCacheEntry &&
      typeof sourceCacheEntry.name === "string" &&
      sourceCacheEntry.name.trim()) ||
    (sourcePrefs &&
      isPlainObject(sourcePrefs.profile) &&
      typeof sourcePrefs.profile.name === "string" &&
      sourcePrefs.profile.name.trim()) ||
    conflict.targetProfileDir;

  const warnings = [];
  if (nothingSelected) {
    warnings.push("No items selected; importing now will write nothing.");
  }
  if (!nothingSelected && conflict.warning) {
    warnings.push(conflict.warning);
  }
  if (requested.history && historySafety.warnings.length > 0) {
    warnings.push(...historySafety.warnings);
  }

  const actionForFile = (srcSize, tgtSize) => {
    if (srcSize === null) return "source_missing";
    if (tgtSize === null) return "create";
    if (conflict.effectiveStrategy === "skip") return "skip_existing";
    if (conflict.effectiveStrategy === "backup") return "backup_and_replace";
    if (conflict.effectiveStrategy === "overwrite") return "overwrite";
    return "create";
  };

  const [srcBm, tgtBm, srcHist, tgtHist, tgtPrefs] = await Promise.all([
    getFileSizeOrNull(path.join(sourceProfilePath, "Bookmarks")),
    getFileSizeOrNull(path.join(conflict.targetProfilePath, "Bookmarks")),
    getFileSizeOrNull(path.join(sourceProfilePath, "History")),
    getFileSizeOrNull(path.join(conflict.targetProfilePath, "History")),
    getFileSizeOrNull(path.join(conflict.targetProfilePath, "Preferences")),
  ]);

  const cwsExtensions = sourcePrefs
    ? extractChromeWebStoreExtensions(sourcePrefs)
    : [];
  let existingExtConflicts = 0;
  for (const ext of cwsExtensions) {
    const extPath = path.join(
      targetUserDataDir,
      "External Extensions",
      `${ext.id}.json`,
    );
    if (await fileExists(extPath)) {
      existingExtConflicts += 1;
    }
  }

  return {
    ok: true,
    browser: browser || null,
    sourceUserDataDir,
    sourceProfileDir,
    targetUserDataDir,
    requestedTargetProfileDir,
    resolvedTargetProfileDir: conflict.targetProfileDir,
    profileName,
    nothingSelected,
    conflictStrategy,
    effectiveStrategy: conflict.effectiveStrategy,
    collisionDetected: conflict.collisionDetected,
    collisionResolved: conflict.collisionResolved,
    collisionReason: conflict.collisionReason,
    historySafety,
    items: {
      bookmarks: {
        selected: requested.bookmarks,
        sourceExists: srcBm !== null,
        sourceBytes: srcBm ?? 0,
        targetExists: tgtBm !== null,
        targetBytes: tgtBm ?? 0,
        action: requested.bookmarks ? actionForFile(srcBm, tgtBm) : "disabled",
      },
      history: {
        selected: requested.history,
        sourceExists: srcHist !== null,
        sourceBytes: srcHist ?? 0,
        targetExists: tgtHist !== null,
        targetBytes: tgtHist ?? 0,
        action: requested.history ? actionForFile(srcHist, tgtHist) : "disabled",
      },
      preferences: {
        selected: requested.preferences,
        sourceExists: Boolean(sourcePrefs),
        targetExists: tgtPrefs !== null,
        action: requested.preferences
          ? actionForFile(sourcePrefs ? 1 : null, tgtPrefs)
          : "disabled",
      },
      extensions: {
        selected: requested.extensions,
        sourceExists: Boolean(sourcePrefs),
        extensionCount: cwsExtensions.length,
        existingManifestCount: existingExtConflicts,
        action: requested.extensions
          ? cwsExtensions.length === 0
            ? "none"
            : existingExtConflicts > 0
              ? conflict.effectiveStrategy === "skip"
                ? "skip_existing"
                : "backup_and_update"
              : "create"
          : "disabled",
      },
    },
    warnings,
  };
}

/**
 * Safely syncs Bookmarks, History (via read-only / temp-copy fallback without
 * touching live Chrome locks), safe Preferences / Search Engines, target
 * `Local State` `profile.info_cache`, and Chrome Web Store External Extensions
 * manifests into a `my-ego` target User Data directory.
 *
 * Guarantees:
 * - Zero writes occur when no items are selected (or when zero files change).
 * - Cross-browser / different-source collisions into an occupied target profile
 *   directory NEVER silently overwrite existing files; by default (`"auto"`),
 *   a new non-colliding sibling profile directory is allocated.
 * - Same-source reimports back up colliding target files into `.my-ego-backups/`
 *   before replacing them and record backup paths in the report.
 *
 * @param {object} options
 * @param {"chrome" | "edge" | "brave"} [options.browser]
 * @param {string} [options.sourceUserDataDir]
 * @param {string} [options.sourceProfileDir="Default"]
 * @param {string} [options.targetUserDataDir]
 * @param {string} [options.targetProfileDir]
 * @param {string[] | Record<string, boolean>} [options.items]
 * @param {"auto" | "new-profile" | "backup" | "skip" | "overwrite"} [options.conflictStrategy="auto"]
 * @param {"auto" | "new-profile" | "backup" | "skip" | "overwrite"} [options.onConflict]
 * @param {string} [options.profileName]
 * @param {boolean} [options.setAsDefault=false]
 * @param {string} [options.localAppData]
 * @param {(src: string, dest: string) => Promise<{ ok: boolean, method: string, bytes: number }>} [options._copyFileHelper]
 */
export async function syncBrowserProfile(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("syncBrowserProfile(options) requires an options object");
  }

  const browser = options.browser
    ? String(options.browser).toLowerCase().trim()
    : undefined;
  if (browser && !SUPPORTED_BROWSERS.includes(browser)) {
    throw new Error(
      `Unsupported browser "${options.browser}". Expected one of: ${SUPPORTED_BROWSERS.join(", ")}`,
    );
  }

  const roots = getDefaultBrowserRoots(options.localAppData);
  const sourceUserDataDir = options.sourceUserDataDir
    ? path.resolve(options.sourceUserDataDir)
    : browser
      ? roots[browser]
      : null;

  if (!sourceUserDataDir) {
    throw new TypeError(
      "syncBrowserProfile requires sourceUserDataDir or browser",
    );
  }

  const sourceProfileDir = options.sourceProfileDir ?? "Default";
  assertSafeProfileDirName(sourceProfileDir, "sourceProfileDir");

  const targetUserDataDir = path.resolve(
    options.targetUserDataDir || resolveDefaultTargetUserDataDir(),
  );
  const requestedTargetProfileDir = options.targetProfileDir ?? sourceProfileDir;
  assertSafeProfileDirName(requestedTargetProfileDir, "targetProfileDir");

  assertNotRealBrowserDir(targetUserDataDir, options.localAppData);

  const conflictStrategy = normalizeConflictStrategy(
    options.conflictStrategy ?? options.onConflict,
  );

  const sourceProfilePath = path.join(sourceUserDataDir, sourceProfileDir);
  const requestedTargetProfilePath = path.join(
    targetUserDataDir,
    requestedTargetProfileDir,
  );

  if (
    normalizePathForCompare(sourceProfilePath) ===
    normalizePathForCompare(requestedTargetProfilePath)
  ) {
    throw new Error("source and target profile directories must be distinct");
  }

  let sourceStat;
  try {
    sourceStat = await fsp.stat(sourceProfilePath);
  } catch {
    sourceStat = null;
  }
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new Error(
      `Source profile directory does not exist: ${sourceProfilePath}`,
    );
  }

  const requested = normalizeSyncItems(options.items);
  const nothingSelected =
    !requested.bookmarks &&
    !requested.history &&
    !requested.preferences &&
    !requested.extensions;
  const warnings = [];
  const backups = [];

  // Guarantee zero filesystem writes when nothing is selected.
  if (nothingSelected) {
    return {
      ok: true,
      noOp: true,
      wroteAnything: false,
      browser: browser || null,
      sourceUserDataDir,
      sourceProfileDir,
      targetUserDataDir,
      requestedTargetProfileDir,
      targetProfileDir: requestedTargetProfileDir,
      collisionDetected: false,
      collisionResolved: false,
      collisionReason: null,
      conflictStrategy,
      effectiveStrategy: "none",
      profileName: options.profileName || requestedTargetProfileDir,
      backups,
      items: {
        bookmarks: { synced: false, skipped: true, reason: "not_selected" },
        history: { synced: false, skipped: true, reason: "not_selected" },
        preferences: { synced: false, skipped: true, reason: "not_selected" },
        extensions: {
          synced: false,
          skipped: true,
          reason: "not_selected",
          count: 0,
          extensions: [],
        },
        localState: {
          updated: false,
          skipped: true,
          reason: "no_items_selected",
          profileDir: requestedTargetProfileDir,
          name: options.profileName || requestedTargetProfileDir,
        },
      },
      warnings: ["No sync items selected; no files were written."],
    };
  }

  const copyHelper = options._copyFileHelper || safeReadOnlyCopyToTemp;

  const [sourceLocalState, sourcePrefs, targetLocalStateExisting, historySafety] =
    await Promise.all([
      readJsonSafe(path.join(sourceUserDataDir, "Local State")),
      readJsonSafe(path.join(sourceProfilePath, "Preferences")),
      readJsonSafe(path.join(targetUserDataDir, "Local State")),
      inspectHistorySafety(sourceUserDataDir, sourceProfileDir),
    ]);

  const targetInfoCacheExisting =
    targetLocalStateExisting &&
    isPlainObject(targetLocalStateExisting.profile) &&
    isPlainObject(targetLocalStateExisting.profile.info_cache)
      ? targetLocalStateExisting.profile.info_cache
      : null;

  const conflict = await resolveConflictContext({
    browser: browser || null,
    sourceUserDataDir,
    sourceProfileDir,
    targetUserDataDir,
    requestedTargetProfileDir,
    conflictStrategy,
    targetInfoCache: targetInfoCacheExisting,
  });

  const targetProfileDir = conflict.targetProfileDir;
  const targetProfilePath = conflict.targetProfilePath;

  if (
    normalizePathForCompare(sourceProfilePath) ===
    normalizePathForCompare(targetProfilePath)
  ) {
    throw new Error("source and target profile directories must be distinct");
  }

  if (conflict.warning) {
    warnings.push(conflict.warning);
  }
  if (requested.history && historySafety.warnings.length > 0) {
    warnings.push(...historySafety.warnings);
  }

  const sourceCacheEntry =
    sourceLocalState &&
    isPlainObject(sourceLocalState.profile) &&
    isPlainObject(sourceLocalState.profile.info_cache) &&
    isPlainObject(sourceLocalState.profile.info_cache[sourceProfileDir])
      ? sourceLocalState.profile.info_cache[sourceProfileDir]
      : null;

  const profileName =
    (typeof options.profileName === "string" && options.profileName.trim()) ||
    (sourceCacheEntry &&
      typeof sourceCacheEntry.name === "string" &&
      sourceCacheEntry.name.trim()) ||
    (sourcePrefs &&
      isPlainObject(sourcePrefs.profile) &&
      typeof sourcePrefs.profile.name === "string" &&
      sourcePrefs.profile.name.trim()) ||
    targetProfileDir;

  const profileEmail =
    sourceCacheEntry && typeof sourceCacheEntry.user_name === "string"
      ? sourceCacheEntry.user_name.trim()
      : "";

  const report = {
    ok: true,
    noOp: false,
    wroteAnything: false,
    browser: browser || null,
    sourceUserDataDir,
    sourceProfileDir,
    targetUserDataDir,
    requestedTargetProfileDir,
    targetProfileDir,
    collisionDetected: conflict.collisionDetected,
    collisionResolved: conflict.collisionResolved,
    collisionReason: conflict.collisionReason,
    conflictStrategy,
    effectiveStrategy: conflict.effectiveStrategy,
    historySafety,
    profileName,
    backups,
    items: {
      bookmarks: { synced: false, skipped: true, reason: "disabled" },
      history: { synced: false, skipped: true, reason: "disabled" },
      preferences: { synced: false, skipped: true, reason: "disabled" },
      extensions: {
        synced: false,
        skipped: true,
        reason: "disabled",
        count: 0,
        extensions: [],
      },
      localState: {
        updated: false,
        profileDir: targetProfileDir,
        name: profileName,
      },
    },
    warnings,
  };

  let backupSessionDir = null;
  let extBackupSessionDir = null;
  let wroteProfileData = false;
  let wroteAnyFile = false;

  const ensureBackupForProfileFile = async (targetPath) => {
    if (!(await fileExists(targetPath))) {
      return null;
    }
    if (conflict.effectiveStrategy === "skip") {
      return { skipped: true };
    }
    if (conflict.effectiveStrategy === "backup") {
      if (!backupSessionDir) {
        backupSessionDir = createBackupSessionDir(targetProfilePath);
      }
      const backupPath = await backupFileBeforeChange(
        targetProfilePath,
        targetPath,
        backupSessionDir,
      );
      backups.push(backupPath);
      return { backupPath };
    }
    return { overwritten: true };
  };

  // 1. Bookmarks
  if (requested.bookmarks) {
    const srcBookmarks = path.join(sourceProfilePath, "Bookmarks");
    if (await fileExists(srcBookmarks)) {
      const targetBookmarksPath = path.join(targetProfilePath, "Bookmarks");
      const collisionOutcome = await ensureBackupForProfileFile(targetBookmarksPath);
      if (collisionOutcome?.skipped) {
        report.items.bookmarks = {
          synced: false,
          skipped: true,
          reason: "exists",
        };
      } else {
        const tmpDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), "my-ego-bm-sync-"),
        );
        try {
          const tmpBookmarks = path.join(tmpDir, "Bookmarks");
          const copied = await copyHelper(srcBookmarks, tmpBookmarks);
          const content = await fsp.readFile(tmpBookmarks);
          await writeFileAtomic(targetBookmarksPath, content);
          wroteProfileData = true;
          wroteAnyFile = true;
          report.items.bookmarks = {
            synced: true,
            bytes: copied.bytes,
            ...(collisionOutcome?.backupPath
              ? { backupPath: collisionOutcome.backupPath }
              : {}),
            ...(collisionOutcome?.overwritten ? { overwritten: true } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`Bookmarks copy skipped: ${msg}`);
          report.items.bookmarks = {
            synced: false,
            skipped: true,
            reason: isLockOrBusyError(err) ? "locked" : "error",
            error: msg,
          };
        } finally {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } else {
      report.items.bookmarks = {
        synced: false,
        skipped: true,
        reason: "missing",
      };
    }
  }

  // 2. History (refuse unsafe raw copy of locked/uncheckpointed/mixed SQLite DBs)
  if (requested.history) {
    const srcHistory = path.join(sourceProfilePath, "History");
    if (!historySafety.safe) {
      const reason = historySafety.hasBrowserLock
        ? "source_locked"
        : historySafety.mixedWalAndJournal
          ? "mixed_wal_and_journal"
          : "uncheckpointed_sqlite";
      warnings.push(
        `History copy skipped (${reason}): close the source browser completely before importing History to prevent SQLite corruption.`,
      );
      report.items.history = {
        synced: false,
        skipped: true,
        reason,
        historySafety,
      };
    } else if (await fileExists(srcHistory)) {
      const targetHistoryPath = path.join(targetProfilePath, "History");
      const collisionOutcome = await ensureBackupForProfileFile(targetHistoryPath);
      if (collisionOutcome?.skipped) {
        report.items.history = {
          synced: false,
          skipped: true,
          reason: "exists",
        };
      } else {
        const tmpDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), "my-ego-hist-sync-"),
        );
        try {
          const tmpHistory = path.join(tmpDir, "History");
          const copyRes = await copyHelper(srcHistory, tmpHistory);
          const historyBuf = await fsp.readFile(tmpHistory);
          await writeFileAtomic(targetHistoryPath, historyBuf);
          wroteProfileData = true;
          wroteAnyFile = true;

          // Remove stale -shm / -wal / -journal in target only after backing up non-shm companions.
          await fsp
            .unlink(path.join(targetProfilePath, "History-shm"))
            .catch(() => {});

          report.items.history = {
            synced: true,
            method: copyRes.method === "fd-fallback" ? "temp-copy-fallback" : "copy",
            walCopied: false,
            bytes: copyRes.bytes,
            ...(collisionOutcome?.backupPath
              ? { backupPath: collisionOutcome.backupPath }
              : {}),
            ...(collisionOutcome?.overwritten ? { overwritten: true } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`History copy skipped: ${msg}`);
          report.items.history = {
            synced: false,
            skipped: true,
            reason: isLockOrBusyError(err) ? "locked" : "error",
            error: msg,
          };
        } finally {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } else {
      report.items.history = {
        synced: false,
        skipped: true,
        reason: "missing",
      };
    }
  }

  // 3. Preferences / Search Engines
  if (requested.preferences) {
    if (sourcePrefs) {
      const targetPrefsPath = path.join(targetProfilePath, "Preferences");
      const collisionOutcome = await ensureBackupForProfileFile(targetPrefsPath);
      if (collisionOutcome?.skipped) {
        report.items.preferences = {
          synced: false,
          skipped: true,
          reason: "exists",
          copiedKeys: [],
        };
      } else {
        const existingTargetPrefs = await readJsonSafe(targetPrefsPath);
        const { merged, copiedKeys } = mergeSafePreferences(
          sourcePrefs,
          existingTargetPrefs,
          profileName,
        );
        await writeFileAtomic(
          targetPrefsPath,
          `${JSON.stringify(merged, null, 2)}\n`,
        );
        wroteProfileData = true;
        wroteAnyFile = true;
        report.items.preferences = {
          synced: true,
          copiedKeys,
          ...(collisionOutcome?.backupPath
            ? { backupPath: collisionOutcome.backupPath }
            : {}),
          ...(collisionOutcome?.overwritten ? { overwritten: true } : {}),
        };
      }
    } else {
      report.items.preferences = {
        synced: false,
        skipped: true,
        reason: "missing",
        copiedKeys: [],
      };
    }
  }

  // 4. Chrome Web Store External Extensions manifests
  if (requested.extensions) {
    if (sourcePrefs) {
      const cwsExtensions = extractChromeWebStoreExtensions(sourcePrefs);
      const externalExtDir = path.join(
        targetUserDataDir,
        "External Extensions",
      );
      const written = [];
      const preserved = [];
      for (const ext of cwsExtensions) {
        const manifestPath = path.join(externalExtDir, `${ext.id}.json`);
        const nextPayload = `${JSON.stringify({ external_update_url: ext.updateUrl }, null, 2)}\n`;
        const existingExists = await fileExists(manifestPath);
        if (existingExists) {
          const existingContent = await fsp.readFile(manifestPath, "utf8").catch(() => null);
          if (existingContent === nextPayload) {
            preserved.push(ext.id);
            written.push({
              id: ext.id,
              name: ext.name,
              updateUrl: ext.updateUrl,
              manifestPath,
              unchanged: true,
            });
            continue;
          }
          if (conflict.effectiveStrategy === "skip") {
            preserved.push(ext.id);
            continue;
          }
          if (
            conflict.effectiveStrategy === "backup" ||
            conflict.effectiveStrategy === "new-profile" ||
            conflict.effectiveStrategy === "create"
          ) {
            if (!extBackupSessionDir) {
              extBackupSessionDir = createBackupSessionDir(targetUserDataDir);
            }
            const bak = await backupFileBeforeChange(
              targetUserDataDir,
              manifestPath,
              extBackupSessionDir,
            );
            backups.push(bak);
          }
        }
        await writeFileAtomic(manifestPath, nextPayload);
        wroteAnyFile = true;
        written.push({
          id: ext.id,
          name: ext.name,
          updateUrl: ext.updateUrl,
          manifestPath,
        });
      }
      report.items.extensions = {
        synced: written.length > 0 || cwsExtensions.length === 0,
        count: written.length,
        preservedCount: preserved.length,
        extensions: written,
      };
    } else {
      report.items.extensions = {
        synced: false,
        skipped: true,
        reason: "missing",
        count: 0,
        extensions: [],
      };
    }
  }

  // Only update Local State & import metadata if at least one file was written.
  if (!wroteAnyFile && !wroteProfileData) {
    report.wroteAnything = false;
    report.noOp = true;
    report.items.localState = {
      updated: false,
      skipped: true,
      reason: "no_changes_written",
      profileDir: targetProfileDir,
      name: profileName,
    };
    return report;
  }

  report.wroteAnything = true;

  if (!wroteProfileData) {
    // Only global External Extensions manifests were updated; do not create a
    // phantom empty profile directory or info_cache entry in Local State.
    report.items.localState = {
      updated: false,
      skipped: true,
      reason: "no_profile_files_written",
      profileDir: targetProfileDir,
      name: profileName,
    };
    return report;
  }

  await writeImportMeta(targetProfilePath, {
    browser: browser || null,
    sourceProfileDir,
    sourceFingerprint: conflict.sourceFingerprint,
    strategy: conflict.effectiveStrategy,
    importedAt: new Date().toISOString(),
  });

  // 5. Update target Local State `profile.info_cache`
  const targetLocalStatePath = path.join(targetUserDataDir, "Local State");
  const targetLocalState = targetLocalStateExisting
    ? { ...targetLocalStateExisting }
    : {};
  const targetProfileSection = isPlainObject(targetLocalState.profile)
    ? { ...targetLocalState.profile }
    : {};
  const targetInfoCache = isPlainObject(targetProfileSection.info_cache)
    ? { ...targetProfileSection.info_cache }
    : {};
  const existingEntry = isPlainObject(targetInfoCache[targetProfileDir])
    ? targetInfoCache[targetProfileDir]
    : {};

  targetInfoCache[targetProfileDir] = {
    ...existingEntry,
    name: profileName,
    user_name: profileEmail,
    is_ephemeral: false,
    is_omitted: false,
    is_using_default_name: false,
    is_using_default_avatar: true,
    avatar_icon:
      (sourceCacheEntry && typeof sourceCacheEntry.avatar_icon === "string"
        ? sourceCacheEntry.avatar_icon
        : null) ||
      existingEntry.avatar_icon ||
      DEFAULT_AVATAR_ICON,
    background_apps: false,
  };

  const existingOrder = Array.isArray(targetProfileSection.profiles_order)
    ? [...targetProfileSection.profiles_order]
    : [];
  if (!existingOrder.includes(targetProfileDir)) {
    existingOrder.push(targetProfileDir);
  }

  targetProfileSection.info_cache = targetInfoCache;
  targetProfileSection.profiles_order = existingOrder;
  if (options.setAsDefault === true || !targetProfileSection.last_used) {
    targetProfileSection.last_used = targetProfileDir;
  }
  targetLocalState.profile = targetProfileSection;

  await writeFileAtomic(
    targetLocalStatePath,
    `${JSON.stringify(targetLocalState, null, 2)}\n`,
  );
  report.items.localState = {
    updated: true,
    profileDir: targetProfileDir,
    name: profileName,
  };

  return report;
}

/**
 * Converts a `chrome.cookies.Cookie` object (from Chrome's extension API) into
 * parameters accepted by CDP `Network.setCookie`.
 *
 * @param {Record<string, unknown>} cookie
 * @returns {Record<string, unknown>}
 */
export function normalizeChromeCookieForCdp(cookie) {
  if (!isPlainObject(cookie)) {
    throw new TypeError("cookie entry must be a plain object");
  }
  if (typeof cookie.name !== "string" || cookie.name.length === 0) {
    throw new TypeError("cookie.name must be a non-empty string");
  }
  if (typeof cookie.value !== "string") {
    throw new TypeError("cookie.value must be a string");
  }

  const rawDomain =
    typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  const cleanHost = rawDomain.replace(/^\.+/, "");
  const cookiePath =
    typeof cookie.path === "string" && cookie.path.startsWith("/")
      ? cookie.path
      : "/";
  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");

  let sameSite;
  if (cookie.sameSite === "strict" || cookie.sameSite === "Strict") {
    sameSite = "Strict";
  } else if (cookie.sameSite === "lax" || cookie.sameSite === "Lax") {
    sameSite = "Lax";
  } else if (
    cookie.sameSite === "no_restriction" ||
    cookie.sameSite === "None"
  ) {
    sameSite = "None";
  }

  const secure = Boolean(
    cookie.secure || isHostPrefix || isSecurePrefix || sameSite === "None",
  );
  const httpOnly = Boolean(cookie.httpOnly);

  const url =
    typeof cookie.url === "string" && cookie.url.trim().length > 0
      ? cookie.url.trim()
      : cleanHost
        ? `${secure ? "https" : "http"}://${cleanHost}${cookiePath}`
        : undefined;

  if (!url && !rawDomain) {
    throw new TypeError("cookie requires either domain or url");
  }

  const cdpCookie = {
    name: cookie.name,
    value: cookie.value,
    path: isHostPrefix ? "/" : cookiePath,
    secure,
    httpOnly,
  };

  if (url) {
    cdpCookie.url = url;
  }

  // Host-only cookies and `__Host-` cookies must omit `domain` in CDP
  // `Network.setCookie` (relying on `url`), otherwise Chromium treats them as
  // domain cookies.
  if (rawDomain && !cookie.hostOnly && !isHostPrefix) {
    cdpCookie.domain = rawDomain;
  }

  if (sameSite) {
    cdpCookie.sameSite = sameSite;
  }

  if (
    !cookie.session &&
    typeof cookie.expirationDate === "number" &&
    Number.isFinite(cookie.expirationDate)
  ) {
    cdpCookie.expires = cookie.expirationDate;
  } else if (
    typeof cookie.expires === "number" &&
    Number.isFinite(cookie.expires)
  ) {
    cdpCookie.expires = cookie.expires;
  }

  return cdpCookie;
}

/**
 * Helper to push normalized cookies into `my-ego` via CDP `Network.setCookie`.
 *
 * @param {(method: string, params?: Record<string, unknown>) => Promise<unknown>} sendCdp
 * @param {Array<Record<string, unknown>>} cookies
 * @returns {Promise<{ total: number, succeeded: number, failed: number, errors: Array<{ name: string, error: string }> }>}
 */
export async function importCookiesViaCdp(sendCdp, cookies) {
  if (typeof sendCdp !== "function") {
    throw new TypeError("sendCdp must be a function");
  }
  if (!Array.isArray(cookies)) {
    throw new TypeError("cookies must be an array");
  }

  let succeeded = 0;
  const errors = [];

  for (const cookie of cookies) {
    const cdpParams = normalizeChromeCookieForCdp(cookie);
    try {
      const res = await sendCdp("Network.setCookie", cdpParams);
      if (isPlainObject(res) && res.success === false) {
        errors.push({
          name: cdpParams.name,
          error: "Network.setCookie returned success=false",
        });
      } else {
        succeeded += 1;
      }
    } catch (err) {
      errors.push({
        name: cdpParams.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    total: cookies.length,
    succeeded,
    failed: errors.length,
    errors,
  };
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function isOriginAllowed(origin, allowedOrigins) {
  if (origin === undefined) {
    // Non-browser local callers (e.g. Node CLI / curl) omit Origin.
    return true;
  }
  if (typeof origin !== "string" || origin.length === 0) {
    return false;
  }
  if (Array.isArray(allowedOrigins) && allowedOrigins.includes(origin)) {
    return true;
  }
  return VALID_EXTENSION_ORIGIN_RE.test(origin);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error("Payload exceeds limit");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Starts a one-time localhost HTTP cookie bridge server (`127.0.0.1`, ephemeral
 * port, single-use 256-bit Bearer token, strict Host/Origin/POST validation,
 * auto-closing after one valid transfer or timeout).
 *
 * @param {object} options
 * @param {(cookies: Array<Record<string, unknown>>, meta: { rawCookies: Array<Record<string, unknown>>, domains: string[], origin: string | null }) => Promise<unknown> | unknown} options.onImportCookies
 * @param {number} [options.timeoutMs=120000]
 * @param {number} [options.port=0]
 * @param {string[]} [options.allowedOrigins]
 * @param {number} [options.maxBodyBytes=2097152]
 */
export async function startCookieBridgeServer(options = {}) {
  if (!isPlainObject(options) || typeof options.onImportCookies !== "function") {
    throw new TypeError(
      "startCookieBridgeServer({ onImportCookies }) requires an onImportCookies callback",
    );
  }

  const onImportCookies = options.onImportCookies;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_COOKIE_BRIDGE_TIMEOUT_MS;
  const requestedPort =
    typeof options.port === "number" && options.port >= 0 ? options.port : 0;
  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : MAX_COOKIE_BRIDGE_BODY_BYTES;
  const allowedOrigins = Array.isArray(options.allowedOrigins)
    ? options.allowedOrigins
    : undefined;

  const token = crypto.randomBytes(32).toString("hex");
  let boundPort = 0;
  let consumed = false;
  let closed = false;
  let failedAuthCount = 0;
  let timeoutTimer = null;

  let resolveWait = null;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });

  function settleWait(outcome) {
    if (resolveWait) {
      const fn = resolveWait;
      resolveWait = null;
      fn(outcome);
    }
  }

  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    if (closed) {
      sendJson(res, 410, { ok: false, error: "Cookie bridge closed" });
      return;
    }

    const hostHeader = req.headers.host;
    const expectedHost = `127.0.0.1:${boundPort}`;
    if (hostHeader !== expectedHost && hostHeader !== "127.0.0.1") {
      sendJson(res, 403, { ok: false, error: "Forbidden Host header" });
      return;
    }

    if (req.method !== "POST") {
      sendJson(
        res,
        405,
        { ok: false, error: "Method Not Allowed; only POST is accepted" },
        { Allow: "POST" },
      );
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", `http://${expectedHost}`).pathname;
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }

    if (pathname !== "/import" && pathname !== "/cookies") {
      sendJson(res, 404, { ok: false, error: "Not Found" });
      return;
    }

    const originHeader = req.headers.origin;
    if (!isOriginAllowed(originHeader, allowedOrigins)) {
      sendJson(res, 403, { ok: false, error: "Forbidden Origin" });
      return;
    }

    const fetchSite = req.headers["sec-fetch-site"];
    if (typeof fetchSite === "string" && fetchSite.toLowerCase() === "cross-site") {
      sendJson(res, 403, { ok: false, error: "Forbidden cross-site request" });
      return;
    }

    if (consumed) {
      sendJson(res, 410, {
        ok: false,
        error: "Single-use token already consumed",
      });
      return;
    }

    const authHeader = req.headers.authorization;
    const providedToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : "";

    if (!providedToken || !timingSafeEqualStrings(providedToken, token)) {
      failedAuthCount += 1;
      sendJson(
        res,
        401,
        { ok: false, error: "Invalid or missing Bearer token" },
        { "WWW-Authenticate": "Bearer" },
      );
      if (failedAuthCount >= MAX_AUTH_FAILURES) {
        await close("auth_failures");
      }
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(req, maxBodyBytes);
    } catch (err) {
      const code = err && typeof err === "object" && err.statusCode === 413 ? 413 : 400;
      sendJson(res, code, {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to read body",
      });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed JSON body" });
      return;
    }

    if (!isPlainObject(parsed) || !Array.isArray(parsed.cookies)) {
      sendJson(res, 400, {
        ok: false,
        error: "Request body must be a JSON object with a cookies array",
      });
      return;
    }

    let normalizedCookies;
    try {
      normalizedCookies = parsed.cookies.map(normalizeChromeCookieForCdp);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid cookie entry",
      });
      return;
    }

    if (consumed) {
      sendJson(res, 410, {
        ok: false,
        error: "Single-use token already consumed",
      });
      return;
    }

    // Consume token synchronously before awaiting user callback so concurrent
    // requests cannot race past single-use enforcement.
    consumed = true;

    const domains = Array.from(
      new Set(
        parsed.cookies
          .map((c) => (typeof c.domain === "string" ? c.domain.replace(/^\.+/, "") : ""))
          .filter(Boolean),
      ),
    );

    try {
      const importResult = await onImportCookies(normalizedCookies, {
        rawCookies: parsed.cookies,
        domains,
        origin: typeof originHeader === "string" ? originHeader : null,
      });

      const receivedCount = normalizedCookies.length;
      const isObj = isPlainObject(importResult);
      const mode = isObj && typeof importResult.mode === "string" ? importResult.mode : null;
      const failedCount =
        isObj && typeof importResult.failed === "number"
          ? importResult.failed
          : isObj && typeof importResult.failedCount === "number"
            ? importResult.failedCount
            : 0;
      const succeededCount =
        isObj && typeof importResult.succeeded === "number"
          ? importResult.succeeded
          : isObj && typeof importResult.importedCount === "number"
            ? importResult.importedCount
            : isObj && typeof importResult.imported === "number"
              ? importResult.imported
              : Math.max(0, receivedCount - failedCount);

      const isExplicitOfflineOrFailure =
        (isObj && importResult.ok === false) ||
        mode === "failed_offline" ||
        mode === "offline" ||
        mode === "failed";
      const isPartial = !isExplicitOfflineOrFailure && failedCount > 0 && succeededCount > 0;
      const isTotalImportFailure =
        !isExplicitOfflineOrFailure && failedCount > 0 && succeededCount === 0;

      if (isExplicitOfflineOrFailure) {
        const statusCode =
          isObj && typeof importResult.statusCode === "number"
            ? importResult.statusCode
            : 503;
        const errMsg =
          (isObj && (importResult.error || importResult.note)) ||
          "Browser unavailable; cookies were NOT imported";
        sendJson(res, statusCode, {
          ok: false,
          partial: false,
          receivedCount,
          importedCount: succeededCount,
          failedCount: failedCount > 0 ? failedCount : Math.max(0, receivedCount - succeededCount),
          domains,
          error: errMsg,
          result: importResult,
        });
        settleWait({
          ok: false,
          reason: mode || "failed",
          count: succeededCount,
          receivedCount,
          failedCount: failedCount > 0 ? failedCount : Math.max(0, receivedCount - succeededCount),
          domains,
          error: errMsg,
          result: importResult,
        });
      } else if (isPartial || isTotalImportFailure) {
        const statusCode = isPartial ? 207 : 502;
        const errMsg = isPartial
          ? `Partial cookie import: ${succeededCount}/${receivedCount} written, ${failedCount} failed`
          : `Cookie import failed: 0/${receivedCount} written, ${failedCount} failed`;
        sendJson(res, statusCode, {
          ok: false,
          partial: isPartial,
          receivedCount,
          importedCount: succeededCount,
          failedCount,
          domains,
          error: errMsg,
          result: importResult,
        });
        settleWait({
          ok: false,
          reason: isPartial ? "partial" : "import_failed",
          count: succeededCount,
          receivedCount,
          failedCount,
          domains,
          error: errMsg,
          result: importResult,
        });
      } else {
        sendJson(res, 200, {
          ok: true,
          partial: false,
          receivedCount,
          importedCount: succeededCount,
          failedCount: 0,
          domains,
          result: importResult ?? null,
        });
        settleWait({
          ok: true,
          reason: "transferred",
          count: succeededCount,
          receivedCount,
          failedCount: 0,
          domains,
          result: importResult ?? null,
        });
      }

      res.once("finish", () => {
        void close(
          isExplicitOfflineOrFailure
            ? mode || "failed"
            : isPartial
              ? "partial"
              : isTotalImportFailure
                ? "import_failed"
                : "transferred",
        );
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: message });
      settleWait({
        ok: false,
        reason: "error",
        count: 0,
        domains,
        error: message,
      });
      res.once("finish", () => {
        void close("error");
      });
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  async function close(reason = "closed") {
    if (closed) return;
    closed = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    settleWait({
      ok: false,
      reason,
      count: 0,
      domains: [],
    });

    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    server.closeAllConnections?.();

    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, "127.0.0.1");
  });

  timeoutTimer = setTimeout(() => {
    void close("timeout");
  }, timeoutMs);
  timeoutTimer.unref?.();

  return {
    host: "127.0.0.1",
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/import`,
    token,
    close: () => close("closed"),
    waitForTransfer: () => waitPromise,
  };
}
