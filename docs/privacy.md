# 隐私、本地模型与安全边界

本文档基于当前 `my-ego` 源码说明其数据流、本地网络模型、停止/暂停机制、隔离策略、可信脚本边界以及在任何公开发布前尚待决定的缺口。

> **原型声明**：`Testa`（代码内命名空间 `my-ego`）当前为 `0.3.0` 开源研究原型，不含云端账号系统、遥测上报或托管中继服务。

## 1. 本地优先数据与网络模型

- **进程间通信（IPC）**：仅使用本地端点（Windows Named Pipe `\\.\pipe\my-ego-*`，类 Unix UDS `/tmp/my-ego-*.sock`），不监听公网或局域网网卡。
- **本地控制与引导服务**：`runtime/dashboard-ui.mjs`、`runtime/onboard-ui.mjs`、`runtime/profile-sync.mjs`（Cookie 桥接）均显式绑定 `127.0.0.1`（默认随机端口 `0`），并实施：
  - 每次运行随机生成的 256-bit Bearer/handoff 令牌，采用 `crypto.timingSafeEqual` 校验；
  - 严格的 `Host`、`Origin` 与 `Sec-Fetch-Site` 检查以缓解 DNS rebinding 与跨站 CSRF；
  - 响应头设置 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 及 HTML 页面 CSP。
- **无内置遥测 / 外部上报**：经源码检索，`runtime/` 与 `src/ego_native/` 不包含分析 SDK、崩溃上报或自建外部 API 端点。源码中出现的外部 URL 仅限敏感域名规则词表、Chrome Web Store URL 校验、本地测试示例（`example.test`）或 Node.js 下载提示。
  - *注意*：用户或自动化脚本通过 Chromium 访问的网页流量不受上述限制；Chromium 引擎自身的常规网络行为仍取决于其编译与运行配置。
- **Cookie 桥接扩展（`extensions/chrome-sync-bridge/`）**：
  - 默认权限仅 `cookies`、`tabs` 与 `host_permissions: ["http://127.0.0.1/*"]`（无 `<all_urls>`）。
  - 打开弹窗**不会**自动全量枚举 Cookie；仅在用户填写域名并点击请求权限时，通过 `optional_host_permissions` 按域申请。
  - 推送前展示匹配域名/子域及 HttpOnly、Secure、Partitioned 统计并要求显式勾选同意。
  - 桥接服务端 `startCookieBridgeServer` 在首次传输完成、5 次认证失败或超时（默认 120 秒）后立即失效并关闭，单次令牌不可复用。

## 2. 停止、暂停与急停机制

| 操作 | 行为（基于源码） |
| --- | --- |
| `my-ego stop` | 使用人类控制面令牌调用 `Browser.close` 优雅关闭浏览器并停止常驻 daemon |
| `my-ego pause [--reason <text>]` | 在支持 `pause_all_v1` 的宿主上激活原生全局暂停闸门，阻塞 Agent 调度并撤销既有活跃 TaskSpace；**恢复后旧空间仍保持撤销状态**，不会自动恢复 |
| `my-ego pause`（旧宿主降级） | 若宿主不支持 `pause_all_v1`，诚实报告仅执行了 legacy 撤销 + 将 `defaultPolicy` 设为 `guarded` |
| `my-ego resume [--reason <text>]` | 显式解除原生暂停闸门；已撤销空间保持撤销，`defaultPolicy` 保持不变 |
| `my-ego revoke [<taskSpaceId> \| --all]` | 立即撤销单个或全部 TaskSpace 的 Agent 控制权（需人类令牌） |
| 启动配置损坏（fail-closed） | 若 `UserData/my-ego-dashboard-config.json` 损坏或 schema 非法，`launch-my-ego.mjs` 与 `tray-host.ps1` 会自动进入 fail-closed：`paused: true`、`pauseReason: "policy_load_failed"`、`defaultPolicy: "guarded"`、`autoGuardEnabled: true` |

系统托盘开机自启（`tray-host.ps1 --install-autostart`）**默认关闭**，仅在用户显式传参（如 `install.cmd --enable-autostart`）时启用。

## 3. Profile、TaskSpace 隔离与安全策略

