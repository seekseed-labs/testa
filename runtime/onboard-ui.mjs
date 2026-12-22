/**
 * Graphical Onboarding Web App (`runtime/onboard-ui.mjs`) for `my-ego`.
 *
 * Security invariants:
 * - Strictly binds to `127.0.0.1` (default port `0`, ephemeral).
 * - Protected by a per-run 256-bit random Bearer/handoff token verified with
 *   `crypto.timingSafeEqual`.
 * - Strict `Host`, `Origin`, and `Sec-Fetch-Site` validation to prevent DNS
 *   rebinding and cross-site CSRF.
 * - Strictly read-only access to real Chrome/Edge/Brave profiles and WidevineCdm;
 *   never attempts offline Windows App-Bound Encryption (`v20`) bypass.
 * - Never persists plaintext passwords on disk; automatically shreds and deletes
 *   any legacy `my-ego-passwords-import.json` file in `targetUserDataDir`.
 */

import { renderOnboardHtml } from "./setup-view.mjs";
import { redactSensitiveText, resolveBrowserEndpoint } from "./protocol.mjs";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { createEgoShim } from "./ego-shim.mjs";
import { installLauncherShortcuts, resolveDefaultBinDir } from "./onboard.mjs";
import {
  BACKUP_DIR_NAME,
  discoverBrowserProfiles,
  getDefaultBrowserRoots,
  importCookiesViaCdp,
  planProfileSync,
  resolveDefaultTargetUserDataDir,
  startCookieBridgeServer,
  syncBrowserProfile,
} from "./profile-sync.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXTENSION_DIR = path.resolve(REPO_ROOT, "extensions", "chrome-sync-bridge");
const RELEASE_DIR = path.resolve(REPO_ROOT, "dist", "release");
const TRAY_HOST_SCRIPT = path.resolve(import.meta.dirname, "tray-host.ps1");
const MAX_UI_JSON_BYTES = 1 * 1024 * 1024; // 1 MiB

export const APP_BOUND_ENCRYPTION_EXPLANATION =
  "On Windows, Chrome 127+ encrypts on-disk cookie databases with App-Bound Encryption (v20) tied to the original Chrome binary. my-ego never attempts offline v20 decryption or bypass; instead, you explicitly pick domains inside the unpacked chrome-sync-bridge MV3 extension and push them once over 127.0.0.1 with a single-use 256-bit Bearer token.";

export function timingSafeEqualStrings(a, b) {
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

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...extraHeaders,
  });
  res.end(body);
}

export function sendHtml(res, statusCode, html, extraHeaders = {}) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ...extraHeaders,
  });
  res.end(body);
}

