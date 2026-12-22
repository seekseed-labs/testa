/**
 * Phase 7 portable packaging, `.cmd` entrypoint, shortcut, autostart, and safe
 * uninstall tests (`runtime/phase7-packaging.test.mjs`).
 *
 * All outputs, ZIPs, shortcuts, shims, and state directories are strictly
 * redirected into isolated temporary directories created and cleaned up by each
 * test. Never touches real browser profiles, Desktop/Start Menu, or existing
 * release ZIP artifacts.
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";

import {
  installCliShims,
  installLauncherShortcuts,
  parseOnboardArgs,
  resolveBundledSdkPath,
  runOnboarding,
} from "./onboard.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "package-portable.ps1");
const UNINSTALL_SCRIPT = path.join(REPO_ROOT, "runtime", "uninstall.ps1");
const CLI_CPP = path.join(REPO_ROOT, "src", "ego_native", "my_ego_cli_win.cc");

function encodePsCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

async function createTempDir(prefix = "my-ego-p7-pkg-") {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(baseDir, overrides = {}) {
  const userProfile = path.join(baseDir, "UserProfile");
  const localAppData = path.join(baseDir, "LocalAppData");
  const appData = path.join(baseDir, "AppData");
  const stateDir = path.join(baseDir, "StateDir");
  const egoStateDir = path.join(baseDir, "EgoStateDir");
  const userDataDir = path.join(baseDir, "my-ego-UserData");
  const env = {
    ...process.env,
    USERPROFILE: userProfile,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    MY_EGO_STATE_DIR: stateDir,
    EGO_BROWSER_STATE_DIR: egoStateDir,
    MY_EGO_USER_DATA_DIR: userDataDir,
    MY_EGO_SDK_PATH: "",
    MY_EGO_BROWSER_EXE: "",
    ...overrides,
  };
  delete env.MY_EGO_SDK_PATH;
  delete env.MY_EGO_BROWSER_EXE;
  if (Object.hasOwn(overrides, "MY_EGO_SDK_PATH")) {
    env.MY_EGO_SDK_PATH = overrides.MY_EGO_SDK_PATH;
  }
  if (Object.hasOwn(overrides, "MY_EGO_BROWSER_EXE")) {
    env.MY_EGO_BROWSER_EXE = overrides.MY_EGO_BROWSER_EXE;
  }
  return { env, userProfile, localAppData, appData, stateDir, egoStateDir, userDataDir };
}

async function runCmd(cmdPath, args = [], { cwd, env } = {}) {
  // Run via cmd.exe /d /s /c with outer quotes so spaces, parens, and Unicode work reliably.
  const quotedArgs = args.map((a) => (/[\s"&()^]/.test(a) ? `"${a}"` : a)).join(" ");
  const cmdLine = quotedArgs ? `""${cmdPath}" ${quotedArgs}"` : `""${cmdPath}""`;
  return new Promise((resolve) => {
    execFile(
      "cmd.exe",
      ["/d", "/s", "/c", cmdLine],
      {
        cwd,
        env,
        timeout: 20_000,
        windowsHide: true,
        windowsVerbatimArguments: true,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout || "",
          stderr: stderr || "",
        });
      },
    );
  });
}

async function buildSyntheticRepo(fakeRepo, { includeDocs = true } = {}) {
  const rel = path.join(fakeRepo, "dist", "release");
  const rt = path.join(fakeRepo, "runtime");
  const ext = path.join(fakeRepo, "extensions", "chrome-sync-bridge");
  const docs = path.join(fakeRepo, "docs");
  const outDir = path.join(fakeRepo, "out");
  await fsp.mkdir(path.join(rel, "locales"), { recursive: true });
  await fsp.mkdir(path.join(rt, "UserData"), { recursive: true });
  await fsp.mkdir(ext, { recursive: true });
  await fsp.mkdir(outDir, { recursive: true });
  if (includeDocs) {
    await fsp.mkdir(docs, { recursive: true });
    await fsp.writeFile(path.join(docs, "ipc-protocol.md"), "# IPC Protocol\n", "utf8");
  }

  // Required release files + build clutter that must be trimmed.
  for (const f of [
    "chrome.exe",
    "chrome.dll",
    "icudtl.dat",
    "locales/en-US.pak",
    "chrome.pdb",
    "foo.obj",
    "bar.lib",
    "build.ninja",
    ".ninja_deps",
    "flatc.exe",
    "protoc.exe",
    "nasm.exe",
    "gn_logs.txt",
    "package.json",
    "symsrv.dll",
    "msdia140.dll",
  ]) {
    await fsp.writeFile(path.join(rel, f), "data");
  }

  // Runtime stubs + test/mock/private artifacts that must be excluded.
  for (const f of [
    "onboard.mjs",
    "onboard-ui.mjs",
    "dashboard-ui.mjs",
    "control-view.mjs",
    "setup-view.mjs",
    "ui-shared.mjs",
    "local-paths.mjs",
    "tray-host.ps1",
    "launch-my-ego.mjs",
    "daemon.mjs",
    "daemon-worker.mjs",
    "ego-shim.mjs",
    "frame-pointer.mjs",
    "page-find.mjs",
    "protocol.mjs",
    "profile-sync.mjs",
  ]) {
    await fsp.writeFile(path.join(rt, f), "// stub\n", "utf8");
  }
  await fsp.copyFile(UNINSTALL_SCRIPT, path.join(rt, "uninstall.ps1"));
  await fsp.writeFile(
    path.join(rt, "my-ego-cli.mjs"),
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const argv = process.argv.slice(2);",
      "if (argv[0] === 'stop' && process.env.LOCALAPPDATA) {",
      "  const logFile = path.join(process.env.LOCALAPPDATA, 'cli-stop.log');",
      "  fs.mkdirSync(path.dirname(logFile), { recursive: true });",
      "  fs.appendFileSync(logFile, 'stop\\n', 'utf8');",
      "}",
      "console.log(JSON.stringify({",
      "  argv,",
      "  cwd: process.cwd(),",
      "  sdkPath: process.env.MY_EGO_SDK_PATH || null,",
      "  browserExe: process.env.MY_EGO_BROWSER_EXE || null,",
      "  nodeVersion: process.version,",
      "}));",
    ].join("\n"),
    "utf8",
  );
  await fsp.writeFile(path.join(rt, "sample.test.mjs"), "// test artifact\n", "utf8");
  await fsp.writeFile(path.join(rt, "mock-browser-server.mjs"), "// mock artifact\n", "utf8");
  await fsp.writeFile(path.join(rt, "daemon-abc123.json"), '{"secret":"nope"}', "utf8");
  await fsp.writeFile(path.join(rt, ".env.local"), "TOKEN=nope", "utf8");
  await fsp.writeFile(path.join(rt, "UserData", "Cookies"), "secret-cookie", "utf8");

  // Override onboard.mjs, onboard-ui.mjs, tray-host.ps1 with observable stubs.
  await fsp.writeFile(
    path.join(rt, "onboard.mjs"),
    [
      "console.log(JSON.stringify({",
      "  script: 'onboard',",
      "  argv: process.argv.slice(2),",
      "  sdkPath: process.env.MY_EGO_SDK_PATH || null,",
      "  browserExe: process.env.MY_EGO_BROWSER_EXE || null,",
      "}));",
    ].join("\n"),
    "utf8",
  );
  await fsp.writeFile(
    path.join(rt, "onboard-ui.mjs"),
    [
      "console.log(JSON.stringify({",
      "  script: 'onboard-ui',",
      "  argv: process.argv.slice(2),",
      "  sdkPath: process.env.MY_EGO_SDK_PATH || null,",
      "  browserExe: process.env.MY_EGO_BROWSER_EXE || null,",
      "}));",
    ].join("\n"),
    "utf8",
  );
  await fsp.writeFile(
    path.join(rt, "tray-host.ps1"),
    [
      "$logFile = Join-Path $env:LOCALAPPDATA 'tray-calls.log'",
      "$dir = Split-Path -Parent $logFile",
      "if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
      "Add-Content -LiteralPath $logFile -Value ($args -join ' ') -Encoding UTF8",
    ].join("\r\n"),
    "utf8",
  );

  for (const f of ["manifest.json", "popup.html", "popup.js"]) {
    await fsp.writeFile(path.join(ext, f), "{}");
  }
  await fsp.writeFile(path.join(outDir, "my-ego.exe"), "exe");
  await fsp.writeFile(path.join(fakeRepo, "README.md"), "# my-ego\n", "utf8");
  await fsp.copyFile(path.join(REPO_ROOT, "LICENSE"), path.join(fakeRepo, "LICENSE"));
  return { rel, rt, ext, docs, outDir };
}

test(
  "package-portable.ps1: AST valid, repo -Check -Json works, and trims build/test/private clutter",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await createTempDir();
    try {
      const parseScript = [
        "$errs = $null;",
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${escapePsSingleQuoted(PACKAGE_SCRIPT)}', [ref]$null, [ref]$errs);`,
        "if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
        "$uErrs = $null;",
        `[void][System.Management.Automation.Language.Parser]::ParseFile('${escapePsSingleQuoted(UNINSTALL_SCRIPT)}', [ref]$null, [ref]$uErrs);`,
        "if ($uErrs.Count -gt 0) { $uErrs | ForEach-Object { Write-Error $_.Message }; exit 1 }",
        "Write-Output 'AST_OK'",
      ].join(" ");
      const { stdout: astOut } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(parseScript)],
        { timeout: 10_000, windowsHide: true },
      );
      assert.match(astOut, /AST_OK/);

      const { stdout: checkOut } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          PACKAGE_SCRIPT,
          "-Check",
          "-Json",
        ],
        { timeout: 15_000, windowsHide: true },
      );
      const checkJson = JSON.parse(checkOut.trim());
      assert.equal(checkJson.ok, true);
      assert.equal(checkJson.mode, "check");
      assert.equal(checkJson.hasSdkBundle, true);
      assert.equal(checkJson.hasSdkLicense, true);
      assert.equal(checkJson.hasFirstPartyDocs, true);
      assert.ok(checkJson.excludedTestCount >= 7);
      assert.ok(checkJson.excludedForbiddenCount > checkJson.excludedTestCount);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "package-portable.ps1: explicit -ReleaseDir, -SdkOutDir, -SdkLicensePath, -NodeExe/-NodeLicensePath, and license fail-closed",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await createTempDir();
    const fakeRepo = path.join(root, "fake-repo");
    const customRel = path.join(root, "custom-release");
    const customSdk = path.join(root, "custom-sdk", "out");
    const customSdkLic = path.join(root, "custom-sdk", "LICENSE");
    const fakeNodeDir = path.join(root, "fake-node");
    const fakeNodeExe = path.join(fakeNodeDir, "node.exe");
    const fakeNodeLic = path.join(fakeNodeDir, "LICENSE");
    const outZip = path.join(root, "portable.zip");
    const unpackDir = path.join(root, "unpacked");

    try {
      await buildSyntheticRepo(fakeRepo);
      await fsp.mkdir(path.join(customRel, "locales"), { recursive: true });
      for (const f of ["chrome.exe", "chrome.dll", "icudtl.dat", "locales/en-US.pak", "chrome.pdb", "protoc.exe", "gn_logs.txt"]) {
        await fsp.writeFile(path.join(customRel, f), "custom-rel");
      }
      await fsp.mkdir(customSdk, { recursive: true });
      await fsp.writeFile(path.join(customRel, "locales", "en-US.pak.info"), "build map");
      await fsp.writeFile(path.join(customRel, "VkLayer_khronos_validation.dll"), "debug");
      await fsp.mkdir(path.join(customRel, "Dictionaries"));
      await fsp.writeFile(path.join(customRel, "Dictionaries", "test.bdic"), "download");
      await fsp.mkdir(path.join(customSdk, "agent-skills"), {recursive:true});
      await fsp.writeFile(path.join(customSdk, "agent-skills", "install.ps1"), "# upstream installer");
      await fsp.writeFile(path.join(customSdk, "scratch.js"), "// unrelated");
      await fsp.writeFile(path.join(customSdk, "index.js"), "export const ok = true;\n", "utf8");
      await fsp.writeFile(customSdkLic, "MIT License\nCopyright (c) 2026 CitroLabs\n", "utf8");

      await fsp.mkdir(fakeNodeDir, { recursive: true });
      await fsp.copyFile(process.execPath, fakeNodeExe);

      // Fail closed when -NodeExe is passed without a LICENSE file.
      await assert.rejects(
        () =>
          execFileAsync(
            "powershell",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              PACKAGE_SCRIPT,
              "-SourceRoot",
              fakeRepo,
              "-ReleaseDir",
              customRel,
              "-SdkOutDir",
              customSdk,
              "-SdkLicensePath",
              customSdkLic,
              "-NodeExe",
              fakeNodeExe,
              "-OutputZip",
              outZip,
              "-Json",
            ],
            { timeout: 15_000, windowsHide: true },
          ),
        (err) => {
          const text = `${err.stdout || ""}${err.stderr || ""}`;
          return text.includes("LICENSE");
        },
      );

      // Provide Node LICENSE and package cleanly.
      await fsp.writeFile(fakeNodeLic, "Node.js MIT License\n", "utf8");
      const { stdout: pkgOut } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          PACKAGE_SCRIPT,
          "-SourceRoot",
          fakeRepo,
          "-ReleaseDir",
          customRel,
          "-SdkOutDir",
          customSdk,
          "-SdkLicensePath",
          customSdkLic,
          "-NodeExe",
          fakeNodeExe,
          "-NodeLicensePath",
          fakeNodeLic,
          "-OutputZip",
          outZip,
          "-Json",
        ],
        { timeout: 20_000, windowsHide: true },
      );
      const pkg = JSON.parse(pkgOut.trim());
      assert.equal(pkg.ok, true);
      assert.equal(pkg.stagedForbiddenCount, 0);
      assert.equal(pkg.stagedTestCount, 0);
      assert.equal(pkg.hasSdkBundle, true);
      assert.equal(pkg.hasSdkLicense, true);
      assert.equal(pkg.hasBundledNode, true);
      assert.equal(pkg.hasBundledNodeLicense, true);
      assert.equal(pkg.hasFirstPartyDocs, true);
      assert.equal(pkg.hasThirdPartyNotices, true);
      assert.equal(pkg.hasUninstallPs1, true);
      assert.equal(pkg.hasLocalPaths, true);
      assert.equal(pkg.hasUiViewModules, true);

      const expandScript = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${escapePsSingleQuoted(outZip)}', '${escapePsSingleQuoted(unpackDir)}')`;
      await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(expandScript)],
        { timeout: 15_000, windowsHide: true },
      );

      // Required inclusions present.
      for (const relPath of [
        "dist/release/chrome.exe",
        "runtime/control-view.mjs",
        "runtime/setup-view.mjs",
        "runtime/ui-shared.mjs",
        "runtime/local-paths.mjs",
        "runtime/frame-pointer.mjs",
        "runtime/page-find.mjs",
        "runtime/uninstall.ps1",
        "vendor/ego-browser/dist/out/index.js",
        "vendor/ego-browser/LICENSE",
        "node/node.exe",
        "node/LICENSE",
        "docs/ipc-protocol.md",
        "LICENSE",
        "README.md",
        "QUICKSTART.txt",
        "THIRD_PARTY_NOTICES.txt",
        "my-ego.cmd",
        "install.cmd",
        "uninstall.cmd",
      ]) {
        assert.equal(fs.existsSync(path.join(unpackDir, relPath)), true, `Missing ${relPath}`);
      }

      assert.deepEqual(await fsp.readFile(path.join(unpackDir, "LICENSE")),
        await fsp.readFile(path.join(REPO_ROOT, "LICENSE")));
      const uninstallCmdText = await fsp.readFile(path.join(unpackDir, "uninstall.cmd"), "utf8");
      assert.match(uninstallCmdText, /runtime\\uninstall\.ps1/);
      assert.doesNotMatch(uninstallCmdText, /-Command\b/i);

      // Build clutter, test artifacts, and private/profile files excluded.
      for (const badPath of [
        "dist/release/chrome.pdb",
        "dist/release/protoc.exe",
        "dist/release/gn_logs.txt",
        "dist/release/locales/en-US.pak.info",
        "dist/release/VkLayer_khronos_validation.dll",
        "dist/release/Dictionaries/test.bdic",
        "vendor/ego-browser/dist/out/scratch.js",
        "vendor/ego-browser/dist/out/agent-skills/install.ps1",
        "runtime/sample.test.mjs",
        "runtime/mock-browser-server.mjs",
        "runtime/daemon-abc123.json",
        "runtime/.env.local",
        "runtime/UserData/Cookies",
      ]) {
        assert.equal(fs.existsSync(path.join(unpackDir, badPath)), false, `Should exclude ${badPath}`);
      }

      // Verify QUICKSTART.txt fixes backtick-n bug and documents offline-first + opt-in autostart.
      const quickstart = await fsp.readFile(path.join(unpackDir, "QUICKSTART.txt"), "utf8");
      assert.doesNotMatch(quickstart, /^ode\\node\.exe/m);
      assert.match(quickstart, /`node\\node\.exe`/);
      assert.match(quickstart, /Node\.js 22\+/);
      assert.match(quickstart, /Node\.js 20\+/);
      assert.match(quickstart, /20\.11\.0\+/);
      assert.match(quickstart, /install\.cmd --enable-autostart/);
      assert.match(quickstart, /uninstall\.cmd --purge-data/);
      assert.match(quickstart, /THIRD_PARTY_NOTICES\.txt/);
      assert.match(quickstart, /chrome:\/\/credits/);

      // Verify install.cmd does NOT register autostart unconditionally and warns on icacls failure.
      const installCmd = await fsp.readFile(path.join(unpackDir, "install.cmd"), "utf8");
      assert.match(installCmd, /if not defined MY_EGO_ENABLE_AUTOSTART goto :install_done/);
      assert.match(installCmd, /\*S-1-15-2-2:\(OI\)\(CI\)\(RX\)/);
      assert.match(installCmd, /if errorlevel 1 echo \[my-ego\] WARNING: Failed to grant/);

      // Confirm custom ReleaseDir content was packaged (not fakeRepo's default dist/release).
      assert.equal(
        await fsp.readFile(path.join(unpackDir, "dist", "release", "chrome.exe"), "utf8"),
        "custom-rel",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "Synthetic ZIP .cmd entrypoints: spaces + parens + Unicode path, unrelated CWD, autostart opt-in, version gating, and safe uninstall",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await createTempDir();
    const fakeRepo = path.join(root, "src-repo");
    const sdkOut = path.join(root, "sdk", "dist", "out");
    const sdkLic = path.join(root, "sdk", "LICENSE");
    const outZip = path.join(root, "my-ego-synth.zip");
    const unpackDir = path.join(root, "my ego (便携版) 中文");
    const otherCwd = path.join(root, "other cwd 路径");
    const iso = makeIsolatedEnv(path.join(root, "env"));

    try {
      await fsp.mkdir(otherCwd, { recursive: true });
      await fsp.mkdir(sdkOut, { recursive: true });
      await fsp.writeFile(path.join(sdkOut, "index.js"), "export default 1;\n", "utf8");
      await fsp.writeFile(sdkLic, "MIT License\n", "utf8");
      await buildSyntheticRepo(fakeRepo);

      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          PACKAGE_SCRIPT,
          "-SourceRoot",
          fakeRepo,
          "-SdkOutDir",
          sdkOut,
          "-SdkLicensePath",
          sdkLic,
          "-OutputZip",
          outZip,
          "-Json",
        ],
        { timeout: 20_000, windowsHide: true },
      );

      const expandScript = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${escapePsSingleQuoted(outZip)}', '${escapePsSingleQuoted(unpackDir)}')`;
      await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(expandScript)],
        { timeout: 15_000, windowsHide: true },
      );

      // 1. Run my-ego.cmd from unrelated CWD with NO MY_EGO_SDK_PATH / MY_EGO_BROWSER_EXE env vars.
      const resCli = await runCmd(
        path.join(unpackDir, "my-ego.cmd"),
        ["doctor", "--json"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(resCli.code, 0, `my-ego.cmd failed: stdout=${resCli.stdout} stderr=${resCli.stderr}`);
      const cliOut = JSON.parse(resCli.stdout.trim());
      assert.deepEqual(cliOut.argv, ["doctor", "--json"]);
      assert.equal(path.resolve(cliOut.cwd), path.resolve(otherCwd));
      assert.equal(
        path.resolve(cliOut.sdkPath),
        path.resolve(path.join(unpackDir, "vendor", "ego-browser", "dist", "out", "index.js")),
      );
      assert.equal(
        path.resolve(cliOut.browserExe),
        path.resolve(path.join(unpackDir, "dist", "release", "chrome.exe")),
      );

      // 2. install.cmd default does NOT register autostart; --enable-autostart DOES.
      const trayLog = path.join(iso.localAppData, "tray-calls.log");
      const getReleaseAcl = async () => {
        const rel = escapePsSingleQuoted(path.join(unpackDir, "dist", "release"));
        const script = "(Get-Acl -LiteralPath '" + rel + "' -ErrorAction Stop).Sddl";
        const result = await execFileAsync("powershell", [
          "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(script),
        ], { windowsHide: true, timeout: 15_000 });
        assert.ok(result.stdout.trim());
        return result.stdout.trim();
      };
      const beforePreview = await getReleaseAcl();
      for (const args of [
        ["--dry-run", "--json", "--enable-autostart"],
        ["--autostart", "--ui", "--json", "--dry-run"],
        ["--install-autostart", "--help"],
      ]) {
        const preview = await runCmd(path.join(unpackDir, "install.cmd"), args,
          { cwd: otherCwd, env: iso.env });
        assert.equal(preview.code, 0, preview.stderr);
        assert.doesNotMatch(preview.stdout, /Installed successfully/);
        if (args.includes("--help")) {
          assert.match(preview.stdout, /Usage: install\.cmd/);
        } else {
          const payload = JSON.parse(preview.stdout);
          assert.ok(payload.argv.includes("--dry-run"));
          assert.ok(!payload.argv.includes("--install-shortcut"));
          assert.ok(!payload.argv.includes("--open"));
        }
        assert.equal(fs.existsSync(trayLog), false, "Preview cannot install tray autostart");
      }
      assert.equal(await getReleaseAcl(), beforePreview, "Preview cannot mutate permissions");
      const resInstallDefault = await runCmd(
        path.join(unpackDir, "install.cmd"),
        [],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(resInstallDefault.code, 0, `install.cmd failed: ${resInstallDefault.stderr}`);
      assert.equal(fs.existsSync(trayLog), false, "Default install.cmd must NOT install autostart");
      assert.match(resInstallDefault.stdout, /my-ego\.cmd start/);
      assert.match(resInstallDefault.stdout, /my-ego\.cmd doctor --json/);

      const resInstallAuto = await runCmd(
        path.join(unpackDir, "install.cmd"),
        ["--enable-autostart"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(resInstallAuto.code, 0, `install.cmd --enable-autostart failed: ${resInstallAuto.stderr}`);
      const trayCalls = await fsp.readFile(trayLog, "utf8");
      assert.match(trayCalls, /--install-autostart/);

      // 3. install.cmd --ui invokes onboard-ui.mjs --open with portable env vars.
      const resInstallUi = await runCmd(
        path.join(unpackDir, "install.cmd"),
        ["--ui"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(resInstallUi.code, 0, `install.cmd --ui failed: ${resInstallUi.stderr}`);
      const uiOut = JSON.parse(resInstallUi.stdout.trim());
      assert.equal(uiOut.script, "onboard-ui");
      assert.ok(uiOut.argv.includes("--open"));
      assert.equal(
        path.resolve(uiOut.sdkPath),
        path.resolve(path.join(unpackDir, "vendor", "ego-browser", "dist", "out", "index.js")),
      );

      // 4. Test Node version compatibility gating via a bundled fake node.exe wrapper?
      //    Copy a tiny C#-free approach: replace node\node.exe? No, cmd.exe only executes
      //    real PE `.exe` when path ends with `.exe`; test via a real node shim using
      //    a temporary copy of my-ego.cmd with a fake PATH `node.cmd`!
      const fakeNodeBin = path.join(root, "fake-node-bin");
      await fsp.mkdir(fakeNodeBin, { recursive: true });
      for (const tc of [
        { ver: "v18.20.0", expectCode: 1, stderrMatch: /20\.11\+/ },
        { ver: "v20.10.0", expectCode: 1, stderrMatch: /20\.11\+/ },
        { ver: "v20.11.0", expectCode: 0, stderrMatch: /WARNING.*>=22/ },
        { ver: "v24.2.0", expectCode: 0, stderrMatch: null },
        { ver: "not-a-version", expectCode: 1, stderrMatch: /Unexpected Node\.js version/ },
      ]) {
        const fakeNodeCmd = path.join(fakeNodeBin, "node.cmd");
        await fsp.writeFile(
          fakeNodeCmd,
          [
            "@echo off",
            `if "%~1"=="-v" (echo ${tc.ver} & exit /b 0)`,
            `"${process.execPath}" %*`,
            "exit /b %ERRORLEVEL%",
          ].join("\r\n"),
          "utf8",
        );
        const testEnv = {
          ...iso.env,
          PATH: `${fakeNodeBin};${process.env.PATH || ""}`,
        };
        const r = await runCmd(
          path.join(unpackDir, "my-ego.cmd"),
          ["--version"],
          { cwd: otherCwd, env: testEnv },
        );
        assert.equal(r.code, tc.expectCode, `version=${tc.ver}: stdout=${r.stdout} stderr=${r.stderr}`);
        if (tc.stderrMatch) {
          assert.match(r.stderr, tc.stderrMatch, `version=${tc.ver} stderr mismatch: ${r.stderr}`);
        } else {
          assert.doesNotMatch(r.stderr, /WARNING|ERROR/);
        }
      }

      // 5. Safe uninstall: manifest-driven with ownership checks, preserves unrelated/unowned files & external UserData,
      //    supports --dry-run (no stop/mutation), rejects unknown flags, blocks junctions/in-use, and purges only canonical UserData.
      const binDir = path.join(iso.localAppData, "my-ego", "bin");
      const canonicalUserData = path.join(iso.localAppData, "my-ego", "UserData");
      const customShortcutDir = path.join(root, "custom-desktop-中文");
      const customShortcut = path.join(customShortcutDir, "my-ego Browser.lnk");
      const unownedShortcut = path.join(customShortcutDir, "my-ego.lnk");
      const startupDir = path.join(iso.appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
      const trayShortcut = path.join(startupDir, "my-ego Tray.lnk");
      const unrelatedFile = path.join(binDir, "other-tool.txt");
      const ownedShim = path.join(binDir, "my-ego.cmd");
      const unownedShim = path.join(binDir, "my-ego-onboard.cmd");
      const cliStopLog = path.join(iso.localAppData, "cli-stop.log");
      await fsp.mkdir(binDir, { recursive: true });
      await fsp.mkdir(customShortcutDir, { recursive: true });
      await fsp.mkdir(startupDir, { recursive: true });
      await fsp.mkdir(iso.userDataDir, { recursive: true });
      await fsp.mkdir(canonicalUserData, { recursive: true });

      // Create real owned .lnk shortcuts + one unowned .lnk pointing to notepad.exe.
      const makeLnkScript = [
        "$ErrorActionPreference = 'Stop';",
        "$ws = New-Object -ComObject WScript.Shell;",
        `$s1 = $ws.CreateShortcut('${escapePsSingleQuoted(customShortcut)}');`,
        `$s1.TargetPath = '${escapePsSingleQuoted(path.join(binDir, "my-ego-launch.cmd"))}';`,
        "$s1.Description = 'Launch my-ego human + AI Chromium browser';",
        "$s1.Save();",
        `$s2 = $ws.CreateShortcut('${escapePsSingleQuoted(unownedShortcut)}');`,
        "$s2.TargetPath = (Join-Path $env:SystemRoot 'System32\\notepad.exe');",
        "$s2.Description = 'Unrelated user shortcut';",
        "$s2.Save();",
        `$s3 = $ws.CreateShortcut('${escapePsSingleQuoted(trayShortcut)}');`,
        "$s3.TargetPath = (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');",
        `$s3.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"${escapePsSingleQuoted(path.join(unpackDir, "runtime", "tray-host.ps1"))}\"';`,
        "$s3.Description = 'my-ego System Tray Manager';",
        "$s3.Save();",
      ].join(" ");
      await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(makeLnkScript)],
        { timeout: 10_000, windowsHide: true },
      );

      await fsp.writeFile(
        ownedShim,
        '@echo off\r\nset "MY_EGO_BROWSER_EXE=chrome.exe"\r\nnode "runtime\\my-ego-cli.mjs" %*\r\n',
        "utf8",
      );
      await fsp.writeFile(unownedShim, "@echo off\r\necho unrelated app shim\r\n", "utf8");
      await fsp.writeFile(unrelatedFile, "keep-me", "utf8");
      await fsp.writeFile(path.join(iso.userDataDir, "marker.txt"), "external-profile-data", "utf8");
      await fsp.writeFile(path.join(canonicalUserData, "marker.txt"), "canonical-profile-data", "utf8");
      await fsp.writeFile(
        path.join(binDir, "install-manifest.json"),
        JSON.stringify({
          version: "0.3.0",
          binDir,
          desktopDir: customShortcutDir,
          shims: [ownedShim],
          shortcuts: [customShortcut],
        }),
        "utf8",
      );

      // 5a. Unknown flags rejected with JSON error and exit code 1, zero side effects.
      for (const badArgs of [["--bogus", "--json"], ["-BadFlag", "--json"], ["unexpected-arg", "--json"]]) {
        const badRes = await runCmd(
          path.join(unpackDir, "uninstall.cmd"),
          badArgs,
          { cwd: otherCwd, env: iso.env },
        );
        assert.equal(badRes.code, 1, `Expected exit 1 for ${badArgs.join(" ")}: stdout=${badRes.stdout} stderr=${badRes.stderr}`);
        const badJson = JSON.parse(badRes.stdout.trim());
        assert.equal(badJson.ok, false);
        assert.equal(badJson.dataRemoved, false);
        assert.ok(Array.isArray(badJson.unknownArgs) && badJson.unknownArgs.length === 1);
      }
      assert.equal(fs.existsSync(cliStopLog), false, "Unknown flags must NOT invoke stop");
      assert.equal(fs.existsSync(customShortcut), true);

      // 5b. Dry run does NOT stop processes, does NOT invoke tray-host.ps1, removes nothing.
      const dryTrayLogBefore = fs.existsSync(trayLog) ? await fsp.readFile(trayLog, "utf8") : "";
      const dryUninst = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--dry-run", "--json"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(dryUninst.code, 0, dryUninst.stderr);
      const dryJson = JSON.parse(dryUninst.stdout.trim());
      assert.equal(dryJson.ok, true);
      assert.equal(dryJson.dryRun, true);
      assert.equal(dryJson.stopStatus, "skipped-dry-run");
      assert.equal(fs.existsSync(cliStopLog), false, "--dry-run must NOT call my-ego.cmd stop");
      const dryTrayLogAfter = fs.existsSync(trayLog) ? await fsp.readFile(trayLog, "utf8") : "";
      assert.equal(dryTrayLogAfter, dryTrayLogBefore, "--dry-run must NOT invoke tray-host.ps1");
      assert.equal(fs.existsSync(customShortcut), true);
      assert.equal(fs.existsSync(trayShortcut), true);
      assert.equal(fs.existsSync(ownedShim), true);
      assert.equal(fs.existsSync(iso.userDataDir), true);
      assert.equal(fs.existsSync(canonicalUserData), true);

      // 5c. Normal uninstall removes owned shortcut, tray shortcut & shim; preserves unowned files & both UserData dirs.
      const uninst = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--json"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(uninst.code, 0, `uninstall failed: stdout=${uninst.stdout} stderr=${uninst.stderr}`);
      const uninstJson = JSON.parse(uninst.stdout.trim());
      assert.equal(uninstJson.ok, true);
      assert.equal(uninstJson.dataRemoved, false);
      assert.equal(fs.existsSync(cliStopLog), true, "Normal uninstall should invoke stop");
      assert.equal(fs.existsSync(customShortcut), false);
      assert.equal(fs.existsSync(trayShortcut), false);
      assert.equal(fs.existsSync(ownedShim), false);
      assert.equal(fs.existsSync(path.join(binDir, "install-manifest.json")), false);
      assert.equal(fs.existsSync(unrelatedFile), true, "Must preserve unrelated file in bin dir");
      assert.equal(fs.existsSync(unownedShim), true, "Must preserve unowned file matching shim name");
      assert.equal(fs.existsSync(unownedShortcut), true, "Must preserve unowned shortcut matching my-ego.lnk");
      assert.equal(fs.existsSync(iso.userDataDir), true, "Must preserve external UserData by default");
      assert.equal(fs.existsSync(canonicalUserData), true, "Must preserve canonical UserData by default");

      // 5d. Malicious manifest refused (exit 1, manifest preserved, outside targets preserved).
      const outsideShortcutDir = path.join(root, "outside-app");
      const outsideShortcut = path.join(outsideShortcutDir, "my-ego Browser.lnk");
      await fsp.mkdir(outsideShortcutDir, { recursive: true });
      await fsp.writeFile(outsideShortcut, "not-ours", "utf8");
      const maliciousManifestPath = path.join(binDir, "install-manifest.json");
      await fsp.writeFile(
        maliciousManifestPath,
        JSON.stringify({
          version: "0.3.0",
          binDir: path.join(process.env.SystemRoot || "C:\\Windows", "System32"),
          shims: [
            path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
            unrelatedFile,
            path.join(binDir, "..", "escape.cmd"),
          ],
          shortcuts: [outsideShortcut],
        }),
        "utf8",
      );
      const malRes = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--json"],
        { cwd: otherCwd, env: iso.env },
      );
      assert.equal(malRes.code, 1, `Expected exit 1 for malicious manifest: ${malRes.stdout}`);
      const malJson = JSON.parse(malRes.stdout.trim());
      assert.equal(malJson.ok, false);
      assert.ok(malJson.errors.length >= 4);
      assert.equal(fs.existsSync(maliciousManifestPath), true, "Malicious manifest must be preserved for inspection");
      assert.equal(fs.existsSync(unrelatedFile), true);
      assert.equal(fs.existsSync(outsideShortcut), true);
      await fsp.rm(maliciousManifestPath, { force: true });

      // 5e. Refusing unsafe --purge-data targets: both unrelated folder AND external my-ego-UserData!
      const unsafeDir = path.join(root, "unrelated-folder");
      await fsp.mkdir(unsafeDir, { recursive: true });
      for (const externalTarget of [unsafeDir, iso.userDataDir]) {
        const unsafePurge = await runCmd(
          path.join(unpackDir, "uninstall.cmd"),
          ["--purge-data", "--json"],
          { cwd: otherCwd, env: { ...iso.env, MY_EGO_USER_DATA_DIR: externalTarget } },
        );
        assert.equal(unsafePurge.code, 1, `Expected exit 1 for external purge ${externalTarget}: ${unsafePurge.stdout}`);
        const unsafeJson = JSON.parse(unsafePurge.stdout.trim());
        assert.equal(unsafeJson.ok, false);
        assert.equal(unsafeJson.dataRemoved, false);
        assert.equal(unsafeJson.dataPreservedReason, "external-user-data-dir");
        assert.ok(unsafeJson.errors.some((e) => e.includes("refuse-purge-external")));
        assert.equal(fs.existsSync(externalTarget), true);
      }

      // 5f. Refuse --purge-data when canonical UserData contains a junction/reparse point.
      const canonicalEnv = { ...iso.env };
      delete canonicalEnv.MY_EGO_USER_DATA_DIR;
      const victimDir = path.join(root, "junction-victim");
      await fsp.mkdir(victimDir, { recursive: true });
      await fsp.writeFile(path.join(victimDir, "keep.txt"), "do-not-delete", "utf8");
      const innerJunction = path.join(canonicalUserData, "linked-dir");
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encodePsCommand(
            `New-Item -ItemType Junction -Path '${escapePsSingleQuoted(innerJunction)}' -Target '${escapePsSingleQuoted(victimDir)}' | Out-Null`,
          ),
        ],
        { timeout: 10_000, windowsHide: true },
      );
      const juncInnerRes = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--purge-data", "--json"],
        { cwd: otherCwd, env: canonicalEnv },
      );
      assert.equal(juncInnerRes.code, 1, `Expected exit 1 for inner junction: ${juncInnerRes.stdout}`);
      const juncInnerJson = JSON.parse(juncInnerRes.stdout.trim());
      assert.equal(juncInnerJson.ok, false);
      assert.equal(juncInnerJson.dataRemoved, false);
      assert.equal(juncInnerJson.dataPreservedReason, "reparse-point-refused");
      assert.equal(fs.existsSync(path.join(victimDir, "keep.txt")), true);
      // Remove only the junction entry itself (non-recursive, never touches target).
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encodePsCommand(`[System.IO.Directory]::Delete('${escapePsSingleQuoted(innerJunction)}', $false)`),
        ],
        { timeout: 5000, windowsHide: true },
      );

      // 5g. Refuse --purge-data when canonical UserData itself is a junction.
      const backupCanonical = path.join(root, "canonical-backup");
      await fsp.rename(canonicalUserData, backupCanonical);
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encodePsCommand(
            `New-Item -ItemType Junction -Path '${escapePsSingleQuoted(canonicalUserData)}' -Target '${escapePsSingleQuoted(victimDir)}' | Out-Null`,
          ),
        ],
        { timeout: 10_000, windowsHide: true },
      );
      const juncRootRes = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--purge-data", "--json"],
        { cwd: otherCwd, env: canonicalEnv },
      );
      assert.equal(juncRootRes.code, 1, `Expected exit 1 for junction UserData: ${juncRootRes.stdout}`);
      const juncRootJson = JSON.parse(juncRootRes.stdout.trim());
      assert.equal(juncRootJson.ok, false);
      assert.equal(juncRootJson.dataRemoved, false);
      assert.equal(juncRootJson.dataPreservedReason, "reparse-point-refused");
      assert.equal(fs.existsSync(path.join(victimDir, "keep.txt")), true);
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encodePsCommand(`[System.IO.Directory]::Delete('${escapePsSingleQuoted(canonicalUserData)}', $false)`),
        ],
        { timeout: 5000, windowsHide: true },
      );
      await fsp.rename(backupCanonical, canonicalUserData);

      // 5h. Refuse --purge-data when lockfile is held exclusively (browser/data in use).
      const lockfilePath = path.join(canonicalUserData, "lockfile");
      await fsp.writeFile(lockfilePath, "locked", "utf8");
      const psLockChild = await new Promise((resolve, reject) => {
        const holdScript = `$fs = [System.IO.File]::Open('${escapePsSingleQuoted(lockfilePath)}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Write-Output 'LOCKED'; Start-Sleep -Seconds 15; $fs.Dispose()`;
        const child = spawn(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(holdScript)],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        child.stdout.once("data", () => resolve(child));
        child.once("error", reject);
      });
      try {
        const inUseRes = await runCmd(
          path.join(unpackDir, "uninstall.cmd"),
          ["--purge-data", "--json"],
          { cwd: otherCwd, env: canonicalEnv },
        );
        assert.equal(inUseRes.code, 1, `Expected exit 1 when lockfile in use: ${inUseRes.stdout}`);
        const inUseJson = JSON.parse(inUseRes.stdout.trim());
        assert.equal(inUseJson.ok, false);
        assert.equal(inUseJson.dataRemoved, false);
        assert.equal(inUseJson.dataPreservedReason, "browser-running-or-in-use");
        assert.equal(fs.existsSync(canonicalUserData), true);
      } finally {
        psLockChild.kill();
        await new Promise((r) => psLockChild.once("exit", r));
      }

      // 5i. Positive --purge-data removes ONLY exact canonical %LOCALAPPDATA%\my-ego\UserData.
      const purge = await runCmd(
        path.join(unpackDir, "uninstall.cmd"),
        ["--purge-data", "--json"],
        { cwd: otherCwd, env: canonicalEnv },
      );
      assert.equal(purge.code, 0, `Canonical purge failed: stdout=${purge.stdout} stderr=${purge.stderr}`);
      const purgeJson = JSON.parse(purge.stdout.trim());
      assert.equal(purgeJson.ok, true);
      assert.equal(purgeJson.dataRemoved, true);
      assert.equal(fs.existsSync(canonicalUserData), false);
      assert.equal(fs.existsSync(iso.userDataDir), true, "External UserData must still be untouched");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "onboard.mjs: installCliShims & installLauncherShortcuts produce portable Unicode-safe shims, .lnk, and manifest",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await createTempDir();
    const binDir = path.join(root, "bin (测试)");
    const shortcutDir = path.join(root, "桌面 (Desktop)");
    const fakeSdk = path.join(root, "vendor", "ego-browser", "dist", "out", "index.js");
    const fakeExe = path.join(root, "dist", "release", "chrome.exe");

    try {
      await fsp.mkdir(path.dirname(fakeSdk), { recursive: true });
      await fsp.mkdir(path.dirname(fakeExe), { recursive: true });
      await fsp.writeFile(fakeSdk, "export default 1;\n", "utf8");
      await fsp.writeFile(fakeExe, "exe", "utf8");

      const report = await installLauncherShortcuts({
        shortcutDir,
        binDir,
        sdkPath: fakeSdk,
        browserExe: fakeExe,
        iconLocation: fakeExe,
      });

      assert.equal(report.installed, true);
      assert.equal(report.shortcuts.length, 1);
      assert.ok(fs.existsSync(report.shortcuts[0]));
      assert.ok(report.manifestPath && fs.existsSync(report.manifestPath));

      const cliShimText = await fsp.readFile(path.join(binDir, "my-ego.cmd"), "utf8");
      assert.match(cliShimText, /chcp 65001 >nul/);
      assert.match(cliShimText, /MY_EGO_SDK_PATH/);
      assert.match(cliShimText, /MY_EGO_BROWSER_EXE/);
      const launchText = await fsp.readFile(path.join(binDir, "my-ego-launch.cmd"), "utf8");
      assert.match(launchText, /my-ego-cli\.mjs" window/);
      assert.match(launchText, /launch-my-ego\.mjs" %\*/);

      // Inspect created .lnk via UTF-16LE EncodedCommand so Unicode is lossless.
      const inspectScript = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        "$ws = New-Object -ComObject WScript.Shell;",
        `$s = $ws.CreateShortcut('${escapePsSingleQuoted(report.shortcuts[0])}');`,
        "@{ TargetPath = $s.TargetPath; Arguments = $s.Arguments; WindowStyle = $s.WindowStyle } | ConvertTo-Json -Compress",
      ].join(" ");
      const { stdout: lnkOut } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePsCommand(inspectScript)],
        { timeout: 10_000, windowsHide: true, encoding: "utf8" },
      );
      const lnk = JSON.parse(lnkOut.trim());
      assert.equal(path.resolve(lnk.TargetPath), path.resolve(path.join(binDir, "my-ego-launch.cmd")));
      assert.equal(lnk.WindowStyle, 7);

      const manifest = JSON.parse(await fsp.readFile(report.manifestPath, "utf8"));
      assert.equal(manifest.version, "0.3.0");
      assert.deepEqual(manifest.shortcuts, report.shortcuts);
      assert.equal(path.resolve(manifest.sdkPath), path.resolve(fakeSdk));

      // resolveBundledSdkPath honors MY_EGO_SDK_PATH when set.
      const prev = process.env.MY_EGO_SDK_PATH;
      try {
        process.env.MY_EGO_SDK_PATH = fakeSdk;
        assert.equal(resolveBundledSdkPath(), path.resolve(fakeSdk));
      } finally {
        if (prev === undefined) delete process.env.MY_EGO_SDK_PATH;
        else process.env.MY_EGO_SDK_PATH = prev;
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  },
);

