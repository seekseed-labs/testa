# Wire Protocol v1：Length-Prefixed JSON-over-Named-Pipe / UDS

> 版本：`v1` (`kProtocolVersion = 1`)  
> 同步实现：[ipc_protocol.h](../src/ego_native/ipc_protocol.h)（C++）↔ [protocol.mjs](../runtime/protocol.mjs)（Node.js）↔ [ego-shim.mjs](../runtime/ego-shim.mjs)

本协议定义外部 Node.js 进程（运行开源 `package/ego-browser/dist/out/index.js`）与自研 Chromium Browser 进程之间的全双工本地 IPC 传输规范。

---

## 1. 传输端点与分帧（Framing）

### 1.1 传输通道
- **Windows** 生产启动器通过 `\\.\pipe\my-ego-browser` 连接原生宿主。直接使用 `createEgoShim()` 的单机冒烟服务默认用 `\\.\pipe\my-ego-ipc`。可设置 `MY_EGO_PIPE` 或显式传入端点。运行器的管道独立于浏览器管道。
- **macOS / Linux** 的 Unix Domain Socket 路径只供 Node 协议层和模拟服务使用。当前未提供原生浏览器服务端。

### 1.2 帧格式（Length-Prefixed JSON）
每一条消息由 **4 字节无符号小端整数（`uint32_t` LE）** 长度头与紧随其后的 **UTF-8 JSON** 负载组成：

```text
+-------------------------------+---------------------------------------+
|  length: uint32 little-endian |        payload: UTF-8 JSON bytes      |
|           (4 bytes)           |            (length bytes)             |
+-------------------------------+---------------------------------------+
```

| 常量名 | 值 | 含义 |
| --- | --- | --- |
| `kProtocolVersion` | `1` | 协议版本号 |
| `kFrameHeaderBytes` | `4` | 长度头字节数（`uint32_t` LE） |
| `kMaxFrameBytes` | `16777216` (`16 * 1024 * 1024`) | 单帧最大字节数（含超大 full-page snapshot / 载荷保护），超限立即断开并报错 |

- 编码端不允许发送 `length == 0` 或 `length > kMaxFrameBytes` 的帧。
- 解码端必须支持流式拆包（单帧分多次 `data` 事件到达）与粘包合包（单次 `data` 到达包含多帧）。

---

## 2. 消息信封格式（Envelopes）

### 2.1 Request（Node → Browser，需响应）
```json
{
  "id": 1,
  "method": "createTaskSpace",
  "params": { "name": "demo", "profileId": "Default" }
}
```
- `id`：正整数（`uint64 >= 1`），在同一连接内递增唯一。
- `method`：见 §3 方法表。
- `params`：JSON 对象。

### 2.2 Notification（Node → Browser，无响应）
```json
{
  "method": "sendCDPMessage",
  "params": {
    "spaceId": 1,
    "message": "{\"id\":1,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1+1\"}}"
  }
}
```
- 省略 `id` 字段（或 `id` 不存在）表示单向通知，Browser 不回传 `Response`；发送前若控权/空间校验失败，Browser 通过 `cdp_error` 推送事件通知。

### 2.3 Response（Browser → Node）
成功：
```json
{
  "id": 1,
  "result": { "id": 1, "taskId": "demo", "name": "demo" }
}
```
业务或原生失败：
```json
{
  "id": 1,
  "error": "location",
  "error_code": "EGO_TASK_SPACE_USER_IN_CONTROL"
}
```
- 对一般绑定（如 `listTabs`、`createTaskSpace`、`setAgentTaskState`），Node 垫片将带 `error` + `error_code` 的响应 **resolve 为 `{ error, error_code }`**。
- 对 `snapshot`，Node 垫片将其转为 **`Error(error)` 并挂上 `.error_code` 后 `reject`**（符合上游 `citrolabs/ego-lite` `docs/native-bindings-api.md` 契约）。

### 2.4 Push Events（Browser → Node，服务端主动推送）

1. **CDP 消息推送（`cdp_message`）** — 路由至 `ego.onCDPMessage(payload)`：
```json
{
  "event": "cdp_message",
  "payload": "{\"id\":1,\"result\":{\"result\":{\"type\":\"number\",\"value\":2}}}"
}
```

