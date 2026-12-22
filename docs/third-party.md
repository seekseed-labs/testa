# 第三方组件归属与上游固定引用

## 1. `my-ego` 自有代码许可证与声明

`my-ego` 是一个面向未修改上游 `ego-browser` SDK 兼容性的独立实现。

- **`my-ego` 自有部分许可证**：**MIT License**（`Copyright (c) 2026 my-ego contributors`），完整文本见仓库根目录 `LICENSE`。
- **适用范围**：上述 MIT 许可**仅适用于** `my-ego` 原创/自有代码、脚本、文档与配置。上游及第三方组件（包括 Chromium、`ego-lite` / `ego-browser` SDK 及其依赖、可选捆绑的 Node.js 等）的著作权与许可证仍归各自作者所有，不受 `my-ego` 根目录 `LICENSE` 变更或覆盖。
- **非法律意见**：本文件仅基于仓库与上游清单做只读事实记录，不构成法律意见。

`my-ego` 的 `runtime/` 与 `bench/` 均无第三方 npm 依赖，仅使用 Node.js 内置模块（仓库根目录无 `package.json`）。

## 2. 上游核心引用（已只读核验）

| 组件 | 许可证 / 版权 | 固定版本 / 提交 | 校验值 / 备注 |
| --- | --- | --- | --- |
| **Chromium** | Chromium 开源许可证（BSD-style 及多组件许可；完整文本见运行时 `chrome://credits`） | Commit `a259e88d3501a6d234a6757f4940f66f07d52db2`；`chrome/VERSION` `161.0.8205.0` | `patches/0001`..`0004`（共 23 个文件）基于此提交导出 |
| **Upstream `ego-lite`** (`https://github.com/citrolabs/ego-lite`) | MIT License（Copyright (c) 2026 CitroLabs） | 上游兼容父提交 / `dev` / merge-base：`f35c16543da6c8239d20b640a4b1288395e9dda2`（PR #873，插件 `npmVersion: "1.0.1"`） | `main` 参考：`1d6c2e61c99f445f97c5ab1e91b47ee86f207ff9`（PR #868）；本地测试修复分支 `fix/windows-unit-tests`：`9a74090053513ce5307a658e3bce12a9f67e9024`（仅修改 `run-output-sink.test.mjs`、`skill-package.test.mjs`、`workflows.test.mjs` 共 3 个测试文件） |
| **`ego-browser` SDK bundle** (`package/ego-browser/dist/out/index.js`) | MIT License（随 `ego-lite`） | `ego-browser-v2` `0.1.0`（`engines.node >=22`） | `927,563` 字节；SHA-256 `8e045025fe3fe623ecb8621afa6a3f95e635486f79b436bf648edf40b97bb08e` |
| **Upstream `ego-lite` `LICENSE`** | MIT License（Copyright (c) 2026 CitroLabs） | — | `1,066` 字节（Git 原文，LF）；SHA-256 `325b6f26ca9452fcfb81cc6f52e3889573a7c141e9d07ab35f678b7d95d48e52` |
| **`@citrolabs/ego` plugin** (`plugins/ego/package.json`) | MIT License（`author: "citrolabs"`） | `2.2.1`（`npmVersion: "1.0.1"`） | 仅作上游版本元数据参考，未纳入源码导出包 |

可查阅 [Chromium、Acorn 与 tslib 许可文本](upstream-notices.md)。其他随包材料如下。

- **源码导出包**（`scripts/export-source.ps1`）：归档包含根目录 `LICENSE`（`my-ego` 自有部分 MIT）与 `THIRD_PARTY/ego-lite-LICENSE.txt`（上游 `ego-lite` MIT），并在 `manifest.json` 中记录 `licenseStatus.myEgo = "MIT"`、`licenseStatus.myEgoLicensePath = "LICENSE"` 与 `licenseStatus.upstreamEgoLite = "MIT"`。
- **便携运行包**（`scripts/package-portable.ps1`）：便携包**应随包附带**根目录 `LICENSE`（`my-ego` MIT），以及 `THIRD_PARTY_NOTICES.txt`；捆绑 SDK 时仅带单文件 `index.js` 和 `vendor\ego-browser\LICENSE`，找不到许可证时打包失败。捆绑 Node.js 时，将 Node.js 许可证复制至 `node\LICENSE`；Chromium 完整许可文本位于运行内 `chrome://credits`。

## 3. 已核验的上游依赖声明

依据上游 `package/ego-browser/package.json`：

- **运行时依赖（`dependencies`）**：`acorn`（`^8.16.0`）
- **开发/构建依赖（`devDependencies`）**：`@rollup/plugin-node-resolve`（`^16.0.3`）、`@rollup/plugin-typescript`（`^12.3.0`）、`@types/node`（`^22.15.29`）、`esbuild`（`^0.28.1`）、`lefthook`（`^2.1.9`）、`prettier`（`^3.8.4`）、`rollup`（`^4.60.4`）、`tslib`（`^2.8.1`）、`typescript`（`^5.8.3`）

> 说明：由于 `ego-browser` SDK 以单文件 ESM（`dist/out/index.js`）分发，若对外再分发该 bundle，建议复核其内联依赖的许可证与版权声明（包括 `acorn` 及 `tslib` 等）。

## 4. 可选外部运行时

- **Node.js**：本仓库不内置 Node.js 二进制。使用 `scripts/package-portable.ps1` 时可通过 `-NodeExe` 与 `-NodeLicensePath` 可选捆绑，此时脚本会将 Node.js 许可证复制至 `node\LICENSE`（默认未捆绑，使用用户已安装的 Node.js）。

## 5. 对外分发前需确认的事项

1. **便携包随附文件核对**：对外分发便携包前，应核对根目录 `LICENSE`（`my-ego` MIT）、`THIRD_PARTY_NOTICES.txt`、`vendor\ego-browser\LICENSE`（如有）、`node\LICENSE`（如有）及 `chrome://credits` 均完整随包且准确。
2. **Chromium 媒体编解码器配置**：公开仓库中的 `configs/args.perf-win32gb.gn` 与 `configs/args.release-win64gb.gn` 默认注释掉了 `proprietary_codecs = true`、`ffmpeg_branding = "Chrome"` 与 `enable_widevine = true`；如本地自建时手动启用，对外分发二进制包的编解码器许可与专利责任需由分发方自行评估。
3. **Widevine CDM 与其他专有组件**：本仓库不包含 Widevine CDM 分发授权。
4. **上游组件权利边界**：`my-ego` 对自有部分采用 MIT 许可，不改变任何上游或第三方组件的原有许可条款或再分发义务。
