# 架构与兼容边界

本文档说明 `my-ego` 的组件边界、进程模型、IPC 协议现状、与未修改上游 `ego-lite` / `ego-browser` SDK 的兼容性边界，以及基于当前源码证据确认的能力范围。

## 1. 进程拓扑

```text
  [CLI 调用方]
     my-ego.exe (Win32 C++20 薄客户端)  或  runtime/my-ego-cli.mjs
                 |  --runner-pipe (Wire Protocol v1)
                 v
  [runtime/daemon.mjs — 常驻监管进程]
     |-- 管理工作进程池、队列上限 (32)、输出截断 (4 MiB)
     |-- 校验 SDK 路径白名单与暂停闸门状态
     v
  [runtime/daemon-worker.mjs — 隔离执行 Worker]
     |-- 启动即删除 MY_EGO_HUMAN_TOKEN（纵深防御）
     |-- 预加载未修改的上游 ego-browser SDK (dist/out/index.js)
     |-- 通过 runtime/ego-shim.mjs 注入 globalThis.ego (18 个绑定)
     v
     |  --ego-pipe (Wire Protocol v1: Named Pipe / UDS)
     v
  [Chromium 浏览器进程 (src/ego_native/ + patches/)]
     |-- ego_ipc_transport    (Win32 Named Pipe 服务端 + 分帧解码)
     |-- ego_native           (EgoCdpBridge + EgoTaskSpaceManager)
     '-- ego_shell_host       (--ego-pipe 宿主、策略、暂停闸门、AX diff)
```

将脚本执行隔离在独立子 Worker 中的好处是：即使脚本崩溃或执行 `SIGKILL`，监管进程 `daemon.mjs` 与 Chromium 浏览器进程仍保持存活，并可拉起替代 Worker。

## 2. 组件边界

### 2.1 Chromium 补丁层（`patches/`）

针对 Chromium `a259e88d3501a6d234a6757f4940f66f07d52db2`（`161.0.8205.0`），共 4 个编号补丁、23 个文件（21 个修改 + 2 个新增 `ego_chrome_extra_parts.{h,cc}`）：

1. **`0001-chrome-browser-ego-host.patch`**（6 文件）：向 `chrome/browser` 挂载 `//ego_native`、`chrome_browser_main.cc` 额外部分、InfoBar 允许列表及 Profile 错误对话框集成。
2. **`0002-chrome-permission-choosers.patch`**（10 文件）：对接 Bluetooth、HID、Serial、USB、Display Media 权限与设备选择器。
3. **`0003-content-shell-and-ax-combiner.patch`**（4 文件）：`content/shell` 目标接入与 `ui/accessibility/ax_tree_combiner.cc`，以及 Blink `ax_object.cc` 对受保护表单值的标记。
4. **`0004-sandbox-and-branding.patch`**（3 文件）：
   - `user_agent_utils.cc`：设置品牌名为 `MyEgo`。
   - `net/base/network_change_notifier_win.cc`：在 `--service-sandbox-type=network` LPAC 沙箱下跳过启动 COM STA 的 `NetworkCostChangeNotifierWin`，避免 `ole32.dll` delay-load 失败。
   - `sandbox/policy/features.cc`：在非 component build（如 `release`）下默认启用 `kNetworkServiceSandbox`。

### 2.2 原生 C++ 组件（`src/ego_native/`）

按 `src/ego_native/BUILD.gn` 划分为三个 GN `source_set` 以及独立程序：

- `ego_ipc_transport`：纯 C++20 / Win32 Named Pipe 传输与分帧（`ipc_protocol.{h,cc}`、`ego_ipc_server.h`、`ego_ipc_server_win.cc`），独立配置 `no_chromium_code` 以兼容 Win32 重叠 I/O。
- `ego_native`：核心 `DevToolsAgentHost` 桥接（`ego_cdp_bridge.{h,cc}`）与 `ego_task_space_manager.h`。
- `ego_shell_host`：`--ego-pipe` 宿主逻辑（`ego_shell_host.{h,cc}`），依赖 `//content/public/browser` 与 `//ui/accessibility`，负责 TaskSpace 生命周期、`shared`/`ephemeral` 上下文、`window`/`tabGroup` 模式、`guarded`/`full` 策略拦截、暂停闸门、增量 AX 快照基线与网络抓包环缓冲。
- `my_ego_cli_win.cc`：无 Node 依赖的薄 Win32 C++20 客户端（`my-ego.exe`），经 `--runner-pipe` 与常驻 daemon 通信。
- `standalone_m1_server.cc`：无 Chromium 依赖的 M1 独立 Named Pipe 冒烟服务端。

### 2.3 Node 运行时层（`runtime/`）

零第三方 npm 依赖，仅使用 Node.js 内置模块：

