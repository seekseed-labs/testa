import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXPORT_SCRIPT = path.join(REPO_ROOT, "scripts", "export-source.ps1");
const EGO_LITE_ROOT = path.resolve(REPO_ROOT, "..", "ego-lite");
const BUNDLED_LICENSE = path.join(REPO_ROOT, "THIRD_PARTY", "ego-lite-LICENSE.txt");
const EGO_LITE_LICENSE = fs.existsSync(BUNDLED_LICENSE)
  ? BUNDLED_LICENSE : path.join(EGO_LITE_ROOT, "LICENSE");
const PIN_ARGS = fs.existsSync(path.join(EGO_LITE_ROOT, ".git")) ? ["-EgoLiteRoot", EGO_LITE_ROOT] : [];

const EXPECTED_PINS = {
  chromiumHead: "a259e88d3501a6d234a6757f4940f66f07d52db2",
  chromiumVersion: "161.0.8205.0",
  egoLiteCompatible: "f35c16543da6c8239d20b640a4b1288395e9dda2",
  egoLiteMain: "1d6c2e61c99f445f97c5ab1e91b47ee86f207ff9",
  egoLiteWinTestBranch: "fix/windows-unit-tests",
  egoLiteWinTestCommit: "9a74090053513ce5307a658e3bce12a9f67e9024",
  sdkBundleBytes: 927563,
  sdkBundleSha256:
    "8e045025fe3fe623ecb8621afa6a3f95e635486f79b436bf648edf40b97bb08e",
  licenseBytes: 1066,
  licenseSha256:
    "325b6f26ca9452fcfb81cc6f52e3889573a7c141e9d07ab35f678b7d95d48e52",
};

const REQUIRED_FIXTURE_FILES = [
  "LICENSE",
  "README.md",
  "docs/architecture.md",
  "docs/build-windows.md",
  "docs/ipc-protocol.md",
  "docs/privacy.md",
  "docs/third-party.md",
  "configs/args.dev-win32gb.gn",
  "configs/args.perf-win32gb.gn",
  "configs/args.release-win64gb.gn",
  "src/ego_native/BUILD.gn",
  "src/ego_native/ego_cdp_bridge.cc",
  "src/ego_native/ego_ipc_server_win.cc",
  "src/ego_native/ego_shell_host.cc",
  "src/ego_native/ipc_protocol.cc",
  "src/ego_native/ipc_protocol.h",
  "src/ego_native/my_ego_cli_win.cc",
  "patches/0001-chrome-browser-ego-host.patch",
  "patches/0002-chrome-permission-choosers.patch",
  "patches/0003-content-shell-and-ax-combiner.patch",
  "patches/0004-sandbox-and-branding.patch",
  "patches/chromium/README.md",
  "extensions/chrome-sync-bridge/README.md",
  "extensions/chrome-sync-bridge/manifest.json",
  "extensions/chrome-sync-bridge/popup.html",
  "extensions/chrome-sync-bridge/popup.js",
  "runtime/cli.mjs",
  "runtime/daemon.mjs",
  "runtime/ego-shim.mjs",
  "runtime/frame-pointer.mjs",
  "runtime/page-find.mjs",
  "runtime/launch-my-ego.mjs",
  "runtime/my-ego-cli.mjs",
  "runtime/phase7-reproduce.test.mjs",
  "runtime/phase7-source.test.mjs",
  "runtime/protocol.mjs",
  "runtime/tray-host.ps1",
  "scripts/build-native.ps1",
  "scripts/export-source.ps1",
  "scripts/package-portable.ps1",
  "bench/fixture-server.mjs",
];

function detectShell() {
  const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "1"], {
    encoding: "utf8",
  });
  return probe.status === 0 ? "pwsh" : "powershell.exe";
}

const SHELL = detectShell();

function runExport(args, shell = SHELL) {
  return spawnSync(
    shell,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      EXPORT_SCRIPT,
      ...args,
    ],
    { encoding: "utf8", windowsHide: true },
  );
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTempDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "my-ego-src-test-"));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function writeFileRel(root, rel, content = "ok\n") {
  const full = path.join(root, ...rel.split("/"));
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, content, "utf8");
}