export function readRequestBody(req, maxBytes = MAX_UI_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error(`Payload exceeds ${maxBytes} byte limit`);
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

export async function readJsonBody(req, maxBytes = MAX_UI_JSON_BYTES) {
  const raw = await readRequestBody(req, maxBytes);
  if (!raw.trim()) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error("Malformed JSON request body");
    err.statusCode = 400;
    throw err;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("Request body must be a JSON object");
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

/**
 * Validates `Host`, `Origin`, `Sec-Fetch-Site`, and 256-bit Bearer / handoff token
 * for localhost UI HTTP servers.
 */
export function validateLocalhostRequest(
  req,
  res,
  { token, boundPort, allowQueryToken = false },
) {
  const expectedHost = `127.0.0.1:${boundPort}`;
  const hostHeader = req.headers.host;
  if (hostHeader !== expectedHost) {
    sendJson(res, 403, { ok: false, error: "Forbidden Host header" });
    return null;
  }

  const fetchSite = req.headers["sec-fetch-site"];
  if (
    typeof fetchSite === "string" &&
    fetchSite.toLowerCase() === "cross-site"
  ) {
    sendJson(res, 403, { ok: false, error: "Forbidden cross-site request" });
    return null;
  }

  const expectedOrigin = `http://${expectedHost}`;
  const originHeader = req.headers.origin;
  if (originHeader !== undefined && originHeader !== expectedOrigin) {
    sendJson(res, 403, { ok: false, error: "Forbidden Origin header" });
    return null;
  }

  let urlObj;
  try {
    urlObj = new URL(req.url || "/", expectedOrigin);
  } catch {
    sendJson(res, 400, { ok: false, error: "Invalid request URL" });
    return null;
  }

  const authHeader = req.headers.authorization;
  const bearerToken =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";
  const headerToken =
    typeof req.headers["x-my-ego-token"] === "string"
      ? req.headers["x-my-ego-token"].trim()
      : "";
  const queryToken = allowQueryToken
    ? (urlObj.searchParams.get("token") || "").trim()
    : "";

  const candidate = bearerToken || headerToken || queryToken;
  if (!candidate || !timingSafeEqualStrings(candidate, token)) {
    sendJson(
      res,
      401,
      { ok: false, error: "Invalid or missing Bearer token" },
      { "WWW-Authenticate": "Bearer" },
    );
    return null;
  }

  return urlObj;
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(candidatePath, protectedRoot) {
  const candidate = normalizePathForCompare(candidatePath);
  const root = normalizePathForCompare(protectedRoot);
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assertSafeTargetUserDataDir(targetUserDataDir, localAppData) {
  const resolved = path.resolve(targetUserDataDir);
  const roots = getDefaultBrowserRoots(localAppData);
  for (const [browser, root] of Object.entries(roots)) {
    if (isSameOrInsideDir(resolved, root)) {
      throw new Error(
        `Refusing to write inside real ${browser} User Data directory: ${resolved}`,
      );
    }
  }
  return resolved;
}

/**
 * Securely overwrites a staging/temporary or legacy sensitive file with random
 * bytes and zeros before unlinking it from disk.
 *
 * @param {string} filePath
 */
export async function shredAndDeleteFile(filePath) {
  const resolved = path.resolve(filePath);
  let st;
  try {
    st = await fsp.stat(resolved);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { shredded: false, reason: "missing", path: resolved };
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new Error(`Refusing to shred non-file path: ${resolved}`);
  }

  const overwriteLen = Math.max(st.size, 64);
  const fh = await fsp.open(resolved, "r+");
  try {
    const randomBuf = crypto.randomBytes(overwriteLen);
    await fh.write(randomBuf, 0, randomBuf.length, 0);
    await fh.sync().catch(() => {});

    const zeroBuf = Buffer.alloc(overwriteLen, 0);
    await fh.write(zeroBuf, 0, zeroBuf.length, 0);
    await fh.truncate(0);
    await fh.sync().catch(() => {});
  } finally {
    await fh.close().catch(() => {});
  }

  await fsp.unlink(resolved);
  return { shredded: true, bytesOverwritten: st.size, path: resolved };
}

/**
 * Automatically shreds and deletes any legacy `my-ego-passwords-import.json`
 * (and any leftover `.staging` CSV files) under `targetUserDataDir`.
 */
export async function shredLegacyPasswordsImportFile(
  targetUserDataDir = resolveDefaultTargetUserDataDir(),
  localAppData = undefined,
) {
  const safeTargetDir = assertSafeTargetUserDataDir(
    targetUserDataDir,
    localAppData,
  );
  const legacyPath = path.join(safeTargetDir, "my-ego-passwords-import.json");
  const result = await shredAndDeleteFile(legacyPath);

  const stagingDir = path.join(safeTargetDir, ".staging");
  try {
    const entries = await fsp.readdir(stagingDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith("passwords-import-")) {
        await shredAndDeleteFile(path.join(stagingDir, entry.name)).catch(
          () => {},
        );
      }
    }
    await fsp.rmdir(stagingDir).catch(() => {});
  } catch {
    // No legacy .staging directory present.
  }

  return result;
}

async function findWidevineFilesUnder(dirPath) {
  try {
    const st = await fsp.stat(dirPath);
    if (!st.isDirectory()) return null;
  } catch {
    return null;
  }

  const directDll = path.join(
    dirPath,
    "_platform_specific",
    "win_x64",
    "widevinecdm.dll",
  );
  const directManifest = path.join(dirPath, "manifest.json");
  if (fs.existsSync(directDll) && fs.existsSync(directManifest)) {
    let version = path.basename(dirPath);
    try {
      const parsed = JSON.parse(await fsp.readFile(directManifest, "utf8"));
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        version = parsed.version.trim();
      }
    } catch {
      // Keep directory name fallback.
    }
    return { path: dirPath, dllPath: directDll, version };
  }

  // Also check `<dirPath>/<version>/_platform_specific/win_x64/widevinecdm.dll`
  let entries = [];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const sub of subdirs) {
    const nested = await findWidevineFilesUnder(path.join(dirPath, sub));
    if (nested) return nested;
  }
  return null;
}

/**
 * Checks Widevine CDM readiness in `my-ego` (`dist/release/WidevineCdm` and
 * `<userDataDir>/WidevineCdm`) and scans installed Chrome/Edge directories
 * strictly read-only.
 */
export async function checkWidevineStatus({
  releaseDir = RELEASE_DIR,
  userDataDir = resolveDefaultTargetUserDataDir(),
  localAppData = process.env.LOCALAPPDATA ||
    path.join(os.homedir(), "AppData", "Local"),
  searchRoots = undefined,
} = {}) {
  const releaseWidevineDir = path.join(path.resolve(releaseDir), "WidevineCdm");
  const userDataWidevineDir = path.join(
    path.resolve(userDataDir),
    "WidevineCdm",
  );

  const [inRelease, inUserData] = await Promise.all([
    findWidevineFilesUnder(releaseWidevineDir),
    findWidevineFilesUnder(userDataWidevineDir),
  ]);

  const candidates = Array.isArray(searchRoots)
    ? searchRoots
    : [
        {
          browser: "chrome",
          baseDir: path.join(
            process.env.ProgramFiles || "C:\\Program Files",
            "Google",
            "Chrome",
            "Application",
          ),
          kind: "app-versioned",
        },
        {
          browser: "chrome",
          baseDir: path.join(
            process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
            "Google",
            "Chrome",
            "Application",
          ),
          kind: "app-versioned",
        },
        {
          browser: "chrome",
          baseDir: path.join(localAppData, "Google", "Chrome", "User Data", "WidevineCdm"),
          kind: "direct",
        },
        {
          browser: "edge",
          baseDir: path.join(
            process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
            "Microsoft",
            "Edge",
            "Application",
          ),
          kind: "app-versioned",
        },
        {
          browser: "edge",
          baseDir: path.join(
            process.env.ProgramFiles || "C:\\Program Files",
            "Microsoft",
            "Edge",
            "Application",
          ),
          kind: "app-versioned",
        },
        {
          browser: "edge",
          baseDir: path.join(localAppData, "Microsoft", "Edge", "User Data", "WidevineCdm"),
          kind: "direct",
        },
      ];

  const sources = [];
  const seenPaths = new Set();

  for (const cand of candidates) {
    if (!cand || !cand.baseDir) continue;
    if (cand.kind === "direct") {
      const found = await findWidevineFilesUnder(cand.baseDir);
      if (found && !seenPaths.has(normalizePathForCompare(found.path))) {
        seenPaths.add(normalizePathForCompare(found.path));
        sources.push({
          browser: cand.browser,
          path: found.path,
          version: found.version,
        });
      }
      continue;
    }

    let subdirs = [];
    try {
      subdirs = (await fsp.readdir(cand.baseDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && /^\d+\./.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch {
      subdirs = [];
    }
    for (const ver of subdirs) {
      const wvDir = path.join(cand.baseDir, ver, "WidevineCdm");
      const found = await findWidevineFilesUnder(wvDir);
      if (found && !seenPaths.has(normalizePathForCompare(found.path))) {
        seenPaths.add(normalizePathForCompare(found.path));
        sources.push({
          browser: cand.browser,
          path: found.path,
          version: found.version,
        });
      }
    }
  }

  const installedInMyEgo = Boolean(inRelease || inUserData);
  const myEgoWidevinePath = inUserData?.path || inRelease?.path || null;
  const myEgoVersion = inUserData?.version || inRelease?.version || null;

  let hint;
  if (installedInMyEgo) {
    hint = `Widevine CDM (${myEgoVersion}) is present at ${myEgoWidevinePath}. Note: Widevine CDM is proprietary licensed software; DRM playback requires official Widevine registration/licensing.`;
  } else if (sources.length > 0) {
    hint =
      "Widevine CDM is not installed in my-ego. Copying proprietary WidevineCdm from another browser is disabled by default due to licensing requirements. Use chrome://components or an officially licensed distribution.";
  } else {
    hint =
      "Widevine CDM is not installed in my-ego. Copying proprietary WidevineCdm from another browser is not promoted; use chrome://components or an officially licensed build for DRM playback.";
  }

  return {
    installedInMyEgo,
    version: myEgoVersion,
    myEgoWidevinePath,
    releaseWidevinePath: inRelease?.path || null,
    userDataWidevinePath: inUserData?.path || null,
    sources,
    copyAllowedByDefault: false,
    licenseNote:
      "Widevine CDM is proprietary Google software covered by separate licensing agreements. my-ego does not bundle or promote copying WidevineCdm from other installed browsers.",
    hint,
  };
}

async function copyDirReadOnly(srcDir, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  let filesCopied = 0;
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      filesCopied += await copyDirReadOnly(srcPath, destPath);
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, destPath);
      filesCopied += 1;
    }
  }
  return filesCopied;
}

/**
 * Copies an installed Chrome/Edge `WidevineCdm` directory strictly read-only
 * into `<targetUserDataDir>/WidevineCdm/<version>`.
 */
export async function copyWidevineCdmReadOnly({
  sourcePath,
  targetUserDataDir = resolveDefaultTargetUserDataDir(),
  localAppData,
} = {}) {
  if (typeof sourcePath !== "string" || !sourcePath.trim()) {
    throw new TypeError("sourcePath is required");
  }
  const safeTargetDir = assertSafeTargetUserDataDir(
    targetUserDataDir,
    localAppData,
  );
  const found = await findWidevineFilesUnder(path.resolve(sourcePath));
  if (!found) {
    throw new Error(
      `No valid WidevineCdm (manifest.json + win_x64/widevinecdm.dll) found at ${sourcePath}`,
    );
  }
  const versionDir = path.join(safeTargetDir, "WidevineCdm", found.version);
  const filesCopied = await copyDirReadOnly(found.path, versionDir);
  return {
    ok: true,
    version: found.version,
    sourcePath: found.path,
    targetPath: versionDir,
    filesCopied,
    licenseWarning:
      "Widevine CDM is proprietary licensed software; ensure you have appropriate licensing before redistributing or deploying copied CDM binaries.",
  };
}

async function copyFileReadOnlyBytes(srcPath) {
  try {
    return await fsp.readFile(srcPath);
  } catch (err) {
    if (
      err &&
      (err.code === "EBUSY" || err.code === "EACCES" || err.code === "EPERM")
    ) {
      const fh = await fsp.open(srcPath, fs.constants.O_RDONLY);
      try {
        const chunks = [];
        const buf = Buffer.allocUnsafe(64 * 1024);
        let offset = 0;
        while (true) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
          if (bytesRead === 0) break;
          chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
          offset += bytesRead;
        }
        return Buffer.concat(chunks);
      } finally {
        await fh.close().catch(() => {});
      }
    }
    throw err;
  }
}