- `protocol.mjs`：Wire Protocol v1 编解码器（`encodeFrame`、`encodeTaggedFrame`、`FrameDecoder`）、方法/错误码/能力常量、凭据脱敏工具。
- `ego-shim.mjs`：实现 `globalThis.ego` 全部 18 个文档化绑定（同步校验参数与 `EGO_INVALID_ARGUMENT`、`useTaskSpace` 本地同步、`snapshot` 失败拒绝并附 `.error_code`、其余一般 RPC 失败 resolve 为 `{ error, error_code }`），并导出增强辅助函数（`pageFind`、`pageDelta`、`snapshotDiff`、`smartSubmit`、`getActionReceipt`、`enableNetworkCapture`/`getNetworkCaptures`/`clearNetworkCaptures`、`setSpacePolicy`、`imeType`）。
- `pageFind(page, text, options)` 只读一份普通 Page 快照，关闭稳定定位符，按区分大小写的字面量匹配名称、值、占位和描述。默认 `scope: "full_page"`，可选 `only_within_viewport`。默认部分匹配，`exact: true` 要求整个字段相等。匹配只覆盖快照中可见的字段，不搜索整个 DOM。结果按表格行、列表项、控件或单行归组。默认返回 4 组、摘录合计不超过 8192 个 UTF-16 单元，可调 `offset`、`limit`（1 至 20）和 `maxChars`（128 至 65536）。`groups` 为快照中的匹配组数，`excerpts` 为原文摘录，`sourceTruncated` 表示原快照已截断，`oversized` 是超预算整组跳过的数目，`nextOffset` 非空表示还有结果。翻页会重新读取，内容变化时请重新核对。返回的引用由 SDK 登记，默认查找不会推进增量快照基线。显式传入 `startDelta: true` 会重置同范围、`includeStableLocator: false` 的增量基线，后续 `pageDelta` 应沿用这两个选项。未展示的原有内容不会出现在增量中，需要时用 `reset: true` 读取整页。
- `frame-pointer.mjs` 识别当前 SDK 定位子页面控件时对框架所有者的解析。先让 Chromium 滚动到可见区域，再检查按下鼠标的位置是否仍然属于目标子页面。检查失败会中断操作。它不重放点击，也不保证任意嵌套、变换或动画下都能准确命中。仍应检查结果。
- 文字输入中的换行原样交给 Chromium。普通字段的 Enter 由浏览器处理。兼容搜索文本框的提交只适用于明确标记的同源 GET 搜索框，会检查页面取消、输入内容、网络和导航状态。
- `smartSubmit` 要求指定提交按钮，或提供需要按 Enter 的字段。兼容字段 `submitted` 反映已发送操作。需要业务确认时传入只读的 `verify(page, receipt)`，仅当返回 `true` 时才有 `verified === true`。核验失败时请检查原始记录，勿直接重发。
- `daemon.mjs` / `daemon-worker.mjs`：常驻监管与隔离 Worker；默认按 `ALLOWED_SDK_ROOTS` 限制可加载 SDK 路径（除非显式设置 `MY_EGO_ALLOW_ANY_SDK=1`）。
- `launch-my-ego.mjs`：负责启动浏览器与 daemon、Windows `*S-1-15-2-2` LPAC RX ACL 检查/授权、启动前加载持久化策略配置（损坏时 fail-closed）以及优雅关闭。
- `my-ego-cli.mjs`：统一 CLI（`skill`、`doctor`、`start`、`stop`、`status`、`pause`、`resume`、`policy`、`window`、`revoke`、`onboard`、`dashboard`、`-e` / 脚本执行）。
- `onboard.mjs` / `onboard-ui.mjs` / `dashboard-ui.mjs`：本地 `127.0.0.1` 引导向导与人类-AI 控制面板（Bearer 令牌保护）。
- `profile-sync.mjs`：只读发现与安全导入 Chrome / Edge / Brave Profile，以及单次 `127.0.0.1` Cookie 桥接服务端。
- `tray-host.ps1`：Windows 系统托盘管理脚本（PowerShell 5.1 兼容，开机自启默认关闭）。

### 2.4 扩展与基准（`extensions/`、`bench/`）

- `extensions/chrome-sync-bridge/`：Manifest V3 扩展，仅在用户选定域名、预览匹配范围并勾选同意后向 `127.0.0.1` 桥接端口一次性推送 Cookie。
- `bench/efficiency.mjs`：纯本地回环合成基准框架，分离负载 token 体积与真实模型计费，默认离线 dry-run。
- `bench/live.mjs` 和 `bench/rounds.mjs` 在临时资料中对比 Page 整页与增量观察。`--rounds` 额外检查五次独立 CLI 调用之间的引用连续性和服务器写入。

## 3. IPC 协议实现现状（与旧文档差异说明）

基础传输层仍为 **4 字节 `uint32` 小端长度头 + UTF-8 JSON**（最大 `16 MiB`），同时支持可选 1 字节二进制快速标签前缀：`0x01`（`kFastTagCdp`）与 `0x02`（`kFastTagCdpError`）。