2. **CDP 本地发送错误推送（`cdp_error`）** — 路由至 `ego.onSendCDPMessageError(message, error_code)`：
```json
{
  "event": "cdp_error",
  "payload": {"error": "Task space is under user control", "error_code": "EGO_TASK_SPACE_USER_IN_CONTROL"}
}
```

3. **暂停与恢复通知（`pause_state_changed`）**

支持 `pause_events_v1` 的宿主允许通过人类鉴权的连接在 `hello` 中设置 `watchPause: true`。暂停或恢复时，宿主向订阅者发送 `{"event":"pause_state_changed","payload":{"paused":true,"pauseGeneration":1}}`。恢复时 `paused` 为 `false`。每次暂停都会增加计数，恢复保留当前计数。事件不含令牌、用户填写的原因或任务内容。运行器在接收命令前订阅，按顺序取消现有工作，并在每次调度前读取实时状态以识别错过的暂停。

---

## 3. `globalThis.ego` 18 个已文档化绑定映射表

| # | `globalThis.ego` 绑定 | 传输方式 | 请求 `params` | 响应 / 行为契约 |
| --- | --- | --- | --- | --- |
| 1 | `getBrowserVersion()` | RPC | `{}` | `{ currentVersion: string, updateAvailable: boolean }` |
| 2 | `listProfiles()` | RPC | `{}` | `{ profiles: [{ id, name, isDefault }] }`（严禁传参，过滤内部鉴权 Profile） |
| 3 | `listTaskSpaces()` | RPC | `{}` | `{ taskSpaces: [{ id, taskId, name, createdBy, ownership, profileId?, profileName?, recentTabTitles? }] }`（严禁传参） |
| 4 | `createTaskSpace(name, profileId?)` | RPC | `{ name, profileId? }` | `{ id, taskId, name }` 或 `{ error, error_code }` |
| 5 | `useTaskSpace(id)` | **本地同步** | 无 IPC | 校验 `typeof id === "number" && Number.isFinite(id)` 且仅 1 个参数，更新本地 `selectedSpaceId` 并同步返回 `id` |
| 6 | `claimTaskSpace(id, name?)` | RPC | `{ id, name? }` | `{ id, taskId, name }` 或 `{ error, error_code }` |
| 7 | `closeTaskSpace()` | RPC | `{ spaceId }` | 状态字符串 `"<id> task space closed."` 或 `{ error, error_code }` |
| 8 | `completeTaskSpace()` | RPC | `{ spaceId }` | 状态字符串 `"<id> task space completed."` 或 `{ error, error_code }` |
| 9 | `handOffTaskSpace()` | RPC | `{ spaceId }` | 状态字符串 `"<id> has been handed off to the user."` 或 `{ error, error_code }` |
| 10 | `takeOverTaskSpace()` | RPC | `{ spaceId }` | 状态字符串 `"<id> has been taken over by the agent."` 或 `{ error, error_code }` |
| 11 | `setAgentTaskState(state)` | RPC | `{ spaceId, state }` | 状态字符串 `"<id> state updated."` 或 `{ error, error_code }`（控权态返回 reason key） |
| 12 | `createTab(url)` | RPC | `{ spaceId, url }` | `{ targetId }` 或 `{ error, error_code }` |
| 13 | `listTabs()` | RPC | `{ spaceId }` | `{ tabs: [{ index, targetId, url, title, active, openerId? }] }` 或 `{ error, error_code }` |
| 14 | `snapshot(options?)` | RPC | `{ spaceId, options? }` | `{ content, refs }`；失败时垫片 **reject `Error` + `.error_code`** |
| 15 | `animationHighlightMouseToPosition(x, y)` | RPC | `{ spaceId, x, y }` | 状态字符串 `"<id> mouse highlight shown."` 或 `{ error, error_code }` |
| 16 | `sendCDPMessage(message)` | Notification | `{ spaceId, message }` | 同步返回 `undefined`；通道断开同步抛 `EGO_CDP_CHANNEL_UNAVAILABLE` |
| 17 | `onCDPMessage` | **本地槽** | — | 接收 `cdp_message` 推送中的 `payload` 字符串（非函数赋值清除） |
| 18 | `onSendCDPMessageError` | **本地槽** | — | 接收 `cdp_error` 推送中的 `(message, error_code)`（非函数赋值清除） |