async function writeTargetFileAtomic(targetPath, data) {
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

async function removeTargetFileIfExists(
  filePath,
  warnings,
  label,
  backupRootDir = null,
  backups = null,
) {
  try {
    await fsp.access(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return;
    }
    warnings.push(
      `Failed to inspect stale ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  if (backupRootDir) {
    try {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const rand = crypto.randomBytes(4).toString("hex");
      const bakPath = path.join(
        backupRootDir,
        BACKUP_DIR_NAME,
        `${ts}-${rand}`,
        path.basename(filePath),
      );
      await fsp.mkdir(path.dirname(bakPath), { recursive: true });
      await fsp.copyFile(filePath, bakPath);
      if (Array.isArray(backups)) {
        backups.push(bakPath);
      }
      warnings.push(`Backed up stale ${label} to ${bakPath} before cleanup.`);
    } catch (err) {
      warnings.push(
        `Skipped removing stale ${label} because backup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  try {
    await fsp.unlink(filePath);
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      warnings.push(
        `Failed to remove stale ${label}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Wraps profile sync to ensure SQLite History companion WAL/journal files are
 * handled cleanly on the actual resolved target profile directory (never an
 * existing collided profile), backups are preserved before stale cleanup, and
 * zero writes occur when nothing was selected.
 */
export async function syncProfileWithCompanionHistory({
  syncFn = syncBrowserProfile,
  browser,
  sourceUserDataDir,
  sourceProfileDir = "Default",
  targetUserDataDir,
  targetProfileDir,
  items,
  conflictStrategy,
  onConflict,
  setAsDefault = false,
  localAppData,
} = {}) {
  const resolvedTargetDir = assertSafeTargetUserDataDir(
    targetUserDataDir || resolveDefaultTargetUserDataDir(),
    localAppData,
  );
  const requestedTargetProfileDir = targetProfileDir || sourceProfileDir;
  const report = await syncFn({
    browser,
    sourceUserDataDir,
    sourceProfileDir,
    targetUserDataDir: resolvedTargetDir,
    targetProfileDir: requestedTargetProfileDir,
    items,
    conflictStrategy: conflictStrategy ?? onConflict,
    setAsDefault,
    localAppData,
  });

  if (!report || typeof report !== "object" || report.noOp === true) {
    return report;
  }
  if (!Array.isArray(report.warnings)) {
    report.warnings = [];
  }
  if (!Array.isArray(report.backups)) {
    report.backups = [];
  }

  const historyItem = report.items?.history;
  if (!historyItem || !historyItem.synced) {
    return report;
  }

  const roots = getDefaultBrowserRoots(localAppData);
  const resolvedSourceRoot =
    sourceUserDataDir || (browser ? roots[String(browser).toLowerCase()] : null);
  if (!resolvedSourceRoot) {
    return report;
  }

  // Always target the collision-resolved profile directory returned by syncFn!
  const actualTargetProfileDir = report.targetProfileDir || requestedTargetProfileDir;
  const srcProfilePath = path.join(path.resolve(resolvedSourceRoot), sourceProfileDir);
  const tgtProfilePath = path.join(resolvedTargetDir, actualTargetProfileDir);
  const companionErrors = [];

  // Refuse to copy companion WAL/journal files together (unsafe mixed SQLite state).
  let srcHasWal = false;
  let srcHasJournal = false;
  try {
    const st = await fsp.stat(path.join(srcProfilePath, "History-wal"));
    srcHasWal = st.isFile() && st.size > 0;
  } catch {
    srcHasWal = false;
  }
  try {
    const st = await fsp.stat(path.join(srcProfilePath, "History-journal"));
    srcHasJournal = st.isFile() && st.size > 0;
  } catch {
    srcHasJournal = false;
  }

  if (srcHasWal && srcHasJournal) {
    const msg =
      "Skipped History companion copy: both non-empty History-wal and History-journal exist (unsafe mixed SQLite state).";
    report.warnings.push(msg);
    historyItem.companionWarning = msg;
    historyItem.walCopied = false;
    historyItem.journalCopied = false;
    await removeTargetFileIfExists(
      path.join(tgtProfilePath, "History-shm"),
      report.warnings,
      "History-shm",
    );
    return report;
  }

  for (const suffix of ["History-wal", "History-journal"]) {
    const srcComp = path.join(srcProfilePath, suffix);
    const tgtComp = path.join(tgtProfilePath, suffix);
    let srcStat = null;
    try {
      srcStat = await fsp.stat(srcComp);
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        const msg = `${suffix} stat failed: ${err.message}`;
        report.warnings.push(msg);
        companionErrors.push(msg);
      }
    }

    if (srcStat && srcStat.isFile() && srcStat.size > 0) {
      const alreadySyncedWal = suffix === "History-wal" && historyItem.walCopied === true;
      if (!alreadySyncedWal) {
        try {
          const buf = await copyFileReadOnlyBytes(srcComp);
          await writeTargetFileAtomic(tgtComp, buf);
          if (suffix === "History-wal") historyItem.walCopied = true;
          if (suffix === "History-journal") historyItem.journalCopied = true;
        } catch (err) {
          const msg = `${suffix} companion copy failed: ${err instanceof Error ? err.message : String(err)}`;
          report.warnings.push(msg);
          companionErrors.push(msg);
          if (suffix === "History-wal") historyItem.walCopied = false;
          if (suffix === "History-journal") historyItem.journalCopied = false;
        }
      }
    } else {
      await removeTargetFileIfExists(
        tgtComp,
        report.warnings,
        suffix,
        tgtProfilePath,
        report.backups,
      );
      if (suffix === "History-journal" && historyItem.journalCopied === undefined) {
        historyItem.journalCopied = false;
      }
    }
  }

  await removeTargetFileIfExists(
    path.join(tgtProfilePath, "History-shm"),
    report.warnings,
    "History-shm",
  );

  if (companionErrors.length > 0) {
    historyItem.companionWarning = companionErrors.join("; ");
  }

  return report;
}

export async function tryImportCookiesIntoRunningBrowser(
  browserPipe,
  cookies,
  options = {},
) {
  const shim = options.createShimFn
    ? await options.createShimFn()
    : await createEgoShim(browserPipe);
  let spaceId = null;
  let createdTemp = false;

  try {
    let humanToken = options.humanToken || process.env.MY_EGO_HUMAN_TOKEN || null;
    if (!humanToken && !options.createShimFn) {
      try {
        const dash = await import("./dashboard-ui.mjs");
        humanToken = await dash.resolveHumanToken({
          browserPipe,
          targetUserDataDir: options.targetUserDataDir,
        });
      } catch {
        humanToken = null;
      }
    }

    if (typeof shim.ego.hello === "function" && humanToken) {
      const helloRes = await shim.ego.hello({
        role: "human",
        agentLabel: "my-ego-cookie-bridge",
        humanToken,
      });
      if (
        helloRes &&
        typeof helloRes.error === "string" &&
        !/unknown method/i.test(helloRes.error)
      ) {
        throw new Error(`Cookie Bridge auth failed: ${helloRes.error}`);
      }
    }

    const listRes = await shim.ego.listTaskSpaces();
    const existingBridgeSpace = Array.isArray(listRes?.taskSpaces)
      ? listRes.taskSpaces.find(
          (s) => s && s.ownership === "agent" && s.name === "cookie-bridge",
        )
      : null;
    spaceId = existingBridgeSpace?.id ?? null;

    if (!spaceId) {
      let created = await shim.ego.createTaskSpace("cookie-bridge");
      if (created?.error_code === "EGO_TASK_SPACE_NAME_IN_USE") {
        created = await shim.ego.createTaskSpace(`cookie-bridge-${Date.now()}`);
      }
      if (created?.error) {
        throw new Error(`${created.error} (${created.error_code})`);
      }
      spaceId = created.id;
      createdTemp = true;
    }

    shim.ego.useTaskSpace(spaceId);
    if (humanToken && typeof shim.ego.setSpacePolicy === "function") {
      const polRes = await shim.ego.setSpacePolicy({
        taskSpaceId: spaceId,
        policyMode: "full",
      });
      if (
        polRes &&
        typeof polRes.error === "string" &&
        !/unknown method/i.test(polRes.error)
      ) {
        // Ignore if host didn't require elevation; Network.setCookie will verify.
      }
    }

    const tabsRes = await shim.ego.listTabs();
    const tab = Array.isArray(tabsRes?.tabs) ? tabsRes.tabs[0] : null;
    if (!tab?.targetId) {
      throw new Error("No target tab available for Network.setCookie");
    }

    let nextCdpId = 1;
    const pendingCdp = new Map();
    shim.ego.onCDPMessage = (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg && Object.prototype.hasOwnProperty.call(msg, "id")) {
          const entry = pendingCdp.get(msg.id);
          if (entry) {
            pendingCdp.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP error"));
            } else {
              entry.resolve(msg.result || {});
            }
          }
        }
      } catch {
        // Ignore malformed CDP payloads.
      }
    };

    const sendCdp = (method, params = {}, sessionId = undefined) =>
      new Promise((resolve, reject) => {
        const id = nextCdpId++;
        const timer = setTimeout(() => {
          pendingCdp.delete(id);
          reject(new Error(`CDP ${method} timed out`));
        }, 5000);
        pendingCdp.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        const payload = sessionId
          ? { id, sessionId, method, params }
          : { id, method, params };
        shim.ego.sendCDPMessage(JSON.stringify(payload));
      });

    const attached = await sendCdp("Target.attachToTarget", {
      targetId: tab.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;
    await sendCdp("Network.enable", {}, sessionId);
    const report = await importCookiesViaCdp(
      (method, params) => sendCdp(method, params, sessionId),
      cookies,
    );
    return { mode: "cdp", taskSpaceId: spaceId, createdTemp, ...report };
  } finally {
    if (createdTemp && spaceId) {
      try {
        shim.ego.useTaskSpace(spaceId);
        await shim.ego.closeTaskSpace();
      } catch {
        // Best-effort cleanup of temporary cookie-bridge space.
      }
    }
    await shim.close().catch(() => {});
  }
}

async function runAutostartTray(action, { dryRun = false } = {}) {
  if (process.platform !== "win32") {
    return {
      ok: false,
      supported: false,
      reason: "Windows Startup folder registration is only supported on win32",
    };
  }
  const flag =
    action === "uninstall" ? "--uninstall-autostart" : "--install-autostart";
  const psArgs = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    TRAY_HOST_SCRIPT,
    flag,
    "-Json",
  ];
  if (dryRun) {
    psArgs.push("-DryRun");
  }
  const { stdout } = await execFileAsync("powershell", psArgs, {
    timeout: 10000,
    windowsHide: true,
  });
  return JSON.parse(stdout.trim());
}

// Browser location, SDK, endpoint and profile are local configuration. The
// page can ask for one human window, never supply a URL, path or command.
async function openSetupWindow(options, browserPipe, targetUserDataDir, getControlUrl) {
  const { openNewUserWindow } = await import("./dashboard-ui.mjs");
  const runnerPipe = options.runnerPipe || process.env.MY_EGO_RUNNER_PIPE;
  const stateDir = options.stateDir || process.env.MY_EGO_STATE_DIR;
  let alreadyRunning = true;
  let humanToken = options.humanToken;
  if (!humanToken && !options.createShimFn) {
    const { ensureDaemonRunning } = await import("./my-ego-cli.mjs");
    const { readDaemonState } = await import("./launch-my-ego.mjs");
    const launched = await ensureDaemonRunning({
      browserPipe, runnerPipe, stateDir, userDataDir: targetUserDataDir,
      browserExe: options.browserExe, sdkPath: options.sdkPath,
      extraBrowserArgs: ["--no-startup-window"],
    });
    alreadyRunning = launched.alreadyRunning;
    // The pipe can accept connections just before the state file is published.
    let state = launched.state;
    for (let n = 0; !state?.humanToken && n < 20; n++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = await readDaemonState(runnerPipe, stateDir);
    }
    if (!state?.humanToken || !state.userDataDir ||
        normalizePathForCompare(state.userDataDir) !== normalizePathForCompare(targetUserDataDir) ||
        state.browserPipe !== browserPipe) {
      throw Object.assign(new Error("The running browser does not match this setup profile. Check my-ego status."), { statusCode: 409 });
    }
    humanToken = state.humanToken;
  }
  await openNewUserWindow({
    createShimFn: options.createShimFn || (() => createEgoShim(browserPipe)),
    humanToken, browserPipe, runnerPipe, stateDir, targetUserDataDir,
    ...(getControlUrl ? { url: await getControlUrl() } : {}),
  });
  return { ok: true, opened: true, alreadyRunning };
}

/**
 * Starts the localhost graphical onboarding server bound strictly to `127.0.0.1`.
 */
export async function startOnboardUiServer(options = {}) {
  const requestedPort =
    typeof options.port === "number" && options.port >= 0 ? options.port : 0;
  const targetUserDataDir = assertSafeTargetUserDataDir(
    options.targetUserDataDir || resolveDefaultTargetUserDataDir(),
    options.localAppData,
  );
  let legacyPasswordsShredded = { shredded: false, reason: "dry-run" };
  if (!options.dryRun) {
    legacyPasswordsShredded = await shredLegacyPasswordsImportFile(
      targetUserDataDir,
      options.localAppData,
    );
  }
  const browserPipe = options.browserPipe || resolveBrowserEndpoint();
  const releaseDir = options.releaseDir || RELEASE_DIR;
  const token = crypto.randomBytes(32).toString("hex");

  let boundPort = 0;
  let closed = false;
  let openingWindow = false;
  // The setup client must never receive or supply a dashboard credential.
  // Only start the separate, authenticated loopback server on a human request.
  let controlServer = null;
  async function getControlUrl() {
    if (closed) throw Object.assign(new Error("Server closed"), { statusCode: 410 });
    controlServer ??= import("./dashboard-ui.mjs")
      .then(({ startDashboardUiServer }) => startDashboardUiServer({
        targetUserDataDir, localAppData: options.localAppData, browserPipe,
        runnerPipe: options.runnerPipe || process.env.MY_EGO_RUNNER_PIPE,
        stateDir: options.stateDir || process.env.MY_EGO_STATE_DIR,
        createShimFn: options.createShimFn, humanToken: options.humanToken,
      })).catch((err) => {
        controlServer = null;
        throw err;
      });
    const ui = await controlServer;
    if (closed) throw Object.assign(new Error("Server closed"), { statusCode: 410 });
    return ui.url;
  }
  let activeBridge = null;

  const bridgeState = {
    active: false,
    url: null,
    port: null,
    token: null,
    extensionDir: EXTENSION_DIR,
    receivedCookiesCount: 0,
    transferredCookiesCount: 0,
    failedCookiesCount: 0,
    syncedDomains: [],
    syncedSitesCount: 0,
    lastMode: null,
    lastError: null,
  };

  const discoverFn = options.discoverProfilesFn || discoverBrowserProfiles;
  const syncFn = options.syncProfileFn || syncBrowserProfile;
  const installShortcutsFn =
    options.installShortcutsFn || installLauncherShortcuts;
  const autostartFn = options.autostartFn || runAutostartTray;

  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    if (closed) {
      sendJson(res, 410, { ok: false, error: "Server closed" });
      return;
    }

    const reqPath = (req.url || "/").split("?")[0];
    const isRootHtml =
      req.method === "GET" && (reqPath === "/" || reqPath === "/index.html");

    const urlObj = validateLocalhostRequest(req, res, {
      token,
      boundPort,
      allowQueryToken: isRootHtml,
    });
    if (!urlObj) return;

    try {
      if (isRootHtml) {
        sendHtml(
          res,
          200,
          renderOnboardHtml({
            token,
            extensionDir: EXTENSION_DIR,
            appBoundNote: APP_BOUND_ENCRYPTION_EXPLANATION,
            targetUserDataDir,
          }),
        );
        return;
      }

      const wantsControl = urlObj.pathname === "/api/open-control";
      if (req.method === "POST" && (urlObj.pathname === "/api/start" || wantsControl)) {
        const body = await readJsonBody(req);
        if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length) {
          sendJson(res, 400, { ok: false, error: "This action takes no parameters" });
          return;
        }
        if (openingWindow || options.dryRun) {
          sendJson(res, 409, { ok: false, error: options.dryRun ? "Dry run" : "Window is already opening" });
          return;
        }
        openingWindow = true;
        try {
          const result = await openSetupWindow(
            options, browserPipe, targetUserDataDir, wantsControl ? getControlUrl : null,
          );
          sendJson(res, 200, result);
        } finally {
          openingWindow = false;
        }
        return;
      }
      if (req.method === "GET" && urlObj.pathname === "/api/profiles") {
        const profiles = await discoverFn(options.discoverOptions || {});
        sendJson(res, 200, {
          ok: true,
          profiles,
          targetUserDataDir,
          extensionDir: EXTENSION_DIR,
          appBoundEncryptionNote: APP_BOUND_ENCRYPTION_EXPLANATION,
        });
        return;
      }

      if (
        req.method === "POST" &&
        urlObj.pathname === "/api/sync-profile/preview"
      ) {
        const body = await readJsonBody(req);
        const targetDir = body.targetUserDataDir
          ? assertSafeTargetUserDataDir(
              body.targetUserDataDir,
              options.localAppData,
            )
          : targetUserDataDir;
        const plan = await planProfileSync({
          browser: body.browser,
          sourceUserDataDir: body.userDataDir || body.sourceUserDataDir,
          sourceProfileDir: body.profileDir || body.sourceProfileDir || "Default",
          targetUserDataDir: targetDir,
          targetProfileDir: body.targetProfileDir || body.profileDir || "Default",
          items: body.items,
          conflictStrategy: body.conflictStrategy ?? body.onConflict,
          localAppData: options.localAppData,
        });
        sendJson(res, 200, { ok: true, plan });
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/sync-profile") {
        const body = await readJsonBody(req);
        if (body.consent !== true) {
          sendJson(res, 400, {
            ok: false,
            error:
              "Explicit consent required: set consent=true after reviewing selected items and target profile.",
          });
          return;
        }
        const targetDir = body.targetUserDataDir
          ? assertSafeTargetUserDataDir(
              body.targetUserDataDir,
              options.localAppData,
            )
          : targetUserDataDir;
        const report = await syncProfileWithCompanionHistory({
          syncFn,
          browser: body.browser,
          sourceUserDataDir: body.userDataDir || body.sourceUserDataDir,
          sourceProfileDir: body.profileDir || body.sourceProfileDir || "Default",
          targetUserDataDir: targetDir,
          targetProfileDir: body.targetProfileDir || body.profileDir || "Default",
          items: body.items,
          conflictStrategy: body.conflictStrategy ?? body.onConflict,
          setAsDefault: Boolean(body.setAsDefault),
          localAppData: options.localAppData,
        });
        sendJson(res, 200, { ok: true, report });
        return;
      }

      if (
        req.method === "POST" &&
        urlObj.pathname === "/api/open-extension-folder"
      ) {
        if (process.platform === "win32" && !options.dryRun) {
          await execFileAsync("explorer.exe", [EXTENSION_DIR], {
            timeout: 5000,
            windowsHide: false,
          }).catch(() => {});
        }
        sendJson(res, 200, { ok: true, extensionDir: EXTENSION_DIR });
        return;
      }

      if (
        req.method === "POST" &&
        urlObj.pathname === "/api/cookie-bridge/start"
      ) {
        if (activeBridge) {
          await activeBridge.close().catch(() => {});
          activeBridge = null;
        }
        const bridge = await startCookieBridgeServer({
          timeoutMs: options.cookieBridgeTimeoutMs || 120_000,
          async onImportCookies(cookies, meta) {
            let importOutcome;
            try {
              importOutcome = await tryImportCookiesIntoRunningBrowser(
                browserPipe,
                cookies,
                {
                  createShimFn: options.createShimFn,
                  humanToken: options.humanToken,
                  targetUserDataDir,
                },
              );
            } catch (err) {
              importOutcome = {
                ok: false,
                mode: "failed_offline",
                statusCode: 503,
                succeeded: 0,
                failed: cookies.length,
                error:
                  err instanceof Error
                    ? err.message
                    : "Browser pipe offline; cookies were NOT imported",
              };
            }
            const succeededCount =
              importOutcome && typeof importOutcome.succeeded === "number"
                ? importOutcome.succeeded
                : 0;
            const failedCount =
              importOutcome && typeof importOutcome.failed === "number"
                ? importOutcome.failed
                : Math.max(0, cookies.length - succeededCount);

            bridgeState.receivedCookiesCount += cookies.length;
            bridgeState.transferredCookiesCount += succeededCount;
            bridgeState.failedCookiesCount += failedCount;
            if (
              importOutcome?.ok !== false &&
              importOutcome?.mode !== "failed_offline" &&
              failedCount === 0 &&
              succeededCount > 0
            ) {
              const mergedDomains = Array.from(
                new Set([...bridgeState.syncedDomains, ...(meta?.domains || [])]),
              );
              bridgeState.syncedDomains = mergedDomains;
              bridgeState.syncedSitesCount = mergedDomains.length;
              bridgeState.lastError = null;
            } else {
              bridgeState.lastError =
                importOutcome?.error ||
                importOutcome?.note ||
                `Cookies not fully imported (${succeededCount}/${cookies.length} written, ${failedCount} failed)`;
            }
            bridgeState.lastMode = importOutcome.mode;
            bridgeState.active = false;
            bridgeState.token = null;
            return importOutcome;
          },
        });
        activeBridge = bridge;
        bridgeState.active = true;
        bridgeState.url = bridge.url;
        bridgeState.port = bridge.port;
        bridgeState.token = bridge.token;
        bridgeState.lastError = null;
        bridge.waitForTransfer().then((outcome) => {
          if (activeBridge === bridge) {
            bridgeState.active = false;
            bridgeState.token = null;
            if (!outcome?.ok && outcome?.reason && outcome.reason !== "closed") {
              bridgeState.lastError = outcome.error || outcome.reason;
            }
          }
        });
        sendJson(res, 200, {
          ok: true,
          url: bridge.url,
          port: bridge.port,
          token: bridge.token,
          extensionDir: EXTENSION_DIR,
          appBoundEncryptionNote: APP_BOUND_ENCRYPTION_EXPLANATION,
        });
        return;
      }

      if (
        req.method === "GET" &&
        urlObj.pathname === "/api/cookie-bridge/status"
      ) {
        sendJson(res, 200, {
          ok: true,
          active: bridgeState.active,
          url: bridgeState.url,
          port: bridgeState.port,
          token: bridgeState.token,
          extensionDir: EXTENSION_DIR,
          receivedCookiesCount: bridgeState.receivedCookiesCount,
          transferredCookiesCount: bridgeState.transferredCookiesCount,
          failedCookiesCount: bridgeState.failedCookiesCount,
          syncedSitesCount: bridgeState.syncedSitesCount,
          domains: bridgeState.syncedDomains,
          lastMode: bridgeState.lastMode,
          lastError: bridgeState.lastError,
        });
        return;
      }

      if (req.method === "GET" && urlObj.pathname === "/api/widevine") {
        const status = await checkWidevineStatus({
          releaseDir,
          userDataDir: targetUserDataDir,
          localAppData: options.localAppData,
          searchRoots: options.widevineSearchRoots,
        });
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/widevine/copy") {
        sendJson(res, 403, {
          ok: false,
          error:
            "Copying proprietary WidevineCdm from another browser is disabled by default due to licensing requirements. Use chrome://components or an officially licensed build.",
        });
        return;
      }

      if (
        req.method === "POST" &&
        urlObj.pathname === "/api/shortcuts/install"
      ) {
        const body = await readJsonBody(req);
        const report = await installShortcutsFn({
          shortcutDir: body.shortcutDir || options.shortcutDir,
          binDir: body.binDir || options.binDir || resolveDefaultBinDir(),
        });
        sendJson(res, 200, { ok: true, report });
        return;
      }

      if (req.method === "POST" && urlObj.pathname === "/api/autostart") {
        const body = await readJsonBody(req);
        const action = body.enabled ? "install" : "uninstall";
        const report = await autostartFn(action, {
          dryRun: Boolean(options.dryRun || body.dryRun),
        });
        sendJson(res, 200, { ok: true, action, ...report });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      const code =
        err && typeof err === "object" && typeof err.statusCode === "number"
          ? err.statusCode
          : 500;
      sendJson(res, code, {
        ok: false,
        error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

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

  async function close() {
    if (closed) return;
    closed = true;
    if (controlServer) {
      await controlServer.then((ui) => ui.close()).catch(() => {});
      controlServer = null;
    }
    if (activeBridge) {
      await activeBridge.close().catch(() => {});
      activeBridge = null;
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    host: "127.0.0.1",
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/?token=${token}`,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    token,
    targetUserDataDir,
    extensionDir: EXTENSION_DIR,
    legacyPasswordsShredded,
    close,
  };
}

const UI_SENSITIVE_QUERY_PARAM =
  /^(humanToken|human_token|token|secret|authToken|auth_token|cookie|cookies|authorization|password|passwd|apiKey|accessToken|access_token|refreshToken|refresh_token)$/i;

/**
 * Redacts sensitive query parameters (such as `?token=...`) in a UI URL for
 * safe CLI/log output while preserving the origin and path.
 */
export function redactUiUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed) || !trimmed.includes("?")) {
    return redactSensitiveText(rawUrl);
  }
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (UI_SENSITIVE_QUERY_PARAM.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
        changed = true;
      }
    }
    return changed
      ? parsed.toString().replace(/%5BREDACTED%5D/gi, "[REDACTED]")
      : rawUrl;
  } catch {
    return redactSensitiveText(rawUrl);
  }
}

