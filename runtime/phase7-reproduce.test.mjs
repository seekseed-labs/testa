import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'build-native.ps1');
const REAL_CHROMIUM_SRC = process.env.MY_EGO_CHROMIUM_SRC || '';
const PINNED_CHROMIUM_REV = 'a259e88d3501a6d234a6757f4940f66f07d52db2';

function makeTempRoot(prefix = 'my-ego-repro-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeLinkSafely(p) {
  try {
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(p);
    } else if (stat.isDirectory()) {
      // On Windows, junctions can report isDirectory() depending on Node version;
      // rmdir via fs.rmdirSync removes a junction without traversing its target.
      const res = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `$i = Get-Item -LiteralPath '${p.replace(/'/g, "''")}' -Force; if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($i.FullName) }`
      ], { encoding: 'utf8' });
      void res;
    }
  } catch {
    // ignore missing path
  }
}

function cleanupTempRoot(tempRoot, knownJunctions = []) {
  for (const j of knownJunctions) {
    removeLinkSafely(j);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function runBuildNative(args) {
  const res = spawnSync('pwsh', [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT_PATH,
    ...args,
  ], { encoding: 'utf8' });
  let json = null;
  if (args.includes('-Json')) {
    const out = (res.stdout || '').trim();
    if (out.startsWith('{')) {
      json = JSON.parse(out);
    }
  }
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json,
  };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createSyntheticFixture(tempRoot) {
  const chromium = path.join(tempRoot, 'chromium', 'src');
  const repo = path.join(tempRoot, 'repo');
  const egoNativeSrc = path.join(repo, 'src', 'ego_native');
  const patchesDir = path.join(repo, 'patches');
  const configsDir = path.join(repo, 'configs');

  fs.mkdirSync(chromium, { recursive: true });
  fs.mkdirSync(egoNativeSrc, { recursive: true });
  fs.mkdirSync(patchesDir, { recursive: true });
  fs.mkdirSync(configsDir, { recursive: true });

  // Minimal ego_native sources
  writeFile(path.join(egoNativeSrc, 'BUILD.gn'), '# synthetic BUILD.gn\n');
  writeFile(path.join(egoNativeSrc, 'my_ego_cli_win.cc'), 'int main() { return 0; }\n');
  writeFile(path.join(egoNativeSrc, 'ipc_protocol.cc'), '// ipc protocol\n');
  writeFile(path.join(egoNativeSrc, 'standalone_m1_server.cc'), '// smoke server\n');
  writeFile(path.join(egoNativeSrc, 'ego_ipc_server_win.cc'), '// ipc server\n');

  // Minimal configs
  writeFile(path.join(configsDir, 'args.perf-win32gb.gn'), 'is_component_build = true\n');
  writeFile(path.join(configsDir, 'args.release-win64gb.gn'), 'is_component_build = false\n');

  // Initialize tiny synthetic git repo
  runGit(chromium, ['init']);
  runGit(chromium, ['config', 'user.email', 'test@example.invalid']);
  runGit(chromium, ['config', 'user.name', 'Test User']);
  writeFile(path.join(chromium, 'hello.txt'), 'line 1\nline 2\nline 3\n');
  writeFile(path.join(chromium, 'chrome', 'VERSION'), 'MAJOR=161\nMINOR=0\nBUILD=8205\nPATCH=0\n');
  runGit(chromium, ['add', '.']);
  runGit(chromium, ['commit', '-m', 'base']);
  const head = runGit(chromium, ['rev-parse', 'HEAD']);

  // Generate a clean numbered patch without leaving repo dirty
  writeFile(path.join(chromium, 'hello.txt'), 'line 1\nline 2 patched\nline 3\n');
  const diff = execFileSync('git', ['-C', chromium, 'diff', '--full-index', 'HEAD'], { encoding: 'utf8' });
  writeFile(path.join(patchesDir, '0001-synthetic-hook.patch'), diff);
  runGit(chromium, ['checkout', '--', 'hello.txt']);

  return { chromium, repo, egoNativeSrc, patchesDir, configsDir, head };
}

test('build-native.ps1 contains no hardcoded G: or D: paths', () => {
  const src = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.equal(/\b[GD]:[\\/]/i.test(src), false, 'Found hardcoded G: or D: path in build-native.ps1');
});

test('strict input path validation rejects invalid paths and flags', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  // Missing ChromiumSrc
  let res = runBuildNative(['-ChromiumSrc', path.join(tempRoot, 'does-not-exist'), '-Check']);
  assert.notEqual(res.status, 0);

  // Directory without .git
  const noGit = path.join(tempRoot, 'no-git');
  fs.mkdirSync(noGit, { recursive: true });
  res = runBuildNative(['-ChromiumSrc', noGit, '-RepoRoot', fx.repo, '-Check']);
  assert.notEqual(res.status, 0);

  // Empty PatchesDir
  const emptyPatches = path.join(tempRoot, 'empty-patches');
  fs.mkdirSync(emptyPatches, { recursive: true });
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-PatchesDir', emptyPatches,
    '-ExpectedRevision', fx.head,
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  // Invalid -Jobs
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Jobs', '0',
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  // -Stage without -StagingDir
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Stage',
  ]);
  assert.notEqual(res.status, 0);

  // -StagingDir equal to BuildDir or inside BuildDir
  const buildDir = path.join(fx.chromium, 'out', 'perf');
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', buildDir,
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', path.join(buildDir, 'sub'),
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  // -StagingDir equal to ChromiumSrc
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', fx.chromium,
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  // Non-existent explicit VcvarsPath / GnExe
  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-VcvarsPath', path.join(tempRoot, 'missing-vcvars.bat'),
    '-Check',
  ]);
  assert.notEqual(res.status, 0);

  res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-GnExe', path.join(tempRoot, 'missing-gn.exe'),
    '-Check',
  ]);
  assert.notEqual(res.status, 0);
});