> 注：垫片同时在参数缺失/类型错误/多余参数时同步抛出带 `.error_code = "EGO_INVALID_ARGUMENT"` 的 `TypeError`；对任务作用域方法，若本地尚未选定 `selectedSpaceId`，直接返回 `EGO_TASK_SPACE_NOT_SELECTED`（`snapshot` 拒绝，`sendCDPMessage` 异步触发 `onSendCDPMessageError`）。

---

## 4. 扩展方法与控权

协议共 28 个方法。上表 18 个绑定中的 15 个发送消息，`useTaskSpace` 和两个事件槽在本地工作。其余 13 个方法如下。

| 用途 | 方法 |
| --- | --- |
| 握手与选择 | `hello`、`selectTaskSpace` |
| 人类控制与策略 | `revokeSpace`、`setSpacePolicy`、`setDefaultPolicy`、`openUserWindow`、`getHostPolicyState`、`setPauseState`、`setAutoGuardPolicy`、`hydratePolicyState` |
| 任务级抓包 | `enableNetworkCapture`、`getNetworkCaptures`、`clearNetworkCaptures` |

调用方检查 `hello` 返回的能力标识。当前定义了 `pause_all_v1`、`pause_events_v1`、`policy_hydration_v1`、`native_auto_guard_v1`、`host_policy_state_v1` 和 `task_isolation_v1`。仅凭版本号无法判断策略是否生效。控制面应同时检查宿主实时状态和磁盘配置。

启动器通过命令行传递 `--ego-human-token=sha256:<十六进制摘要>`。授权的控制端通过本机管道在握手时提交原始令牌，浏览器校验其摘要。请配套升级原生宿主与启动器，避免旧版将摘要当作原始令牌使用。不要把令牌、含令牌的链接或完整握手写入日志。

启用 `requireEphemeral` 后，原生宿主只允许新建临时配置任务。已有任务不受此开关影响。遇到暂停、用户接管或策略拒绝，调用方应立即停下并说明原因。

### Page 的增量观察

`pageDelta(page, options)` 在 SDK 的 Page 快照流程中使用 `snapshot` 扩展，不增加单独的 IPC 方法。首次默认返回整页，后续可返回新增与删除行、`[unchanged]` 或新的完整快照。可指定 `scope: "only_within_viewport"`、`includeStableLocator: false` 或 `reset: true`。使用 Page 最新的有效引用执行操作。低层 `snapshotDiff()` 的原生引用表独立，不能把它的编号直接用作 Page 引用。

## 5. 错误码与控权原因

### 5.1 19 个原生 `EGO_*` 错误码

`EGO_AGENT_PAUSED` 表示任务控制已暂停。`EGO_POLICY_BLOCKED` 表示当前策略不允许该操作。其余错误码如下。

`EGO_BROWSER_UNAVAILABLE`、`EGO_CDP_CHANNEL_UNAVAILABLE`、`EGO_CDP_SEND_FAILED`、`EGO_INVALID_ARGUMENT`、`EGO_INVALID_RESULT_PAYLOAD`、`EGO_OPERATION_FAILED`、`EGO_PROFILE_NOT_FOUND`、`EGO_RESULT_CONVERSION_FAILED`、`EGO_SNAPSHOT_FAILED`、`EGO_TASK_HOST_DISCONNECTED`、`EGO_TASK_SPACE_INACTIVE`、`EGO_TASK_SPACE_NAME_IN_USE`、`EGO_TASK_SPACE_NOT_FOUND`、`EGO_TASK_SPACE_NOT_SELECTED`、`EGO_TASK_SPACE_UNAVAILABLE`、`EGO_TASK_SPACE_USER_IN_CONTROL`、`EGO_WEB_CONTENTS_UNAVAILABLE`

### 5.2 18 个 `EGO_TASK_SPACE_USER_IN_CONTROL` Reason Keys
`notifications`、`location`、`camera`、`microphone`、`pan_tilt_zoom_microphone`、`midi`、`bluetooth`、`usb`、`serial`、`hid`、`protocol_handler`、`clipboard`、`local_network_access`、`storage_access`、`window_management`、`local_fonts`、`permission_prompt`、`manual_takeover`