function redactErrorForUrl(err, targetUrl) {
  let out = redactSensitiveText(
    err instanceof Error ? err.message : String(err || "Unknown error"),
  );
  if (typeof targetUrl === "string" && targetUrl) {
    try {
      const parsed = new URL(targetUrl);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (UI_SENSITIVE_QUERY_PARAM.test(k) && v && v.length >= 4) {
          out = out.split(v).join("[REDACTED]");
        }
      }
    } catch {
      // Ignore invalid URL.
    }
  }
  return out.slice(0, 300);
}

/**
 * Formats CLI handoff output lines for localhost token-authenticated UIs.
 * Raw `?token=` URLs are ONLY emitted when the user explicitly passed
 * `--no-open` AND NOT `--json` AND NOT `--dry-run`.
 */
export function formatUiHandoffLines({
  label,
  url,
  noOpen = false,
  json = false,
  dryRun = false,
  openResult = null,
}) {
  const redactedUrl = redactUiUrl(url);
  const manualAllowed = Boolean(noOpen) && !json && !dryRun;
  const printedUrl = manualAllowed ? url : redactedUrl;
  const stdoutLines = [`${label} ${printedUrl}`];
  const stderrLines = [];
  if (manualAllowed) {
    stdoutLines.push(
      "Manual open mode (--no-open): browser was not launched automatically. Open the URL above in your browser (it contains a one-time session token; do not share or log it).",
    );
  } else if (openResult && openResult.ok === false) {
    const detail = openResult.error
      ? `: ${redactErrorForUrl(openResult.error, url)}`
      : "";
    stderrLines.push(
      `Warning: could not open browser automatically${detail}. Re-run with --no-open to print the one-time tokenized URL for manual opening.`,
    );
  }
  return {
    stdoutLines,
    stderrLines,
    redactedUrl,
    printedUrl,
    manualAllowed,
    tokenExposed: manualAllowed && printedUrl !== redactedUrl,
  };
}