test('dry-run check on clean repo detects applicable patch without mutation and refuses -Build without -Apply', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  // Default mode (no switches) is dry-run check
  const res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Json',
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.dryRun, true);
  assert.equal(res.json.mode, 'check');
  assert.equal(res.json.revision.ok, true);
  assert.equal(res.json.revision.chromeVersion, '161.0.8205.0');
  assert.equal(res.json.egoNative.status, 'missing');
  assert.equal(res.json.patches[0].status, 'applicable');
  assert.equal(res.json.patches[0].forwardOk, true);
  assert.equal(fs.existsSync(path.join(fx.chromium, 'ego_native')), false);
  assert.equal(runGit(fx.chromium, ['status', '--porcelain']), '');

  // -Apply + -DryRun: DryRun wins, zero mutation
  const dryWins = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-DryRun',
    '-Json',
  ]);
  assert.equal(dryWins.status, 0, dryWins.stderr || dryWins.stdout);
  assert.equal(dryWins.json.dryRun, true);
  assert.equal(fs.existsSync(path.join(fx.chromium, 'ego_native')), false);
  assert.equal(runGit(fx.chromium, ['status', '--porcelain']), '');

  // -Build without -Apply refuses to mutate unpatched checkout
  const refuseBuild = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Build',
    '-Json',
  ]);
  assert.equal(refuseBuild.status, 1);
  assert.equal(refuseBuild.json.ok, false);
  assert.match(refuseBuild.json.errors.join(' '), /requires setup/i);
  assert.equal(fs.existsSync(path.join(fx.chromium, 'ego_native')), false);
  assert.equal(runGit(fx.chromium, ['status', '--porcelain']), '');
});

test('revision mismatch fails unless -SkipRevisionCheck is passed', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  const wrongRev = '0000000000000000000000000000000000000000';
  const fail = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', wrongRev,
    '-Check',
    '-Json',
  ]);
  assert.equal(fail.status, 1);
  assert.equal(fail.json.revision.ok, false);
  assert.equal(fail.json.revision.match, false);

  const skip = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', wrongRev,
    '-SkipRevisionCheck',
    '-Check',
    '-Json',
  ]);
  assert.equal(skip.status, 0, skip.stderr || skip.stdout);
  assert.equal(skip.json.revision.skipped, true);
  assert.equal(skip.json.revision.ok, true);
});

