/**
 * Centralized developer & Chromium checkout path resolution (`runtime/local-paths.mjs`).
 *
 * Consolidates `MY_EGO_CHROMIUM_SRC` overrides, sibling Chromium checkout
 * defaults (`<repo>/../../chromium/src`, i.e. `../../../chromium/src` from
 * `runtime/`), and portable-installation detection so product code never
 * hardcodes developer drive letters or falls back to adjacent developer builds
 * when running from a packaged portable install.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// Keep page ledgers and SDK downloads with this installation's browser data.
// Preserve an explicit upstream path (including its "~" syntax). Do not move
// or remove any older ledgers that might belong to a different application.
export function resolveSdkStateDir(userDataDir, env = process.env) {
  const override = env.MY_EGO_SDK_STATE_DIR?.trim() || env.EGO_BROWSER_STATE_DIR?.trim();
  if (override) return override;
  const fallback = process.platform === "win32"
    ? env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    : path.join(os.homedir(), ".config");
  const profile = userDataDir || env.MY_EGO_USER_DATA_DIR || path.join(fallback, "my-ego", "UserData");
  return path.resolve(profile, "my-ego-sdk");
}

/**
 * Returns true when running from a portable installation that bundles the
 * vendored `ego-browser` SDK under `<repoRoot>/vendor/ego-browser/...`.
 *
 * @param {string} [repoRoot]
 * @returns {boolean}
 */
export function isPortableInstallation(repoRoot = REPO_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const bundledSdkPath = path.join(
    resolvedRoot,
    "vendor",
    "ego-browser",
    "dist",
    "out",
    "index.js",
  );
  return fs.existsSync(bundledSdkPath);
}

/**
 * Resolves the local Chromium `src/` checkout root.
 * Priority: explicit `MY_EGO_CHROMIUM_SRC` env var, then the sibling checkout
 * relative to this repo (`../../../chromium/src` from `runtime/`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveChromiumSrc(env = process.env) {
  const override = env.MY_EGO_CHROMIUM_SRC?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.resolve(import.meta.dirname, "..", "..", "..", "chromium", "src");
}

/**
 * Computes derived developer Chromium build/source paths relative to the
 * resolved Chromium checkout root.
 *
 * @param {{ env?: NodeJS.ProcessEnv, chromiumSrc?: string }} [opts]
 */
export function getChromiumPaths(opts = {}) {
  const src = opts.chromiumSrc?.trim()
    ? path.resolve(opts.chromiumSrc.trim())
    : resolveChromiumSrc(opts.env ?? process.env);
  return {
    chromiumSrc: src,
    chromePerfExe: path.join(src, "out", "perf", "chrome.exe"),
    contentShellPerfExe: path.join(src, "out", "perf", "content_shell.exe"),
    contentShellDevExe: path.join(src, "out", "dev", "content_shell.exe"),
    perfArgsGn: path.join(src, "out", "perf", "args.gn"),
    sandboxFeaturesCc: path.join(src, "sandbox", "policy", "features.cc"),
  };
}

/**
 * Resolves the `chrome.exe` path for test suites.
 * Supports `MY_EGO_CHROME_EXE` override, optional `dist/release/chrome.exe`
 * preference, and dev `out/perf/chrome.exe` fallback.
 *
 * @param {{ env?: NodeJS.ProcessEnv, repoRoot?: string, preferRelease?: boolean, chromiumSrc?: string }} [opts]
 * @returns {string}
 */
export function resolveTestChromeExe(opts = {}) {
  const env = opts.env ?? process.env;
  const override = env.MY_EGO_CHROME_EXE?.trim();
  if (override) {
    return path.resolve(override);
  }
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : REPO_ROOT;
  if (opts.preferRelease !== false) {
    const releaseExe = path.join(repoRoot, "dist", "release", "chrome.exe");
    if (fs.existsSync(releaseExe)) {
      return releaseExe;
    }
  }
  return getChromiumPaths({ env, chromiumSrc: opts.chromiumSrc }).chromePerfExe;
}

/**
 * Resolves the `content_shell.exe` path for test suites.
 * Supports `MY_EGO_CONTENT_SHELL_EXE` override, optional `out/perf` preference,
 * and `out/dev` fallback.
 *
 * @param {{ env?: NodeJS.ProcessEnv, preferPerf?: boolean, chromiumSrc?: string }} [opts]
 * @returns {string}
 */
export function resolveTestContentShellExe(opts = {}) {
  const env = opts.env ?? process.env;
  const override = env.MY_EGO_CONTENT_SHELL_EXE?.trim();
  if (override) {
    return path.resolve(override);
  }
  const paths = getChromiumPaths({ env, chromiumSrc: opts.chromiumSrc });
  if (opts.preferPerf !== false && fs.existsSync(paths.contentShellPerfExe)) {
    return paths.contentShellPerfExe;
  }
  return paths.contentShellDevExe;
}