/**
 * Opens `targetUrl` using the platform default browser opener.
 * Never throws and always redacts error details so tokens cannot leak into
 * CLI output, JSON payloads, or log files.
 */
export async function openUrlInDefaultBrowser(targetUrl, options = {}) {
  const execFn = options.execFn || execFileAsync;
  const platform = options.platform || process.platform;
  try {
    if (platform === "win32") {
      await execFn(
        "cmd.exe",
        ["/d", "/c", "start", "", targetUrl],
        { timeout: 5000, windowsHide: true },
      );
    } else if (platform === "darwin") {
      await execFn("open", [targetUrl], { timeout: 5000 });
    } else {
      await execFn("xdg-open", [targetUrl], { timeout: 5000 });
    }
    return { ok: true, opened: true };
  } catch (err) {
    return {
      ok: false,
      opened: false,
      error: redactErrorForUrl(err, targetUrl),
    };
  }
}

/**
 * Shared CLI handoff executor for localhost token-authenticated UIs.
 * Enforces redacted output in auto-open, default standalone, `--json`, and
 * `--dry-run` modes, and allows manual terminal handoff ONLY with explicit
 * `--no-open` (without `--json` or `--dry-run`).
 */
export async function handoffUiUrl({
  label,
  ui,
  open = false,
  noOpen = false,
  json = false,
  dryRun = false,
  jsonPayload = {},
  jsonIndent = 0,
  opener = openUrlInDefaultBrowser,
  stdout = process.stdout,
  stderr = process.stderr,
}) {
  const shouldOpen = Boolean(open) && !noOpen && !dryRun;
  const openResult = shouldOpen ? await opener(ui.url) : null;
  const redactedUrl = redactUiUrl(ui.url);

  if (json) {
    const safeExtra = {};
    for (const [k, v] of Object.entries(jsonPayload || {})) {
      if (k === "token" || k === "humanToken") continue;
      safeExtra[k] = typeof v === "string" ? redactErrorForUrl(v, ui.url) : v;
    }
    const payload = {
      ...safeExtra,
      url: redactedUrl,
      baseUrl: ui.baseUrl,
      port: ui.port,
      hasToken: Boolean(ui.token),
      tokenPresent: Boolean(ui.token),
      redacted: true,
      ...(dryRun ? { dryRun: true } : {}),
      opened: Boolean(openResult?.ok),
      ...(openResult && openResult.ok === false
        ? {
            openError: openResult.error
              ? redactErrorForUrl(openResult.error, ui.url)
              : "Failed to launch default browser",
            openMessage:
              "Could not open browser automatically. Re-run without --json and with --no-open to print the one-time tokenized URL for manual opening.",
          }
        : {}),
    };
    const serialized =
      jsonIndent > 0
        ? JSON.stringify(payload, null, jsonIndent)
        : JSON.stringify(payload);
    stdout.write(`${serialized}\n`);
    return {
      redactedUrl,
      manualAllowed: false,
      tokenExposed: false,
      opened: Boolean(openResult?.ok),
      openResult,
    };
  }

  const formatted = formatUiHandoffLines({
    label,
    url: ui.url,
    noOpen,
    json: false,
    dryRun,
    openResult,
  });
  for (const line of formatted.stdoutLines) {
    stdout.write(`${line}\n`);
  }
  for (const line of formatted.stderrLines) {
    stderr.write(`${line}\n`);
  }
  return {
    ...formatted,
    opened: Boolean(openResult?.ok),
    openResult,
  };
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  const argv = process.argv.slice(2);
  let port = 0;
  let openBrowser = false;
  let noOpen = false;
  let json = false;
  let dryRun = false;
  let targetUserDataDir;
  let browserPipe;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && i + 1 < argv.length) {
      port = Number(argv[++i]) || 0;
    } else if (arg === "--open") {
      openBrowser = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--user-data-dir" && i + 1 < argv.length) {
      targetUserDataDir = argv[++i];
    } else if ((arg === "--browser-pipe" || arg === "-b") && i + 1 < argv.length) {
      browserPipe = argv[++i];
    }
  }

  const ui = await startOnboardUiServer({
    port,
    targetUserDataDir,
    browserPipe,
    dryRun,
  });

  await handoffUiUrl({
    label: "MY_EGO_ONBOARD_UI",
    ui,
    open: openBrowser,
    noOpen,
    json,
    dryRun,
    jsonPayload: {
      ok: true,
      targetUserDataDir: ui.targetUserDataDir,
    },
  });

  if (dryRun) {
    await ui.close();
    process.exit(0);
  }

  const shutdown = () => {
    ui.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