test('opt-in -Apply creates junction, applies patch, and subsequent dirty dry-run leaves repo unchanged', (t) => {
  const tempRoot = makeTempRoot();
  const junctions = [];
  t.after(() => cleanupTempRoot(tempRoot, junctions));
  const fx = createSyntheticFixture(tempRoot);
  const egoNativeDst = path.join(fx.chromium, 'ego_native');
  junctions.push(egoNativeDst);

  // Add a pre-existing untracked file that must never be deleted
  const keepFile = path.join(fx.chromium, 'keep-me.txt');
  writeFile(keepFile, 'preserve this file\n');

  const applyRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-EgoNativeMode', 'junction',
    '-Json',
  ]);
  assert.equal(applyRes.status, 0, applyRes.stderr || applyRes.stdout);
  assert.equal(applyRes.json.ok, true);
  assert.equal(applyRes.json.dryRun, false);
  assert.equal(applyRes.json.egoNative.status, 'junction_ok');
  assert.equal(applyRes.json.patches[0].status, 'applied');
  assert.equal(applyRes.json.patches[0].appliedNow, true);
  assert.equal(fs.readFileSync(keepFile, 'utf8'), 'preserve this file\n');

  const statusBefore = runGit(fx.chromium, ['status', '--porcelain']);
  const checkRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Check',
    '-Json',
  ]);
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);
  assert.equal(checkRes.json.ok, true);
  assert.equal(checkRes.json.egoNative.status, 'junction_ok');
  assert.equal(checkRes.json.patches[0].status, 'already_applied');
  assert.equal(checkRes.json.patches[0].reverseOk, true);
  assert.equal(runGit(fx.chromium, ['status', '--porcelain']), statusBefore);

  // Idempotent re-apply
  const reApply = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-Json',
  ]);
  assert.equal(reApply.status, 0, reApply.stderr || reApply.stdout);
  assert.equal(reApply.json.patches[0].status, 'already_applied');
  assert.equal(reApply.json.patches[0].appliedNow, false);

  // Requesting copy mode on existing junction fails without removing junction
  const modeMismatch = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-EgoNativeMode', 'copy',
    '-Json',
  ]);
  assert.equal(modeMismatch.status, 1);
  assert.equal(modeMismatch.json.egoNative.status, 'junction_unexpected');
  assert.equal(fs.existsSync(path.join(fx.egoNativeSrc, 'my_ego_cli_win.cc')), true);
});

test('opt-in -MutateCheckout copy mode verifies SHA-256 and refuses to overwrite mismatched/extra files', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  const res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-MutateCheckout',
    '-EgoNativeMode', 'copy',
    '-Json',
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.json.egoNative.status, 'copy_ok');
  assert.equal(res.json.patches[0].status, 'applied');

  // Extra file must trigger failure and remain untouched
  const extraFile = path.join(fx.chromium, 'ego_native', 'user_extra.txt');
  writeFile(extraFile, 'do not delete\n');
  const extraCheck = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-EgoNativeMode', 'copy',
    '-Json',
  ]);
  assert.equal(extraCheck.status, 1);
  assert.equal(extraCheck.json.egoNative.status, 'copy_extra_files');
  assert.equal(fs.readFileSync(extraFile, 'utf8'), 'do not delete\n');

  fs.unlinkSync(extraFile);
  // Content mismatch must trigger failure and remain untouched
  const targetCc = path.join(fx.chromium, 'ego_native', 'my_ego_cli_win.cc');
  writeFile(targetCc, '// modified locally\n');
  const mismatch = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Check',
    '-EgoNativeMode', 'copy',
    '-Json',
  ]);
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.json.egoNative.status, 'copy_mismatch');
  assert.equal(fs.readFileSync(targetCc, 'utf8'), '// modified locally\n');
});

test('conflicting patch fails and leaves checkout unmodified', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  writeFile(path.join(fx.chromium, 'hello.txt'), 'line 1\nconflicting edit\nline 3\n');
  const res = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-Json',
  ]);
  assert.equal(res.status, 1);
  assert.equal(res.json.patches[0].status, 'conflict');
  assert.equal(fs.existsSync(path.join(fx.chromium, 'ego_native')), false);
  assert.equal(fs.readFileSync(path.join(fx.chromium, 'hello.txt'), 'utf8'), 'line 1\nconflicting edit\nline 3\n');
});

