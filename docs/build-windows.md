# Windows 可复现构建与验证指南

本文档描述在 Windows 10/11 x64 上基于固定 Chromium 提交复现 `my-ego` 原生构建、运行时 staging、便携包打包以及独立源码包导出的完整流程。所有脚本均支持显式传入路径参数，不要求特定盘符布局。

## 1. 环境前提与固定引用

- **操作系统**：Windows 10/11 x64
- **PowerShell**：Windows PowerShell 5.1 或更高版本
- **Node.js**：建议 `22+`（上游 `ego-browser` SDK 声明 `engines.node >=22`）；最低版本检查要求 `20.11.0+`（依赖 `import.meta.dirname`）
- **预拉取的 Chromium 源码**：`<chromium>/src` 需检出至固定提交：
  - Commit：`a259e88d3501a6d234a6757f4940f66f07d52db2`
  - `chrome/VERSION`：`161.0.8205.0`
- **构建工具**：
  - `depot_tools`（提供 `gclient`、`gn`、`autoninja`）
  - Visual Studio 2022 C++ 工具链（可通过 `vswhere.exe` 自动探测，或显式指定安装目录 / `vcvars64.bat`）

### 从上游提交构建 SDK

在 `my-ego` 的父目录执行以下步骤，将 SDK 放在旁边的 `ego-lite` 中。使用 Node.js 22 或更新版本。完整检出包含构建脚本读取的 `skills/ego-browser`。安装依赖需要访问 npm 或预先填充的本地缓存。

```powershell
git clone https://github.com/citrolabs/ego-lite.git ego-lite
git -C ego-lite checkout --detach f35c16543da6c8239d20b640a4b1288395e9dda2
if ($LASTEXITCODE) { throw "Check the pinned revision" }
Push-Location -LiteralPath .\ego-lite\package\ego-browser
try {
  npm.cmd ci --ignore-scripts --no-fund --no-audit
  if ($LASTEXITCODE) { throw "Dependency installation failed" }
  npm.cmd run build
  if ($LASTEXITCODE) { throw "SDK build failed" }
  $hash = (Get-FileHash -LiteralPath .\dist\out\index.js -Algorithm SHA256).Hash
  if ($hash -ne "8e045025fe3fe623ecb8621afa6a3f95e635486f79b436bf648edf40b97bb08e") { throw "Unexpected SDK digest" }
} finally {
  Pop-Location
}
Set-Location -LiteralPath .\my-ego
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/export-source.ps1 -Check -EgoLiteRoot ..\ego-lite -Json
```

传入 `-EgoLiteRoot` 时，源码导出器校验实际检出提交、SDK 产物和许可证。上游固定提交和只改 Windows 测试的本地提交均可使用。许可证支持经过校验的 Git 原文及 Windows CRLF 副本，打包时统一为 Git 原文。已解压的源码包可直接校验和重新导出，不依赖相邻仓库。

## 2. 补丁清单

`patches/` 目录下共 4 个编号补丁，覆盖 23 个上游文件（21 个已追踪修改 + 2 个新增文件）。

| 补丁文件 | 文件数 | 作用范围 |
| --- | ---: | --- |
| `0001-chrome-browser-ego-host.patch` | 6 | `chrome/browser/BUILD.gn`、`chrome_browser_main.cc`、`ego_chrome_extra_parts.{h,cc}`、`confirm_infobar_creation_allowlist.h`、`profile_error_dialog.cc` |
| `0002-chrome-permission-choosers.patch` | 10 | `bluetooth`、`hid`、`serial`、`usb`、`media/webrtc` 权限与选择器挂钩 |
| `0003-content-shell-and-ax-combiner.patch` | 4 | `content/shell/BUILD.gn`、`shell_browser_main_parts.cc`、`ui/accessibility/ax_tree_combiner.cc`、Blink 的 `ax_object.cc` |
| `0004-sandbox-and-branding.patch` | 3 | `user_agent_utils.cc`（品牌 `MyEgo`）、`network_change_notifier_win.cc`（network LPAC 跳过 COM cost notifier）、`sandbox/policy/features.cc`（非 component build 默认启用 `kNetworkServiceSandbox`） |

`src/ego_native/` 不在补丁内，而是通过目录 junction（或经校验的复制）挂载到 `<chromium>/src/ego_native`。

## 3. 原生构建入口：`scripts/build-native.ps1`

`scripts/build-native.ps1` 是可复现构建与检查的统一入口，内部**不包含任何硬编码盘符默认值**，并**永不执行 `git reset` / `git clean` 或删除外部检出中的既有文件**。

### 3.1 参数与模式