const SYNTHETIC_MIT_LICENSE = `MIT License

Copyright (c) 2026 my-ego contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

async function createMinimalFixture(root) {
  for (const rel of REQUIRED_FIXTURE_FILES) {
    const content =
      rel === "LICENSE" ? SYNTHETIC_MIT_LICENSE : `// synthetic ${rel}\n`;
    await writeFileRel(root, rel, content);
  }
}

function inspectZipEntries(zipPath) {
  const ps = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead($env:MY_EGO_ARG0)
try {
  $list = @()
  foreach ($e in $z.Entries) {
    $ms = New-Object System.IO.MemoryStream
    $s = $e.Open()
    try { $s.CopyTo($ms); $bytes = $ms.ToArray() } finally { $s.Dispose(); $ms.Dispose() }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $h = ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
    $list += [ordered]@{
      name = $e.FullName
      size = $bytes.Length
      sha256 = $h
      ts = $e.LastWriteTime.DateTime.ToString('yyyy-MM-ddTHH:mm:ss')
      attr = $e.ExternalAttributes
    }
  }
  $list | ConvertTo-Json -Compress -Depth 4
} finally {
  $z.Dispose()
}
`;
  const res = spawnSync(SHELL, ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MY_EGO_ARG0: zipPath },
  });
  assert.equal(res.status, 0, `inspectZipEntries failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function readZipEntryText(zipPath, entryName) {
  const ps = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [System.IO.Compression.ZipFile]::OpenRead($env:MY_EGO_ARG0)
try {
  $e = $z.GetEntry($env:MY_EGO_ARG1)
  if ($null -eq $e) { throw "missing entry" }
  $ms = New-Object System.IO.MemoryStream
  $s = $e.Open()
  try { $s.CopyTo($ms); $bytes = $ms.ToArray() } finally { $s.Dispose(); $ms.Dispose() }
  [System.Text.Encoding]::UTF8.GetString($bytes)
} finally {
  $z.Dispose()
}
`;
  const res = spawnSync(SHELL, ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MY_EGO_ARG0: zipPath, MY_EGO_ARG1: entryName },
  });
  assert.equal(res.status, 0, `readZipEntryText failed: ${res.stderr}`);
  return res.stdout;
}

function mutateZip(srcZip, dstZip, psBody) {
  const ps = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
Copy-Item -LiteralPath $env:MY_EGO_ARG0 -Destination $env:MY_EGO_ARG1 -Force
$z = [System.IO.Compression.ZipFile]::Open($env:MY_EGO_ARG1, [System.IO.Compression.ZipArchiveMode]::Update)
try {
  ${psBody}
} finally {
  $z.Dispose()
}
`;
  const res = spawnSync(SHELL, ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, MY_EGO_ARG0: srcZip, MY_EGO_ARG1: dstZip },
  });
  assert.equal(res.status, 0, `mutateZip failed: ${res.stderr}`);
}