test('VS toolchain selection and dry-run plans for perf and release configs', (t) => {
  const tempRoot = makeTempRoot();
  t.after(() => cleanupTempRoot(tempRoot));
  const fx = createSyntheticFixture(tempRoot);

  // Synthetic VS install dir with vcvars64.bat
  const vsDir = path.join(tempRoot, 'vs-install');
  const vcvars64 = path.join(vsDir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  const vcvarsAll = path.join(vsDir, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
  writeFile(vcvars64, '@echo off\r\n');
  writeFile(vcvarsAll, '@echo off\r\n');

  // Synthetic depot_tools dir
  const depotDir = path.join(tempRoot, 'depot_tools');
  writeFile(path.join(depotDir, 'gn.bat'), '@echo off\r\n');
  writeFile(path.join(depotDir, 'autoninja.bat'), '@echo off\r\n');

  // Synthetic vswhere stub
  const vswhereCmd = path.join(tempRoot, 'vswhere-stub.cmd');
  writeFile(vswhereCmd, `@echo off\r\nif "%*"=="" exit /b 0\r\necho ${vsDir}\r\n`);

  // 1. Explicit VsInstallDir + perf + depot_tools
  const perfRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Config', 'perf',
    '-VsInstallDir', vsDir,
    '-DepotToolsDir', depotDir,
    '-Jobs', '4',
    '-Check',
    '-Json',
  ]);
  assert.equal(perfRes.status, 0, perfRes.stderr || perfRes.stdout);
  assert.equal(perfRes.json.toolchain.status, 'ready');
  assert.equal(perfRes.json.toolchain.source, 'explicit-install-dir');
  assert.equal(perfRes.json.toolchain.vcvarsPath, vcvars64);
  assert.equal(perfRes.json.toolchain.vcvarsArgs, '');
  assert.match(perfRes.json.plan.buildDir, /out\\perf$/i);
  assert.match(perfRes.json.plan.argsTemplate, /args\.perf-win32gb\.gn$/i);
  assert.match(perfRes.json.plan.gnGenCommand, /gn\.bat/i);
  assert.match(perfRes.json.plan.ninjaBuildCommand, /autoninja\.bat.*-j 4 chrome/i);
  assert.match(perfRes.json.plan.cliBuildCommand, /\/std:c\+\+20.*my_ego_cli_win\.cc/i);
  assert.equal(perfRes.json.plan.smokeExe, null);

  // 2. Explicit VcvarsPath (vcvarsall.bat -> x64) + release + BuildSmokeServer
  const relRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Config', 'release',
    '-VcvarsPath', vcvarsAll,
    '-BuildSmokeServer',
    '-Check',
    '-Json',
  ]);
  assert.equal(relRes.status, 0, relRes.stderr || relRes.stdout);
  assert.equal(relRes.json.toolchain.source, 'explicit-vcvars');
  assert.equal(relRes.json.toolchain.vcvarsArgs, 'x64');
  assert.equal(relRes.json.toolchain.installDir.toLowerCase(), vsDir.toLowerCase());
  assert.match(relRes.json.plan.buildDir, /out\\ego-release$/i);
  assert.match(relRes.json.plan.argsTemplate, /args\.release-win64gb\.gn$/i);
  assert.match(relRes.json.plan.cliBuildCommand, /vcvarsall\.bat" x64/i);
  assert.match(relRes.json.plan.cliBuildCommand, /standalone_m1_server\.cc/i);
  assert.match(relRes.json.plan.smokeExe, /m1_pipe_server\.exe$/i);

  // 3. VsWhereExe stub
  const vswRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-VsWhereExe', vswhereCmd,
    '-Check',
    '-Json',
  ]);
  assert.equal(vswRes.status, 0, vswRes.stderr || vswRes.stdout);
  assert.equal(vswRes.json.toolchain.source, 'vswhere');
  assert.equal(vswRes.json.toolchain.vcvarsPath, vcvars64);
});