| 类别 | 参数 | 说明 / 默认值 |
| --- | --- | --- |
| 必需 | `-ChromiumSrc <path>` | 预拉取的 Chromium `src` 目录 |
| 路径配置 | `-RepoRoot <path>` | `my-ego` 根目录（默认脚本父目录） |
| 路径配置 | `-PatchesDir <path>` | 补丁目录 |
| 路径配置 | `-EgoNativeSrc <path>` | `src/ego_native` 源目录 |
| 路径配置 | `-BuildDir <path>` | GN 输出目录（覆盖配置默认路径） |
| 路径配置 | `-StagingDir <path>` | 干净运行时 staging 目录（供 `package-portable.ps1 -ReleaseDir` 使用） |
| 路径配置 | `-CliOutDir <path>` | `my-ego.exe`（及可选冒烟服务端）输出目录 |
| 工具链 | `-DepotToolsDir <path>` | `depot_tools` 目录 |
| 工具链 | `-GnExe <path>` / `-NinjaExe <path>` | 显式覆盖 `gn` / `ninja` 可执行文件 |
| 工具链 | `-VsInstallDir <path>` / `-VsWhereExe <path>` / `-VcvarsPath <path>` | Visual Studio 2022 工具链选择 |
| 选项 | `-ExpectedRevision <sha>` | 默认 `a259e88d3501a6d234a6757f4940f66f07d52db2` |
| 选项 | `-Config <perf\|release>` | 默认 `perf` |
| 选项 | `-Jobs <int>` | 并行度，默认 `8` |
| 选项 | `-EgoNativeMode <auto\|junction\|copy>` | 挂载方式，默认 `auto` |
| 选项 | `-SkipRevisionCheck` | 跳过提交哈希校验 |
| 选项 | `-BuildSmokeServer` | 同时编译 `standalone_m1_server.cc` 冒烟服务端 |
| 运行模式 | `-Check` / `-DryRun` | **默认只读模式**；优先级高于任何写操作开关 |
| 运行模式 | `-Apply` / `-MutateCheckout` | 显式 opt-in：创建/校验 `ego_native` 挂载并执行 `git apply` |
| 运行模式 | `-Build` | 显式 opt-in：真实调用 `gn` / `ninja` 与 MSVC `cl.exe` |
| 运行模式 | `-Stage` | 显式 opt-in：将干净运行时文件复制到 `-StagingDir` |
| 输出 | `-Json` | 输出结构化 JSON（含 `ok`、`mode`、`revision`、`egoNative`、`patches`、`toolchain`、`config`、`plan`、`staging`、`errors`） |

### 3.2 只读检查（不修改检出）

对已打补丁的脏检出或新拉取的干净检出均可安全执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 `
  -ChromiumSrc <chromium>\src `
  -Config perf `
  -Check `
  -Json
```

检查内容包括：
1. Chromium `HEAD` 是否匹配 `-ExpectedRevision`。
2. 4 个编号补丁是否可干净正向应用（`git apply --check`）或已按预期应用（`git apply --reverse --check`）。
3. `<chromium>/src/ego_native` 是否指向预期的 junction 目标或已处于校验一致的复制状态。
4. 工具链（`depot_tools` / `gn` / `ninja` / VS 2022）探测结果与构建/CLI 编译命令计划。

### 3.3 干净检出挂载与打补丁（显式 opt-in）

仅在确认目标为干净且匹配固定提交的 Chromium 检出时执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 `
  -ChromiumSrc <chromium>\src `
  -EgoNativeMode auto `
  -Apply `
  -Json
```

- 在未传 `-Apply` / `-MutateCheckout` 时，脚本拒绝向外部 Chromium 检出写入任何内容。
- `-EgoNativeMode junction` 创建目录联接；`copy` 执行带校验的文件复制；`auto` 优先沿用或选择合适方式。

### 3.4 构建配置与执行

| `-Config` | 对应 GN 配置 | 默认输出目录 | 关键参数摘要 |
| --- | --- | --- | --- |
| `perf` | `configs/args.perf-win32gb.gn` | `out\perf` | `is_component_build = true`、`is_debug = false`、`dcheck_always_on = false`、`symbol_level = 0`、`concurrent_links = 1`、`use_lld = true`、`proprietary_codecs = true`、`ffmpeg_branding = "Chrome"` |
| `release` | `configs/args.release-win64gb.gn` | `out\ego-release` | `is_component_build = false`、`is_official_build = true`、`symbol_level = 0`、`use_thin_lto = true`、`chrome_pgo_phase = 0`、`proprietary_codecs = true`、`ffmpeg_branding = "Chrome"`、`enable_widevine = true`。不包含 CDM 二进制。 |

> 另提供开发调试配置 `configs/args.dev-win32gb.gn`（`is_component_build = true`、`dcheck_always_on = true`、`concurrent_links = 1`、`symbol_level = 0`），适用于 32GB 内存主机带 DCHECK 开发。