test("onboard.mjs CLI --ui --dry-run --json redacts raw token and ?token= query param", async () => {
  const root = await createTempDir();
  try {
    const iso = makeIsolatedEnv(root);
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        path.join(REPO_ROOT, "runtime", "onboard.mjs"),
        "--ui",
        "--dry-run",
        "--json",
        "--target-user-data-dir",
        iso.userDataDir,
      ],
      { env: iso.env, timeout: 10_000, windowsHide: true },
    );
    const payload = JSON.parse(stdout.trim());
    assert.equal(payload.token, undefined);
    assert.equal(payload.tokenPresent, true);
    assert.equal(payload.hasToken, true);
    assert.match(payload.url, /token=%5BREDACTED%5D|token=\[REDACTED\]/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("onboard.mjs: opt-in --items/--set-default defaults and honest failed_offline cookie bridge without sendCdp", async () => {
  const root = await createTempDir();
  try {
    const iso = makeIsolatedEnv(root);
    const defaultParsed = parseOnboardArgs(["--non-interactive", "--browser", "chrome"]);
    assert.equal(defaultParsed.items, undefined);
    assert.equal(defaultParsed.setAsDefault, false);

    const optInParsed = parseOnboardArgs(["--items", "bookmarks,preferences", "--set-default"]);
    assert.deepEqual(optInParsed.items, ["bookmarks", "preferences"]);
    assert.equal(optInParsed.setAsDefault, true);

    const onboardRes = await runOnboarding({
      nonInteractive: true,
      targetUserDataDir: iso.userDataDir,
      discoverOptions: { localAppData: iso.localAppData },
      cookieBridge: true,
    });
    assert.ok(onboardRes.cookieBridge);
    try {
      const resp = await fetch(onboardRes.cookieBridge.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${onboardRes.cookieBridge.token}`,
        },
        body: JSON.stringify({
          cookies: [{ name: "sid", value: "x", domain: "example.com", path: "/" }],
        }),
      });
      const body = await resp.json();
      assert.equal(resp.status, 503);
      assert.equal(body.ok, false);
      assert.equal(body.result?.mode, "failed_offline");
      assert.equal(body.importedCount, 0);
      assert.equal(body.failedCount, 1);
    } finally {
      await onboardRes.cookieBridge.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("my_ego_cli_win.cc: wmain Unicode argv, version parity, <algorithm>, portable SDK lookup, no dev paths", async () => {
  const src = await fsp.readFile(CLI_CPP, "utf8");
  assert.match(src, /#include <algorithm>/);
  assert.match(src, /kMyEgoVersion\[\] = "0\.3\.0"/);
  assert.match(src, /int wmain\(int argc, wchar_t\*\* argv\)/);
  assert.match(src, /vendor\\\\ego-browser\\\\dist\\\\out\\\\index\.js/);
  assert.match(src, /--help/);
  assert.doesNotMatch(src, /G:\\\\chromium/);
  assert.doesNotMatch(src, /G:\\\\ego/);
});