test('staging filters build clutter to match package-portable.ps1 -ReleaseDir expectations', (t) => {
  const tempRoot = makeTempRoot();
  const junctions = [];
  t.after(() => cleanupTempRoot(tempRoot, junctions));
  const fx = createSyntheticFixture(tempRoot);
  junctions.push(path.join(fx.chromium, 'ego_native'));

  // Prepare checkout via -Apply so -Stage proceeds without needing mutation
  const applied = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-Apply',
    '-Json',
  ]);
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);

  const buildDir = path.join(fx.chromium, 'out', 'perf');
  const stageDir = path.join(tempRoot, 'staged-release');

  // Required + valid runtime artifacts
  writeFile(path.join(buildDir, 'chrome.exe'), 'chrome-bin');
  writeFile(path.join(buildDir, 'chrome.dll'), 'chrome-dll');
  writeFile(path.join(buildDir, 'icudtl.dat'), 'icu-data');
  writeFile(path.join(buildDir, 'chrome_proxy.exe'), 'proxy');
  writeFile(path.join(buildDir, 'v8_context_snapshot.bin'), 'v8snap');
  writeFile(path.join(buildDir, 'resources.pak'), 'res');
  writeFile(path.join(buildDir, '161.0.8205.0.manifest'), '<assembly/>');
  writeFile(path.join(buildDir, 'locales', 'en-US.pak'), 'locale');
  writeFile(path.join(buildDir, 'resources', 'helper.pak'), 'helper');

  // Build clutter / host tools / private files that MUST be excluded
  writeFile(path.join(buildDir, 'chrome.pdb'), 'pdb');
  writeFile(path.join(buildDir, 'chrome.dll.lib'), 'lib');
  writeFile(path.join(buildDir, 'args.gn'), 'args');
  writeFile(path.join(buildDir, 'build.ninja'), 'ninja');
  writeFile(path.join(buildDir, 'flatc.exe'), 'host-tool');
  writeFile(path.join(buildDir, 'symsrv.dll'), 'sym');
  writeFile(path.join(buildDir, 'msdia140.dll'), 'dia');
  writeFile(path.join(buildDir, 'VkICD_mock_icd.dll'), 'mock');
  writeFile(path.join(buildDir, 'VkLayer_khronos_validation.dll'), 'debug');
  writeFile(path.join(buildDir, 'angledata', 'VkICD_mock_icd.json'), 'mock');
  writeFile(path.join(buildDir, 'Dictionaries', 'test.bdic'), 'download');
  writeFile(path.join(buildDir, 'locales', 'en-US.pak.info'), 'build map');
  writeFile(path.join(buildDir, 'package.json'), '{}');
  writeFile(path.join(buildDir, 'gn_logs.txt'), 'logs');
  writeFile(path.join(buildDir, 'cookies'), 'secret');
  writeFile(path.join(buildDir, '.env'), 'TOKEN=1');
  writeFile(path.join(buildDir, 'obj', 'x.obj'), 'obj');
  writeFile(path.join(buildDir, 'gen', 'y.cc'), 'gen');
  writeFile(path.join(buildDir, 'locales', 'bad.pdb'), 'bad');

  // Dry-run staging check must NOT create stageDir
  const dryStage = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', stageDir,
    '-Check',
    '-Json',
  ]);
  assert.equal(dryStage.status, 0, dryStage.stderr || dryStage.stdout);
  assert.equal(dryStage.json.staging.ok, true);
  assert.equal(dryStage.json.staging.executed, false);
  assert.ok(dryStage.json.staging.excludedCount > 0);
  assert.equal(fs.existsSync(stageDir), false);

  // Pre-existing unrelated marker in stageDir must survive -Stage
  writeFile(path.join(stageDir, 'keep-stage-marker.txt'), 'stay');
  const stageRes = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', stageDir,
    '-Stage',
    '-Json',
  ]);
  assert.equal(stageRes.status, 0, stageRes.stderr || stageRes.stdout);
  assert.equal(stageRes.json.staging.executed, true);
  assert.equal(stageRes.json.staging.ok, true);

  for (const rel of [
    'chrome.exe',
    'chrome.dll',
    'icudtl.dat',
    'chrome_proxy.exe',
    'v8_context_snapshot.bin',
    'resources.pak',
    '161.0.8205.0.manifest',
    path.join('locales', 'en-US.pak'),
    path.join('resources', 'helper.pak'),
    'keep-stage-marker.txt',
  ]) {
    assert.equal(fs.existsSync(path.join(stageDir, rel)), true, `Expected staged file missing: ${rel}`);
  }

  for (const forbidden of [
    'chrome.pdb',
    'chrome.dll.lib',
    'args.gn',
    'build.ninja',
    'flatc.exe',
    'symsrv.dll',
    'msdia140.dll',
    'VkICD_mock_icd.dll',
    'VkLayer_khronos_validation.dll',
    'angledata',
    'Dictionaries',
    path.join('locales','en-US.pak.info'),
    'package.json',
    'gn_logs.txt',
    'cookies',
    '.env',
    'obj',
    'gen',
    path.join('locales', 'bad.pdb'),
  ]) {
    assert.equal(fs.existsSync(path.join(stageDir, forbidden)), false, `Forbidden artifact leaked into stageDir: ${forbidden}`);
  }

  // A stale directory link must fail before any staged copy is made.
  const linkedStage = path.join(tempRoot, 'stage-with-link');
  const unrelated = path.join(tempRoot, 'unrelated');
  fs.mkdirSync(linkedStage);
  fs.mkdirSync(unrelated);
  fs.symlinkSync(unrelated, path.join(linkedStage, 'locales'), 'junction');
  const viaLink = runBuildNative([
    '-ChromiumSrc', fx.chromium, '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head, '-StagingDir', linkedStage, '-Stage', '-Json',
  ]);
  assert.notEqual(viaLink.status, 0);
  assert.equal(fs.existsSync(path.join(linkedStage, 'chrome.exe')), false);
  assert.deepEqual(fs.readdirSync(unrelated), []);

  // Missing required item causes -Stage to fail
  fs.unlinkSync(path.join(buildDir, 'chrome.dll'));
  const missingStage = runBuildNative([
    '-ChromiumSrc', fx.chromium,
    '-RepoRoot', fx.repo,
    '-ExpectedRevision', fx.head,
    '-StagingDir', path.join(tempRoot, 'stage-missing'),
    '-Stage',
    '-Json',
  ]);
  assert.equal(missingStage.status, 1);
  assert.ok(missingStage.json.errors.some((e) => /chrome\.dll/i.test(e)));
});