执行构建与运行时 staging（同时构建 Chromium 与 `my-ego.exe`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 `
  -ChromiumSrc <chromium>\src `
  -DepotToolsDir <depot_tools> `
  -VsInstallDir <vs-install> `
  -Config release `
  -Jobs 12 `
  -Build `
  -Stage `
  -StagingDir <staging>\release `
  -CliOutDir <my-ego>\out `
  -Json
```

> 建议在至少 64 GB 内存的主机上使用这份开启 ThinLTO 的配置。32 GB 主机可先用 `perf` 做开发验证。它是组件构建，网络服务沙箱默认关闭，因此无法用它验证静态版的四项沙箱检查。请勿降低测试门槛或添加 `--no-sandbox`。

## 4. 便携包打包：`scripts/package-portable.ps1`

`package-portable.ps1` 接收 `-ReleaseDir`（通常为上一步的 `-StagingDir`），生成包含运行时、扩展、`my-ego.exe`、文档及可选 SDK / Node.js 的独立便携 ZIP。

### 4.1 `-ReleaseDir` 契约

- **必需存在**：`chrome.exe`、`chrome.dll`、`icudtl.dat`、`locales/`
- **必须排除**：
  - 调试与构建后缀：`.pdb`、`.obj`、`.lib`、`.ninja`、`.exp`、`.ilk`、`.rsp`、`.d`、`.stamp`、`.tlog`、`.lastbuildstate`、`.pyc` 及 `.ninja_deps` / `.ninja_log`
  - 构建期主机工具：`flatc.exe`、`gen-regexp-special-case.exe`、`generate-version-header.exe`、`generate_colors_info.exe`、`llvm-tblgen.exe`、`make_top_domain_list_variables.exe`、`mksnapshot.exe`、`nasm.exe`、`proto_extras_plugin.exe`、`protoc.exe`、`protoc-gen-js.exe`、`protozero_descriptor_diff.exe`、`protozero_plugin.exe`、`root_store_tool.exe`、`signer_set_tool.exe`、`symsrv.dll`、`msdia140.dll` 等
  - 非运行时文本：`*.pak.info`、`gn_logs.txt`、`indexer_ts_files.txt`、`mobileprovisions.filelist`、`static-roots.txt`、`package.json`
  - 测试和运行时下载内容包括 `VkICD_mock_icd.dll`、`VkLayer_khronos_validation.dll`、`angledata` 验证层清单和首次运行后可能出现的 `Dictionaries` 字典目录。
  - 私有/用户数据目录与文件：`.git`、`node_modules`、`__pycache__`、`UserData`、`Cookies`、`Login Data`、`Web Data`、`History`、`Local State`、`.env*`、`daemon-*.json`、`daemon-*.lock`、`startup-*.lock`
  - 运行时测试产物：`runtime/*.test.mjs`、`runtime/*.spec.mjs`、`runtime/mock-browser-server.mjs`

### 4.2 检查与打包命令

```powershell
# 只读校验
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-portable.ps1 `
  -ReleaseDir <staging>\release `
  -SdkOutDir <ego-lite>\package\ego-browser\dist\out `
  -SdkLicensePath <ego-lite>\LICENSE `
  -Check `
  -Json

# 正式打包（如需捆绑 Node.js，同时传入 -NodeExe 与 -NodeLicensePath）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-portable.ps1 `
  -ReleaseDir <staging>\release `
  -SdkOutDir <ego-lite>\package\ego-browser\dist\out `
  -SdkLicensePath <ego-lite>\LICENSE `
  -OutputZip <out-dir>\my-ego-win64-portable.zip `
  -Json
```

打包参数还包括 `-SourceRoot`、`-DryRun`、`-SkipSdkBundle`。生成包内的 `install.cmd` 会对 `dist\release` 授予 `*S-1-15-2-2:(OI)(CI)(RX)` 与 `*S-1-15-2-1:(OI)(CI)(RX)` 权限，以便 Windows NetworkService 沙箱正常启动。

## 5. 确定性源码包导出：`scripts/export-source.ps1`

`export-source.ps1` 按严格白名单导出不含二进制、缓存、私钥与私人记录的独立源码 ZIP，并生成确定性清单与哈希。

### 5.1 参数列表

```text
scripts/export-source.ps1
  [-SourceRoot <dir>]
  [-OutputZip <path>]            # 默认 <SourceRoot>\dist\my-ego-source.zip
  [-ManifestOut <path>]
  [-UpstreamLicensePath <file>]
  [-EgoLiteRoot <dir>]
  [-ChromiumSrc <dir>]
  [-VerifyArchive <zip>]
  [-Check]
  [-Json]
  [-NoSidecars]
```

### 5.2 常用命令

```powershell
# 只读校验白名单、路径 containment、敏感内容/开发路径泄露与上游引用一致性
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/export-source.ps1 -Check -Json

# 导出可复现 ZIP 及侧车 .manifest.json / .sha256
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/export-source.ps1 `
  -OutputZip <out-dir>\my-ego-source.zip `
  -Json

# 校验既有归档文件完整性
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/export-source.ps1 `
  -VerifyArchive <out-dir>\my-ego-source.zip `
  -Check `
  -Json
```

### 5.3 确定性与卫生约束

解压源码包后可以直接运行包内的 `scripts/export-source.ps1 -OutputZip <新路径> -Json`。脚本使用随包提供的 `THIRD_PARTY/ego-lite-LICENSE.txt`，校验原始长度和哈希。使用同一 PowerShell 与 .NET 版本重新导出时可比较归档 SHA-256。可单独运行 `node --test runtime/phase7-source.test.mjs bench/rounds.test.mjs` 验证导出和合成测试工具。重建浏览器仍需要固定版本的 Chromium 源码和完整 Windows 工具链。编译、集成测试 SDK 时还要准备相邻的 ego-lite 检出及其依赖。

- 条目按 Ordinal 顺序排序、归一化为相对 POSIX 路径。
- 固定 ZIP 条目时间戳 `2026-01-01T00:00:00Z`、权限 `0644`、LF 行尾、UTF-8 无 BOM。
- 归档包含自研代码的 MIT 许可 `LICENSE`、`UPSTREAM_PINS.json`、上游的 `THIRD_PARTY/ego-lite-LICENSE.txt`、`SHA256SUMS` 和 `manifest.json`。清单中的 `licenseStatus.myEgo` 为 `MIT`。
- 严格白名单外一律排除（含 `.git`、`out`、`dist`、`node_modules`、`notes`、`bench/results`、二进制、日志、未列明脚本及个人自动化辅助脚本）。
- 若存在必需文件缺失、符号链接/junction 越界、`..` 遍历、秘密/凭据模式、清单中出现开发机路径/用户名/主机名，或上游引用/许可证哈希不一致，脚本直接报错退出。

## 6. 本地离线测试（无需启动浏览器）

```powershell
node --test runtime/phase7-reproduce.test.mjs runtime/phase7-source.test.mjs runtime/integration.test.mjs
```

- `runtime/phase7-reproduce.test.mjs`：在临时合成 git 仓库中验证补丁正向/反向检查、`ego_native` 挂载校验、拒绝未授权写入、工具链选择与 staging 布局。
- `runtime/phase7-source.test.mjs`：验证两次导出字节级确定性、`-Check` 模式、越界与敏感文件拦截、清单 SHA-256 校验与禁止内容排除。
- `runtime/integration.test.mjs`：使用 `runtime/mock-browser-server.mjs` 通过真实 Named Pipe 测试分帧、参数校验与 SDK 端到端调用。

### 验证真实浏览器

编译后可用 `node scripts/run-official-e2e.mjs` 运行相邻 `ego-lite` 仓库的真实浏览器测试。要测解压的便携包，将 `MY_EGO_E2E_ROOT` 设为该包根目录。用 `MY_EGO_CHROME_EXE` 指定开发版浏览器路径。测试会创建窗口并使用系统剪贴板，建议使用独立的 Windows 测试会话。该套件验证本地 my-ego 与上游 SDK 的兼容性，另行对比官方浏览器时需要独立的实验设计。

## 7. 辅助脚本与遗留脚本说明

`scripts/` 中以下脚本不在 `build-native.ps1` 依赖链上，其中冒烟编译与补丁导出脚本已完成可移植化：

- `scripts/build-cpp-smoke.ps1`：无硬编码路径。支持 `-VcvarsPath`（显式指定 `vcvars64.bat` / `vcvarsall.bat`）、`-VsInstallDir`、`-VsWhereExe` 与 `-Check`，未传参时按 `VSINSTALLDIR` / `VCINSTALLDIR` 环境变量及 `vswhere.exe` 自动探测。
- `scripts/export-chromium-patches.ps1`：无硬编码路径。按 `-ChromiumSrc` > `MY_EGO_CHROMIUM_SRC` > `<repo-grandparent>/chromium/src` 顺序解析 Chromium 源码目录，支持 `-PatchesDir`。仅接受 4 个既定补丁分组（含 Blink `ax_object.cc`），遇到未识别改动路径时直接拒绝且不改动既有补丁；导出时先写入临时目录并完成 `git apply --reverse --check` 校验后，才替换旧的编号补丁文件。
- `scripts/env.ps1`、`scripts/doctor.ps1`：仍为面向本地开发环境的遗留辅助脚本，新环境请优先使用 `scripts/build-native.ps1` 与 `scripts/export-source.ps1`。