- **UserData 隔离**：默认存放于 `%LOCALAPPDATA%\my-ego\UserData`（类 Unix `~/.config/my-ego/UserData`）。`runtime/profile-sync.mjs` 以**只读**方式读取 Chrome/Edge/Brave 源目录，不修改/复制锁文件，并显式拒绝写入任何真实浏览器 UserData 目录。
- **SDK 目录** 页面记录与 SDK 下载默认放在当前 `UserData\my-ego-sdk` 下。`MY_EGO_SDK_STATE_DIR` 可单独指定路径，其次沿用显式设置的 `EGO_BROWSER_STATE_DIR`。手动指定与其他应用相同的路径会共享这些文件。升级不会迁移或清理原有的 `~/.ego-browser/state`。临时任务不会自动删除下载，使用 `--purge-data` 前请移走要保留的文件。
- **不绕过系统加密**：不尝试离线复制或解密 Windows DPAPI / App-Bound Encryption (`v20`) Cookie 数据库。
- **密码迁移风险**：引导文档说明密码迁移依赖浏览器原生 CSV 导出/导入；CSV 文件存在于磁盘期间为**明文**，建议直接登录或在导入后立即删除。`onboard-ui.mjs` 会清理遗留的 `my-ego-passwords-import.json` 文件。
- **登录状态** 默认使用共享配置。多个任务可能共用你在 my-ego 里的登录状态。不同的 `--agent-id` 区分脚本执行进程，无法隔开网站登录。
- **新建任务隔离** 在控制台开启“新建任务须使用临时配置”，或运行 `my-ego policy isolation ephemeral` 并用 `my-ego policy show` 核对状态。此后新任务会用独立的临时浏览器上下文，显式请求共享会遭拒。已打开的窗口、旧任务和已下载文件不变。恢复共享选项需执行 `my-ego policy isolation shared --confirm-shared`。窗口或标签组只改变显示方式。
- **任务窗口** 默认在后台打开，不主动抢焦点。桌面没有其他窗口遮挡时仍会看到它。横幅标明产品与任务，点击“立即接管”可收回当前任务控制权。全局暂停会撤销当前代理任务，并通知配套运行器终止正在执行的工作进程、取消此前排队的命令。恢复只接受新工作。已发送的请求无法撤销，暂停也无法控制运行器之外的本地进程。
- **抓包与快照** 抓包按任务分别保存在有界内存中。快照会遮盖受保护的输入值，网页普通文本、请求体、网址和截图仍可能包含个人信息。发送给模型或存档前，请复核并裁剪。
- **`guarded` 策略模式**：在 Chromium CDP 层拦截高风险操作（如 `Runtime.evaluate`、`Runtime.callFunctionOn`、`Runtime.compileScript`、`Debugger.*`、`Fetch.*`、`Storage.*Cookies`、`Network.*Cookies`、`DOM.setFileInputFiles` 以及 `file:` / `chrome://` 受限导航，返回 `EGO_POLICY_BLOCKED`），并对抓包中的敏感请求头做脱敏。
- **凭据与日志脱敏**：
  - `runtime/daemon-worker.mjs` 启动时立即 `delete process.env.MY_EGO_HUMAN_TOKEN`，避免 Agent 脚本继承人类控制令牌。
  - Chromium 命令行只携带人类令牌的 SHA-256 摘要。浏览器启动后，控制端通过管道鉴权再打开管理地址。同一系统账号仍可读取本地状态，不能以此抵御本机恶意进程。
  - `runtime/tray-host.ps1` 仅通过子进程环境变量传递 `MY_EGO_HUMAN_TOKEN`，不写入命令行参数。
  - `runtime/protocol.mjs` 与 `runtime/dashboard-ui.mjs` 对 `--human-token`、`Bearer`、查询参数令牌及 `cookie` / `password` / `secret` 等键名进行脱敏。
- **SDK 路径限制**：`runtime/daemon.mjs` 默认仅允许加载 `ALLOWED_SDK_ROOTS` 范围内的 SDK 路径（可通过显式环境变量 `MY_EGO_ALLOW_ANY_SDK=1` 放宽）。
- **Windows LPAC ACL 与卸载**：`install.cmd` 会为便携包的 `dist\release` 授予 `*S-1-15-2-2:(OI)(CI)(RX)` 与 `*S-1-15-2-1:(OI)(CI)(RX)` 以启用 NetworkService 沙箱。`uninstall.cmd` 默认**保留**用户 `UserData`，仅在显式传入 `--purge-data` 且目录名通过安全校验时删除。
- **首次启动** Windows 静态版会在需要时通过系统接口初始化当前用户的本地应用数据目录。Chromium 在该目录准备网络服务的 AppContainer。检查 `my-ego doctor --strict`，若提示 `NetworkService` 处于 `none` 模式，应暂停处理敏感数据，先检查用户环境和安装目录权限。Chromium 可能在当前主版本内记住早先的启动失败。可以在独立资料中验证修复，保留原资料。诊断只检查当前进程参数和目录权限。

## 4. 可信脚本边界（重要）

**`guarded` 模式不是针对本地恶意 Node.js 脚本的 OS 级安全边界。**

- `guarded` 仅限制经由 Chromium CDP 通道对网页与浏览器状态的自动化操作，用于防范网页提示词注入与误操作。
- 通过 `my-ego <script.mjs>` 或 `my-ego -e "<code>"` 执行的 Node.js 脚本运行在浏览器外部，拥有当前操作系统用户的完整文件、网络与进程权限。只应运行可信脚本。

## 5. 公开发布前尚待所有者决定的事项与已知缺口

1. **隐私政策与数据留存**：当前仓库无正式对外隐私声明、日志/抓包留存期限规范或合规审查结论。
2. **安全漏洞报告机制**：详见仓库根目录 [SECURITY.md](../SECURITY.md) 及 `https://seekseed.dev/.well-known/security.txt`（联系邮箱 `security@seekseed.dev`，72 小时确认、7 天初步分诊）。
3. **二进制签名与自动更新**：便携包目前未附带 Authenticode 代码签名与内置安全更新通道；Chromium 二进制需由构建者自行跟进上游安全补丁。
4. **运行环境**：请使用仓库内 `scripts/build-native.ps1` 与 `scripts/export-source.ps1`。Windows 上仍需持续验证不同设备、语言和企业策略下的启动、沙箱与卸载。
5. **敏感域名规则审校**：`DEFAULT_SENSITIVE_DOMAINS` 仅提供基础关键字列表（如支付、银行、密码管理器与常见登录域名），不能替代完整的风险识别系统。
6. **源码包防泄露**：`scripts/export-source.ps1` 会拦截含凭据/私钥模式与开发机路径的文件，但最终公开前仍建议所有者人工复核导出内容。