test(
  'read-only check on configured MY_EGO_CHROMIUM_SRC leaves git status byte-identical',
  {
    skip: !REAL_CHROMIUM_SRC
      ? 'Set MY_EGO_CHROMIUM_SRC to run the real Chromium checkout read-only check'
      : !fs.existsSync(REAL_CHROMIUM_SRC)
        ? 'MY_EGO_CHROMIUM_SRC directory does not exist'
        : false,
  },
  () => {
  const before = runGit(REAL_CHROMIUM_SRC, ['status', '--porcelain']);
  const res = runBuildNative([
    '-ChromiumSrc', REAL_CHROMIUM_SRC,
    '-Config', 'perf',
    '-Check',
    '-Json',
  ]);
  const after = runGit(REAL_CHROMIUM_SRC, ['status', '--porcelain']);
  assert.equal(after, before, 'Real Chromium git status changed during read-only check!');
  assert.ok(res.json, `Expected JSON output, got stdout=${res.stdout} stderr=${res.stderr}`);
  assert.equal(res.json.dryRun, true);
  assert.equal(res.json.revision.actual, PINNED_CHROMIUM_REV);
  assert.equal(res.json.revision.chromeVersion, '161.0.8205.0');
  assert.equal(res.json.revision.ok, true);
  assert.equal(res.json.egoNative.status, 'junction_ok');
  assert.equal(res.json.patches.length, 4);
  const conflictCount = res.json.patches.filter((p) => p.status === 'conflict').length;
  for (const p of res.json.patches) {
    assert.ok(['already_applied', 'conflict'].includes(p.status), `Unexpected patch status for ${p.name}: ${p.status}`);
  }
  assert.equal(res.json.ok, conflictCount === 0);
  assert.equal(res.status, conflictCount === 0 ? 0 : 1);
  },
);