function assertNoDevLeaks(text, label) {
  const driveRe = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/;
  const userHomeRe = /[\\/]+(Users|home)[\\/]+[^\\/\s"']+/;
  assert.ok(!driveRe.test(text), `drive path leaked in ${label}`);
  assert.ok(!userHomeRe.test(text), `home path leaked in ${label}`);
  assert.ok(!/babe-sync-release/i.test(text), `babe script leaked in ${label}`);
  assert.ok(!/notes[\\/]+phase7/i.test(text), `notes path leaked in ${label}`);
  const user = (process.env.USERNAME || process.env.USER || "").trim();
  const host = (os.hostname() || "").trim();
  const generic = new Set([
    "user",
    "users",
    "root",
    "admin",
    "administrator",
    "system",
    "runner",
    "build",
    "app",
    "ego",
    "bin",
    "win",
    "test",
    "node",
    "default",
    "local",
    "host",
    "localhost",
  ]);
  for (const tok of [user, host]) {
    if (tok.length >= 3 && !generic.has(tok.toLowerCase())) {
      const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])`, "i");
      assert.ok(!re.test(text), `identity token leaked in ${label}`);
    }
  }
}

test("deterministic exports produce byte-identical ZIP, manifest, and sidecars", async () => {
  await withTempDir(async (tmp) => {
    const srcRoot = path.join(tmp, "fixture");
    const out1 = path.join(tmp, "out1", "source.zip");
    const out2 = path.join(tmp, "out2", "source.zip");
    await createMinimalFixture(srcRoot);

    const r1 = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      out1,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Json",
    ]);
    assert.equal(r1.status, 0, `export 1 failed: ${r1.stderr}\n${r1.stdout}`);
    const j1 = JSON.parse(r1.stdout);

    // Beat ZIP's 2-second DOS timestamp resolution.
    await sleep(2200);

    await fsp.mkdir(path.join(srcRoot, "THIRD_PARTY"), {recursive: true});
    const original = await fsp.readFile(EGO_LITE_LICENSE, "utf8");
    const otherEol = original.includes("\r\n") ? original.replaceAll("\r\n","\n") : original.replaceAll("\n","\r\n");
    await fsp.writeFile(path.join(srcRoot, "THIRD_PARTY", "ego-lite-LICENSE.txt"), otherEol);
    const r2 = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      out2,
      "-Json",
    ]);
    assert.equal(r2.status, 0, `export 2 failed: ${r2.stderr}\n${r2.stdout}`);
    const j2 = JSON.parse(r2.stdout);

    const zipBytes1 = await fsp.readFile(out1);
    const zipBytes2 = await fsp.readFile(out2);
    assert.equal(sha256(zipBytes1), sha256(zipBytes2));
    assert.ok(zipBytes1.equals(zipBytes2), "ZIP bytes must be identical");
    assert.equal(j1.archiveSha256, j2.archiveSha256);
    assert.equal(j1.manifestSha256, j2.manifestSha256);
    assert.equal(j1.contentTreeSha256, j2.contentTreeSha256);

    const m1 = await fsp.readFile(`${out1}.manifest.json`);
    const m2 = await fsp.readFile(`${out2}.manifest.json`);
    assert.ok(m1.equals(m2), "manifest sidecars must be byte-identical");
    assert.equal(sha256(m1), j1.manifestSha256);

    const shaSidecar = await fsp.readFile(`${out1}.sha256`, "utf8");
    assert.equal(shaSidecar, `${j1.archiveSha256}  source.zip\n`);
    assertNoDevLeaks(shaSidecar, ".sha256 sidecar");

    const entries = inspectZipEntries(out1);
    const names = entries.map((e) => e.name);
    const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(names, sorted, "archive entries must be Ordinal-sorted");

    for (const e of entries) {
      assert.equal(e.ts, "2026-01-01T00:00:00");
      assert.equal(e.name.includes("\\"), false);
      assert.equal(e.name.endsWith("/"), false);
    }

    const manifestText = readZipEntryText(out1, "manifest.json");
    const pinsText = readZipEntryText(out1, "UPSTREAM_PINS.json");
    const sumsText = readZipEntryText(out1, "SHA256SUMS");
    assertNoDevLeaks(manifestText, "manifest.json");
    assertNoDevLeaks(pinsText, "UPSTREAM_PINS.json");
    assertNoDevLeaks(sumsText, "SHA256SUMS");

    const manifest = JSON.parse(manifestText);
    const pins = JSON.parse(pinsText);
    assert.equal(manifest.licenseStatus.myEgo, "MIT");
    assert.equal(manifest.licenseStatus.myEgoLicensePath, "LICENSE");
    assert.equal(manifest.licenseStatus.upstreamEgoLite, "MIT");
    assert.equal(pins.licenseStatus.myEgo, "MIT");
    assert.equal(pins.licenseStatus.myEgoLicensePath, "LICENSE");
    assert.equal(
      manifest.upstreamPins.chromium.head,
      EXPECTED_PINS.chromiumHead,
    );
    assert.equal(
      manifest.upstreamPins.egoLite.upstreamCompatibleCommit,
      EXPECTED_PINS.egoLiteCompatible,
    );
    assert.equal(
      manifest.upstreamPins.egoLite.windowsUnitTestsCommit,
      EXPECTED_PINS.egoLiteWinTestCommit,
    );
    assert.equal(
      manifest.upstreamPins.egoLite.sdkBundleSha256,
      EXPECTED_PINS.sdkBundleSha256,
    );

    const byName = new Map(entries.map((e) => [e.name, e]));
    for (const f of manifest.files) {
      const actual = byName.get(f.path);
      assert.ok(actual, `manifest file missing from ZIP: ${f.path}`);
      assert.equal(actual.size, f.size);
      assert.equal(actual.sha256, f.sha256);
    }
    const myEgoLicEntry = byName.get("LICENSE");
    assert.ok(myEgoLicEntry);
    const myEgoLicText = readZipEntryText(out1, "LICENSE");
    assert.match(myEgoLicText, /^MIT License\r?$/m);
    assert.match(myEgoLicText, /Copyright \(c\) 2026 my-ego contributors/);
    assert.equal(byName.has("bench/live.mjs"), false);
    assert.equal(byName.has("bench/rounds.mjs"), false);
    const licEntry = byName.get("THIRD_PARTY/ego-lite-LICENSE.txt");
    assert.ok(licEntry);
    assert.equal(licEntry.size, EXPECTED_PINS.licenseBytes);
    assert.equal(licEntry.sha256, EXPECTED_PINS.licenseSha256);

    const verify = runExport(["-VerifyArchive", out1, "-Json"]);
    assert.equal(verify.status, 0, `verify failed: ${verify.stderr}`);
    const vj = JSON.parse(verify.stdout);
    assert.equal(vj.ok, true);
    assert.equal(vj.archiveSha256, j1.archiveSha256);
  });
});

test("-Check mode on synthetic workspace writes zero files and excludes forbidden items", async () => {
  await withTempDir(async (tmp) => {
    const srcRoot = path.join(tmp, "fixture");
    const outZip = path.join(tmp, "never-created.zip");
    await createMinimalFixture(srcRoot);

    const forbidden = [
      ".git/HEAD",
      "out/chrome.exe",
      "dist/old.zip",
      "node_modules/pkg/index.js",
      "notes/phase7/private.md",
      "bench/results/run.log",
      "bench/run-ego-baseline.mjs",
      "scripts/babe-sync-release.mjs",
      "scripts/ab-ego-vs-myego.mjs",
      "scripts/doctor.ps1",
      "scripts/env.ps1",
      "scripts/extra-helper.mjs",
      "runtime/cache/x.txt",
      "runtime/stray.exe",
      "runtime/stray.pdb",
      "runtime/dump.dmp",
      "src/ego_native/artifact.obj",
      "docs/internal-notes.md",
    ];
    for (const rel of forbidden) {
      await writeFileRel(srcRoot, rel, "excluded\n");
    }

    const chk = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      outZip,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
      "-Json",
    ]);
    assert.equal(chk.status, 0, `check failed: ${chk.stderr}`);
    assert.equal(fs.existsSync(outZip), false, "-Check must not write ZIP");
    const cj = JSON.parse(chk.stdout);
    assert.equal(cj.ok, true);
    assert.equal(cj.mode, "check");
    assert.ok(cj.excludedCounts.forbiddenDir >= 5);
    assert.ok(cj.excludedCounts.binaryOrArtifact >= 4);
    assert.ok(cj.excludedCounts.unlistedScript >= 5);
    assert.ok(cj.excludedCounts.unlistedBench >= 1);
    assert.ok(cj.excludedCounts.unlistedDoc >= 1);

    const exp = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      outZip,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-NoSidecars",
      "-Json",
    ]);
    assert.equal(exp.status, 0, `export failed: ${exp.stderr}`);
    assert.equal(fs.existsSync(`${outZip}.manifest.json`), false);
    assert.equal(fs.existsSync(`${outZip}.sha256`), false);

    const names = new Set(inspectZipEntries(outZip).map((e) => e.name));
    for (const rel of forbidden) {
      assert.equal(names.has(rel), false, `forbidden entry leaked: ${rel}`);
    }
  });
});

test("rejects missing required file, fake secrets, junction escape, bad license, and bad output dir", async () => {
  await withTempDir(async (tmp) => {
    // 1. Missing required allowlisted file
    const missingRoot = path.join(tmp, "missing");
    await createMinimalFixture(missingRoot);
    await fsp.unlink(path.join(missingRoot, "configs", "args.perf-win32gb.gn"));
    const rMissing = runExport([
      "-SourceRoot",
      missingRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rMissing.status, 0);
    assert.match(rMissing.stderr, /args\.perf-win32gb\.gn/);

    // 2. Fake secret filename inside allowlisted dir
    const secretFileRoot = path.join(tmp, "secret-file");
    await createMinimalFixture(secretFileRoot);
    await writeFileRel(secretFileRoot, "runtime/.env", "FOO=bar\n");
    const rSecFile = runExport([
      "-SourceRoot",
      secretFileRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rSecFile.status, 0);
    assert.match(rSecFile.stderr, /Secret\/credential filename/);

    // 3. Fake secret content (assembled dynamically so this test stays clean)
    const secretBodyRoot = path.join(tmp, "secret-body");
    await createMinimalFixture(secretBodyRoot);
    const fakeHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    await writeFileRel(
      secretBodyRoot,
      "runtime/helper.mjs",
      `export const k = "${fakeHeader}";\n`,
    );
    const rSecBody = runExport([
      "-SourceRoot",
      secretBodyRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rSecBody.status, 0);
    assert.match(rSecBody.stderr, /private_key_pem/);

    // 4. Junction escape inside allowlisted dir
    const outsideDir = path.join(tmp, "outside");
    await writeFileRel(outsideDir, "escape.mjs", "export const x = 1;\n");
    const junctionRoot = path.join(tmp, "junction");
    await createMinimalFixture(junctionRoot);
    const jLink = path.join(junctionRoot, "runtime", "escaped_link");
    const mk = spawnSync(
      SHELL,
      [
        "-NoProfile",
        "-Command",
        "New-Item -ItemType Junction -Path $env:MY_EGO_ARG0 -Target $env:MY_EGO_ARG1 | Out-Null",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, MY_EGO_ARG0: jLink, MY_EGO_ARG1: outsideDir },
      },
    );
    assert.equal(mk.status, 0, `junction setup failed: ${mk.stderr}`);
    try {
      const rJunc = runExport([
        "-SourceRoot",
        junctionRoot,
        "-UpstreamLicensePath",
        EGO_LITE_LICENSE,
        "-Check",
      ]);
      assert.notEqual(rJunc.status, 0);
      assert.match(rJunc.stderr, /Reparse point/);
    } finally {
      fs.rmSync(jLink, { recursive: true, force: true });
    }

    // 5. Upstream license mismatch
    const badLic = path.join(tmp, "bad-LICENSE");
    await fsp.writeFile(badLic, "not the upstream license\n", "utf8");
    const okRoot = path.join(tmp, "ok");
    await createMinimalFixture(okRoot);
    const rBadLic = runExport([
      "-SourceRoot",
      okRoot,
      "-UpstreamLicensePath",
      badLic,
      "-Check",
    ]);
    assert.notEqual(rBadLic.status, 0);
    assert.match(rBadLic.stderr, /LICENSE pin mismatch/);

    // 6. Refuse writing OutputZip inside allowlisted source dir
    const rBadOut = runExport([
      "-SourceRoot",
      okRoot,
      "-OutputZip",
      path.join(okRoot, "runtime", "out.zip"),
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
    ]);
    assert.notEqual(rBadOut.status, 0);
    assert.match(rBadOut.stderr, /allowlisted source directory/);

    // 7. Missing mandatory LICENSE file
    const noLicRoot = path.join(tmp, "no-license");
    await createMinimalFixture(noLicRoot);
    await fsp.unlink(path.join(noLicRoot, "LICENSE"));
    const rNoLic = runExport([
      "-SourceRoot",
      noLicRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rNoLic.status, 0);
    assert.match(rNoLic.stderr, /LICENSE/);

    // 8. Invalid non-MIT LICENSE text
    const badMyEgoLicRoot = path.join(tmp, "bad-my-ego-license");
    await createMinimalFixture(badMyEgoLicRoot);
    await writeFileRel(badMyEgoLicRoot, "LICENSE", "not mit\n");
    const rBadMyEgoLic = runExport([
      "-SourceRoot",
      badMyEgoLicRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rBadMyEgoLic.status, 0);
    assert.match(rBadMyEgoLic.stderr, /MIT License/);

    // 9. Wrong copyright attribution in root LICENSE (e.g., upstream CitroLabs)
    const wrongOwnerRoot = path.join(tmp, "wrong-owner-license");
    await createMinimalFixture(wrongOwnerRoot);
    await fsp.copyFile(EGO_LITE_LICENSE, path.join(wrongOwnerRoot, "LICENSE"));
    const rWrongOwner = runExport([
      "-SourceRoot",
      wrongOwnerRoot,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-Check",
    ]);
    assert.notEqual(rWrongOwner.status, 0);
    assert.match(rWrongOwner.stderr, /my-ego contributors/);
  });
});

test("optional bench/live.mjs is included when present and not required when absent", async () => {
  await withTempDir(async (tmp) => {
    const srcRoot = path.join(tmp, "fixture");
    const outZip = path.join(tmp, "with-live.zip");
    await createMinimalFixture(srcRoot);
    await writeFileRel(
      srcRoot,
      "bench/live.mjs",
      "// optional live benchmark\n",
    );
    await writeFileRel(srcRoot, "bench/rounds.mjs", "// multi-round benchmark\n");
    await writeFileRel(srcRoot, "bench/rounds.test.mjs", "// multi-round checks\n");

    const exp = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      outZip,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-NoSidecars",
      "-Json",
    ]);
    assert.equal(exp.status, 0, `export with bench/live.mjs failed: ${exp.stderr}`);

    const names = new Set(inspectZipEntries(outZip).map((e) => e.name));
    assert.equal(names.has("bench/live.mjs"), true);
    assert.equal(names.has("bench/rounds.mjs"), true);
    assert.equal(names.has("bench/rounds.test.mjs"), true);

    const verify = runExport(["-VerifyArchive", outZip, "-Json"]);
    assert.equal(verify.status, 0, `verify with bench/live.mjs failed: ${verify.stderr}`);
    assert.equal(JSON.parse(verify.stdout).ok, true);
  });
});

test("-VerifyArchive rejects tampered hashes, dev-path leaks, forbidden files, and traversal entries", async () => {
  await withTempDir(async (tmp) => {
    const srcRoot = path.join(tmp, "fixture");
    const cleanZip = path.join(tmp, "clean.zip");
    await createMinimalFixture(srcRoot);

    const exp = runExport([
      "-SourceRoot",
      srcRoot,
      "-OutputZip",
      cleanZip,
      "-UpstreamLicensePath",
      EGO_LITE_LICENSE,
      "-NoSidecars",
    ]);
    assert.equal(exp.status, 0, `export failed: ${exp.stderr}`);

    // 1. Tampered file content -> SHA256 mismatch
    const badHashZip = path.join(tmp, "bad-hash.zip");
    mutateZip(
      cleanZip,
      badHashZip,
      `
      $e = $z.GetEntry('README.md')
      $e.Delete()
      $ne = $z.CreateEntry('README.md')
      $s = $ne.Open()
      $b = [System.Text.Encoding]::UTF8.GetBytes("tampered\\n")
      $s.Write($b, 0, $b.Length)
      $s.Dispose()
      `,
    );
    const rHash = runExport(["-VerifyArchive", badHashZip]);
    assert.notEqual(rHash.status, 0);
    assert.match(rHash.stderr, /SHA256 mismatch|Size mismatch/);

    // 2. Dev path leak inside manifest.json
    const leakZip = path.join(tmp, "leak.zip");
    const fakeDevPath = ["C:", "\\\\Users\\\\", "alice\\\\secret"].join("");
    mutateZip(
      cleanZip,
      leakZip,
      `
      $e = $z.GetEntry('manifest.json')
      $sr = New-Object System.IO.StreamReader($e.Open())
      $txt = $sr.ReadToEnd(); $sr.Dispose(); $e.Delete()
      $txt = $txt.Replace('"my-ego"', '"${fakeDevPath}"')
      $ne = $z.CreateEntry('manifest.json')
      $b = [System.Text.Encoding]::UTF8.GetBytes($txt)
      $s = $ne.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      `,
    );
    const rLeak = runExport(["-VerifyArchive", leakZip]);
    assert.notEqual(rLeak.status, 0);
    assert.match(rLeak.stderr, /Developer (drive|home directory) path leaked/);

    // 3. Forbidden script injected
    const babeZip = path.join(tmp, "babe.zip");
    mutateZip(
      cleanZip,
      babeZip,
      `
      $ne = $z.CreateEntry('scripts/babe-sync-release.mjs')
      $b = [System.Text.Encoding]::UTF8.GetBytes("// bad\\n")
      $s = $ne.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      `,
    );
    const rBabe = runExport(["-VerifyArchive", babeZip]);
    assert.notEqual(rBabe.status, 0);
    assert.match(rBabe.stderr, /Forbidden|non-allowlisted/);

    // 4. Traversal entry injected
    const travZip = path.join(tmp, "trav.zip");
    mutateZip(
      cleanZip,
      travZip,
      `
      $ne = $z.CreateEntry('../escape.txt')
      $b = [System.Text.Encoding]::UTF8.GetBytes("bad\\n")
      $s = $ne.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      `,
    );
    const rTrav = runExport(["-VerifyArchive", travZip]);
    assert.notEqual(rTrav.status, 0);
    assert.match(rTrav.stderr, /traversal/);

    // 5. manifest.json licenseStatus.myEgo reverted to UNDECIDED
    const undecidedManifestZip = path.join(tmp, "undecided-manifest.zip");
    mutateZip(
      cleanZip,
      undecidedManifestZip,
      `
      $e = $z.GetEntry('manifest.json')
      $sr = New-Object System.IO.StreamReader($e.Open())
      $txt = $sr.ReadToEnd(); $sr.Dispose(); $e.Delete()
      $txt = $txt.Replace('"myEgo": "MIT"', '"myEgo": "UNDECIDED"')
      $ne = $z.CreateEntry('manifest.json')
      $b = [System.Text.Encoding]::UTF8.GetBytes($txt)
      $s = $ne.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      `,
    );
    const rUndecManifest = runExport(["-VerifyArchive", undecidedManifestZip]);
    assert.notEqual(rUndecManifest.status, 0);
    assert.match(rUndecManifest.stderr, /licenseStatus\.myEgo/);

    // 6. UPSTREAM_PINS.json licenseStatus.myEgo reverted to UNDECIDED
    const undecidedPinsZip = path.join(tmp, "undecided-pins.zip");
    mutateZip(
      cleanZip,
      undecidedPinsZip,
      `
      $e = $z.GetEntry('UPSTREAM_PINS.json')
      $sr = New-Object System.IO.StreamReader($e.Open())
      $txt = $sr.ReadToEnd(); $sr.Dispose(); $e.Delete()
      $txt = $txt.Replace('"myEgo": "MIT"', '"myEgo": "UNDECIDED"')
      $ne = $z.CreateEntry('UPSTREAM_PINS.json')
      $b = [System.Text.Encoding]::UTF8.GetBytes($txt)
      $s = $ne.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      `,
    );
    const rUndecPins = runExport(["-VerifyArchive", undecidedPinsZip]);
    assert.notEqual(rUndecPins.status, 0);
    assert.match(rUndecPins.stderr, /UPSTREAM_PINS\.json licenseStatus\.myEgo/);

    // 7. Mandatory LICENSE removed from archive
    const missingLicZip = path.join(tmp, "missing-lic.zip");
    mutateZip(
      cleanZip,
      missingLicZip,
      `
      $e = $z.GetEntry('LICENSE')
      $e.Delete()
      `,
    );
    const rMissingLic = runExport(["-VerifyArchive", missingLicZip]);
    assert.notEqual(rMissingLic.status, 0);
    assert.match(rMissingLic.stderr, /LICENSE/);
  });
});

test("real workspace -Check, export, and -VerifyArchive pass read-only with pin verification", async () => {
  await withTempDir(async (tmp) => {
    const chk = runExport([
      "-SourceRoot",
      REPO_ROOT,
      ...PIN_ARGS,
      "-Check",
      "-Json",
    ]);
    assert.equal(
      chk.status,
      0,
      `real workspace -Check failed: ${chk.stderr}\n${chk.stdout}`,
    );
    const cj = JSON.parse(chk.stdout);
    assert.equal(cj.ok, true);
    assert.equal(cj.licenseStatus.myEgo, "MIT");
    assert.equal(cj.licenseStatus.myEgoLicensePath, "LICENSE");
    assert.equal(cj.licenseStatus.upstreamEgoLite, "MIT");
    assert.equal(cj.upstreamPins.chromium.head, EXPECTED_PINS.chromiumHead);
    assert.equal(
      cj.upstreamPins.egoLite.upstreamCompatibleCommit,
      EXPECTED_PINS.egoLiteCompatible,
    );
    assert.equal(
      cj.upstreamPins.egoLite.windowsUnitTestsCommit,
      EXPECTED_PINS.egoLiteWinTestCommit,
    );
    assert.equal(
      cj.upstreamPins.egoLite.sdkBundleSha256,
      EXPECTED_PINS.sdkBundleSha256,
    );

    const outZip = path.join(tmp, "my-ego-source.zip");
    const exp = runExport([
      "-SourceRoot",
      REPO_ROOT,
      ...PIN_ARGS,
      "-OutputZip",
      outZip,
      "-Json",
    ]);
    assert.equal(exp.status, 0, `real export failed: ${exp.stderr}`);
    const ej = JSON.parse(exp.stdout);

    const verify = runExport(["-VerifyArchive", outZip, "-Json"]);
    assert.equal(verify.status, 0, `real verify failed: ${verify.stderr}`);
    const vj = JSON.parse(verify.stdout);
    assert.equal(vj.archiveSha256, ej.archiveSha256);
    assert.equal(vj.manifestSha256, ej.manifestSha256);

    const entries = inspectZipEntries(outZip);
    const names = new Set(entries.map((e) => e.name));
    assert.equal(names.has("scripts/babe-sync-release.mjs"), false);
    assert.equal(names.has("scripts/ab-ego-vs-myego.mjs"), false);
    assert.equal(names.has("scripts/doctor.ps1"), false);
    assert.equal(names.has("scripts/env.ps1"), false);
    assert.equal(names.has("LICENSE"), true);
    const realLicText = readZipEntryText(outZip, "LICENSE");
    assert.match(realLicText, /^MIT License\r?$/m);
    assert.match(realLicText, /Copyright \(c\) 2026 my-ego contributors/);
    assert.equal(names.has("bench/fixture-server.mjs"), true);
    for (const entry of ["runtime/frame-pointer.mjs", "runtime/page-find.mjs", "runtime/daemon-worker.mjs", "runtime/phase7-actions.test.mjs",
      "skills/my-ego/SKILL.md", "skills/my-ego/agents/openai.yaml", "docs/upstream-notices.md",
      "bench/rounds.mjs", "bench/live.mjs", "scripts/run-official-e2e.mjs"]) {
      assert.ok(names.has(entry), "Missing distributed source: " + entry);
    }
    assert.equal(names.has("scripts/export-source.ps1"), true);
    assert.equal(names.has("scripts/build-native.ps1"), true);
    assert.equal(names.has("runtime/phase7-source.test.mjs"), true);
    for (const n of names) {
      assert.ok(!n.startsWith(".git/"), `unexpected .git entry: ${n}`);
      assert.ok(!n.startsWith("out/"), `unexpected out entry: ${n}`);
      assert.ok(!n.startsWith("dist/"), `unexpected dist entry: ${n}`);
      assert.ok(!n.startsWith("notes/"), `unexpected notes entry: ${n}`);
      assert.ok(
        !n.startsWith("bench/results/"),
        `unexpected bench/results entry: ${n}`,
      );
      assert.ok(
        !n.includes("node_modules/"),
        `unexpected node_modules entry: ${n}`,
      );
    }

    assertNoDevLeaks(readZipEntryText(outZip, "manifest.json"), "manifest.json");
    assertNoDevLeaks(
      readZipEntryText(outZip, "UPSTREAM_PINS.json"),
      "UPSTREAM_PINS.json",
    );
    assertNoDevLeaks(readZipEntryText(outZip, "SHA256SUMS"), "SHA256SUMS");
  });
});