[传输协议](ipc-protocol.md) 区分 SDK 绑定和浏览器端方法。两者没有一一对应关系。`useTaskSpace` 在本地选中空间，两个 CDP 回调也保存在本地。两端共享以下常量。

- **IPC 方法（28 个）**：在基础绑定之外新增 `hello`、`selectTaskSpace`、`revokeSpace`、`setSpacePolicy`、`setDefaultPolicy`、`openUserWindow`、`enableNetworkCapture`、`getNetworkCaptures`、`clearNetworkCaptures`、`getHostPolicyState`、`setPauseState`、`setAutoGuardPolicy`、`hydratePolicyState`。
- **错误码（19 个 `EGO_*`）**：在原有 17 个之外新增 `EGO_AGENT_PAUSED`、`EGO_POLICY_BLOCKED`。
- **能力标识（`hello` 响应）**：`pause_all_v1`、`policy_hydration_v1`、`native_auto_guard_v1`、`host_policy_state_v1`、`task_isolation_v1`。
- **控权原因键（18 个）**：`notifications`、`location`、`camera`、`microphone`、`pan_tilt_zoom_microphone`、`midi`、`bluetooth`、`usb`、`serial`、`hid`、`protocol_handler`、`clipboard`、`local_network_access`、`storage_access`、`window_management`、`local_fonts`、`permission_prompt`、`manual_takeover`。

## 4. 上游 `ego-lite` 兼容边界与升级影响

### 4.1 兼容边界

`my-ego` 不修改上游 `ego-browser` SDK（`package/ego-browser/dist/out/index.js`，固定 SHA-256 `8e045025fe3fe623ecb8621afa6a3f95e635486f79b436bf648edf40b97bb08e`），仅通过 `runtime/ego-shim.mjs` 实现上游 `docs/native-bindings-api.md` 所定义的 `globalThis.ego` 契约，并将工作负载路由至进程外 Chromium 宿主。

SDK 解析优先级（`daemon.mjs` `resolveDefaultSdkPath()`）：
1. 环境变量 `MY_EGO_SDK_PATH`
2. 便携包内置 `<my-ego>/vendor/ego-browser/dist/out/index.js`
3. 并排开发检出 `<workspace>/ego-lite/package/ego-browser/dist/out/index.js`

### 4.2 上游更新影响

- **升级上游 `ego-lite` / `ego-browser` SDK**：
  - 若仅调整高层 JS/TS 辅助函数或构建脚本且未更改 `globalThis.ego` 契约，可直接替换 bundle 并更新固定哈希。
  - 若新增/变更原生绑定签名、错误码、`snapshot()` ref 语义或生命周期钩子，需同步更新 `runtime/ego-shim.mjs`、`src/ego_native/ipc_protocol.h`、`src/ego_native/ego_shell_host.cc` 并重新运行集成测试。
  - 对于宿主扩展能力（如 `pause_all_v1`），运行时通过 `hello` 能力协商与未知方法检测（`isUnknownMethodError`）做降级与诚实提示。
- **升级上游 Chromium**：
  - 需将 `patches/0001`..`0004`（23 个文件）在目标 Chromium 版本上重新 rebase 并通过 `build-native.ps1 -Check`。
  - 需重点复测 `network_change_notifier_win.cc` 与 `sandbox/policy/features.cc` 在 Windows LPAC NetworkService 沙箱下的行为。

## 5. 能力边界（基于源码证据）

**已实现**：
- 跨进程 Windows Named Pipe IPC，兼容未修改的 `ego-browser` SDK 与全部 18 个文档化绑定。
- 多 Agent 并行执行隔离（`--agent-id` / `MY_EGO_AGENT_ID`）与独立 Worker 故障隔离。
- TaskSpace 隔离（`shared` / `ephemeral`）与窗口组织（`window` / `tabGroup`），以及人类-AI 交接/接管/撤销。
- 浏览器原生增量 `snapshotDiff`、`smartSubmit` + `getActionReceipt`、每 TaskSpace 有界网络抓包环缓冲、`imeType` CJK 输入。
- 原生策略（`guarded`/`full`、敏感域名自动保护）与全局暂停闸门（`pause_all_v1`）。
- 只读浏览器 Profile 发现与导入、`127.0.0.1` 单次 Cookie 桥接与本地控制面板。

**明确非目标 / 限制**：
- 不提供面向不可信本地 Node.js 脚本的 OS 级沙箱（详见 [privacy.md](privacy.md)）。
- 不尝试复制或解密 Chrome/Edge/Brave 的 OS DPAPI / App-Bound Encryption (`v20`) Cookie 数据库。
- 不保证通过 Cookie 桥接同步后的目标网站维持登录状态。
- 不内建遥测、云端中继或商业化授权服务。
