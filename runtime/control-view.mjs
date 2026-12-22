/**
 * Standalone Control Panel view (`control-view.mjs`) for `my-ego`.
 * Replacement for inline `renderDashboardHtml` in `dashboard-ui.mjs`.
 *
 * Security invariants:
 * - Imports only `./ui-shared.mjs` (zero external deps, zero remote assets).
 * - Boot data serialized strictly via `renderPageShell` / `serializeBoot`.
 * - Dynamic content rendered exclusively via `textContent` (zero `innerHTML`).
 * - Zero Web Storage usage; handoff tokens stripped via `history.replaceState`.
 * - Never logs tokens/secrets or adds unbacked backend endpoints.
 */

import {
  renderBrandMark,
  renderIcon,
  renderLangSwitch,
  renderPageShell,
} from "./ui-shared.mjs";

const CONTROL_CSS = `
  .hero-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px 20px; }
  .hero-summary { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 280px; }
  .hero-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 16.5px; font-weight: 650; line-height: 1.35; }
  .hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .hero-primary-btn { min-height: 40px; padding: 8px 18px; font-size: 14px; font-weight: 600; }
  .hero-secondary-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .hero-card.is-paused, .hero-card.is-unhydrated { border-color: var(--danger-border); background: var(--danger-soft); }
  .hero-card.is-offline { border-color: var(--warn-border); }
  .hero-card.is-ok { border-color: var(--ok-border); }
  .policy-card.is-drift { border-color: var(--warn-border); }
  .policy-card.is-corrupt { border-color: var(--danger-border); }
  .policy-limit-note { font-size: 13px; color: var(--text-secondary); line-height: 1.5; }
  .task-table { min-width: 0 !important; }
  .task-url { font-family: var(--font-mono); font-size: 12px; color: var(--muted); overflow-wrap: anywhere; word-break: break-word; margin-top: 2px; }
  .task-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-top: 5px; }
  .space-id-tag { font-family: var(--font-mono); font-size: 12px; font-weight: 500; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .human-only-note { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 550; color: var(--muted); padding: 2px 0; }
  .task-table tbody tr.is-human-window td:first-child { box-shadow: inset 3px 0 0 var(--ok-border); }
  .task-table tbody tr.is-revoked td { background: var(--surface-subtle); color: var(--text-secondary); }
  .task-table tbody tr.is-revoked td:first-child { box-shadow: inset 3px 0 0 var(--danger-border); }
  .task-table tbody tr.is-revoked:hover td { background: var(--surface-hover); }
  .config-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; }
  .config-select-row { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13.5px; font-weight: 550; max-width: 100%; min-width: 0; }
  .config-select-row select { max-width: 100%; min-width: 0; }
  .cap-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .status-bar { min-height: 1.3em; padding: 0 2px; }
  .status-bar:empty { display: none; }
  @media (prefers-color-scheme: dark) {
    .task-table tbody tr.is-revoked td { background: var(--bg); }
    .task-table tbody tr.is-revoked:hover td { background: var(--surface-subtle); }
  }
  @media (max-width: 760px) {
    .table-wrap { border: 0; background: transparent; overflow: visible; }
    .card-title .pill { max-width: 100%; white-space: normal; }
    table.task-table, table.task-table tbody { display: block; width: 100%; }
    table.task-table thead { display: none; }
    table.task-table tbody tr {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 14px;
      margin-bottom: 10px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface);
    }
    table.task-table tbody tr.is-human-window { border-left: 3px solid var(--ok-border); }
    table.task-table tbody tr.is-revoked { border-left: 3px solid var(--danger-border); background: var(--surface-subtle); }
    table.task-table tbody tr.is-human-window td:first-child,
    table.task-table tbody tr.is-revoked td:first-child { box-shadow: none; }
    table.task-table tbody tr.is-revoked td { background: transparent; }
    table.task-table tbody tr:last-child { margin-bottom: 0; }
    table.task-table tbody tr:hover td { background: transparent; }
    table.task-table tbody td {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 0;
      border: 0;
      min-width: 0;
    }
    table.task-table .pill { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
    table.task-table tbody td[data-label]::before {
      content: attr(data-label);
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
    }
    table.task-table tbody td.empty-cell {
      padding: 20px 12px;
      text-align: center;
      border: 0;
    }
    table.task-table tbody td.empty-cell::before { content: none; }
    table.task-table tbody td.td-actions {
      padding-top: 8px;
      margin-top: 2px;
      border-top: 1px solid var(--border);
    }
    table.task-table .cell-actions { flex-wrap: wrap; gap: 8px; }
    table.task-table .cell-actions button { min-height: 36px; flex: 1 1 auto; white-space: normal; }
  }
  @media (max-width: 680px) {
    .hero-actions { width: 100%; flex-direction: column; align-items: stretch; }
    .hero-primary-btn, .hero-actions button, .hero-secondary-group button { min-height: 38px; }
    .hero-primary-btn { width: 100%; }
    .hero-secondary-group { width: 100%; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .hero-secondary-group button { width: 100%; }
    .config-controls { flex-direction: column; align-items: flex-start; gap: 12px; }
    .check-row { min-height: 32px; }
    .config-select-row { width: 100%; }
    .config-select-row select { width: 100%; min-height: 36px; }
    #saveConfigBtn { width: 100%; min-height: 38px; }
  }
`;

const PAGE_SCRIPT = `(() => {
  "use strict";
  const UI = window.MyEgoUI;
  const BOOT = window.__MY_EGO_BOOT__ || {};
  const TOKEN = UI.takeToken(BOOT);
  const BOOT_PIPE = BOOT.browserPipe || "";
  const BOOT_CONFIG_PATH = BOOT.configPath || "";
  delete BOOT.token;
  delete window.__MY_EGO_BOOT__;
  const api = UI.createApiClient(TOKEN);

  // [en, zh] pairs guarantee complete bilingual key parity.
  const T_PAIRS = {
    pageTitle: ["my-ego Control Panel", "my-ego 控制面板"],
    heroAria: ["Primary controls", "主要控制"],
    connConnecting: ["Connecting", "连接中"],
    connOnline: ["Connected", "已连接"],
    connOffline: ["Not connected", "未连接"],
    connAuthError: ["Reconnect required", "需要重新连接"],
    connError: ["Error", "出错"],
    gateUnknown: ["Checking", "检查中"],
    gateOffline: ["Offline", "未连接"],
    gateUnhydrated: ["Startup check pending", "启动保护未就绪"],
    gatePaused: ["Paused", "已暂停"],
    gateRunning: ["Tasks allowed", "允许执行任务"],
    gateLegacy: ["Limited mode", "部分功能受限"],
    heroLoadingTitle: ["Checking status", "正在读取运行状态"],
    heroLoadingDesc: ["Connecting to your local browser and loading active tasks.", "正在连接本地浏览器并检查当前任务。"],
    heroOfflineTitle: ["Browser is not running", "浏览器未运行"],
    heroOfflineDesc: ["Start my-ego to control active tasks. Saved settings apply next time it starts.", "启动 my-ego 后即可控制正在进行的任务。已保存的设置会在下次启动时生效。"],
    heroAuthTitle: ["Reconnect required", "需要重新连接"],
    heroAuthDesc: ["Local control access could not be verified. Restart my-ego or reopen from a fresh link.", "无法验证本地控制权限。请重启 my-ego，或从新的控制面板链接重新打开。"],
    heroUnhydratedTitle: ["Startup protection pending", "启动保护尚未完成"],
    heroUnhydratedDesc: ["Automated tasks stay blocked until startup rules finish loading. Restart my-ego from the launcher.", "保护规则加载完成前，所有自动化任务均已阻止。请通过启动器重启 my-ego。"],
    heroPausedTitle: ["Paused", "已暂停"],
    heroPausedDesc: ["New automated tasks are blocked ({reason}). Previous tasks will not resume automatically.", "新的自动化任务已停止（{reason}）。之前的任务不会自动恢复。"],
    heroRunningTitle: ["Tasks allowed", "允许执行任务"],
    heroRunningDesc: ["Pause all tasks anytime, or take over an individual task below.", "需要时可立即暂停全部任务，或在下方接管任意单个任务。"],
    heroLegacyTitle: ["Limited pause support", "当前版本仅支持部分暂停"],
    heroLegacyDesc: ["Pause all only stops current tasks and sets new tasks to Restricted. It cannot block new tasks from starting.", "“全部暂停”只能停止当前任务并将新建任务默认设为“受限”，无法阻止新建任务。"],
    btnRefresh: ["Refresh", "刷新"],
    btnRefreshTitle: ["Check latest browser status and tasks", "检查最新浏览器状态和任务"],
    btnNewWindow: ["New window", "打开新窗口"],
    btnNewWindowTitle: ["Open a visible browser window for yourself", "打开一个供你直接使用的浏览器窗口"],
    btnPauseAll: ["Pause all tasks", "全部暂停"],
    btnPauseAllTitle: ["Stop automated tasks immediately", "立即暂停所有自动化任务"],
    btnResumeAll: ["Resume tasks", "恢复运行"],
    btnResumeAllTitle: ["Allow new automated tasks again (previously stopped tasks stay stopped)", "允许新建自动化任务（之前已停止的任务不会自动恢复）"],
    warningsTitle: ["Attention & recovery", "提醒与处理建议"],
    driftTag: ["Unsynced settings", "设置不一致"],
    corruptTag: ["Config unreadable (auto-paused)", "配置无法读取（已自动暂停）"],
    tasksTitle: ["Tasks & windows", "任务与窗口"],
    tasksDesc: ["Review your browser windows and automated tasks. Take over a task, adjust access mode, or close an item.", "查看你的浏览器窗口与自动化任务。你可以接管任务、调整权限模式，或关闭条目。"],
    thSpace: ["Task", "任务"],
    thWindow: ["Window", "窗口"],
    thOwner: ["Control", "控制状态"],
    thContent: ["Page / URL", "当前页面 / 网址"],
    thPolicy: ["Access", "权限模式"],
    thCapture: ["Network log", "网络记录"],
    thControls: ["Actions", "操作"],
    emptyLoading: ["Loading tasks...", "正在读取任务..."],
    emptyConnected: ["No open windows or active tasks right now.", "当前没有打开的窗口或活动任务。"],
    emptyOffline: ["Browser is not connected.", "浏览器未连接，暂时无法读取任务。"],
    emptyAuth: ["Unable to load tasks because reconnect is required.", "需要重新连接，暂时无法读取任务。"],
    defaultTaskName: ["Task", "任务"],
    humanWindowName: ["Your window", "你的窗口"],
    humanWindowTitleFallback: ["Browser window", "浏览器窗口"],
    humanWindowHint: ["Personal window · not automated", "个人窗口 · 非自动化任务"],
    humanOnlyBadge: ["Human-only", "仅限本人"],
    profileDefault: ["Default", "默认配置"],
    policyNotApplicable: ["Personal (unrestricted)", "个人窗口（不限制）"],
    capNotApplicable: ["Not used", "不适用"],
    listSep: [", ", "、"],
    ownerHuman: ["Taken over by you", "已由你接管"],
    ownerHumanWindow: ["Your window", "你的窗口"],
    ownerAgent: ["Automated", "自动化控制"],
    stateRevokedPause: ["Stopped by pause", "因暂停已停止"],
    stateRevoked: ["Stopped", "已停止"],
    reasonPrefix: ["Note: {reason}", "说明：{reason}"],
    reasonHumanPaused: ["Paused manually", "已手动暂停"],
    reasonHumanPausedRevoked: ["Stopped by pause", "因暂停已停止"],
    reasonHumanTakeover: ["Taken over by you", "已由你接管"],
    reasonHumanResumed: ["Resumed manually", "已手动恢复"],
    reasonHumanRevoked: ["Stopped manually", "已手动停止"],
    reasonPolicyLoadFailed: ["Config could not be read", "配置读取失败"],
    reasonHydrationPending: ["Startup protection pending", "启动保护尚未完成"],
    reasonUserInControl: ["Under your control", "由你控制"],
    reasonCompleted: ["Completed", "已完成"],
    sensitiveBadge: ["Matched: {rule}", "敏感规则：{rule}"],
    sensitiveAuto: ["auto-restricted", "已自动受限"],
    policyFull: ["Standard", "常规"],
    policyGuarded: ["Restricted", "受限"],
    policyLocked: ["locked", "已锁定"],
    capActive: ["Recording", "记录中"],
    capOff: ["Off", "未开启"],
    capCount: ["{count} entries", "{count} 条记录"],
    capTitle: ["Read-only network log summary", "只读网络记录状态"],
    btnTakeOver: ["Take over", "接管"],
    btnTakeOverTitle: ["Pause automation in this task and control it yourself", "停止此任务的自动化操作并由你亲自控制"],
    btnHandOff: ["Hand back", "交回自动化"],
    btnHandOffTitle: ["Return control of this task to automation", "将此任务交回自动化执行"],
    btnHandOffRevokedTitle: ["Stopped tasks cannot be handed back to automation", "已停止的任务无法直接交回自动化"],
    btnSetGuarded: ["Set restricted", "设为受限"],
    btnSetFull: ["Set standard", "改为常规"],
    btnPolicyTitle: ["Switch between Restricted and Standard mode", "在“受限”与“常规”模式之间切换"],
    btnPolicyRevokedTitle: ["Access mode cannot be changed on a stopped task", "已停止的任务无法切换权限模式"],
    btnClose: ["Close", "关闭"],
    btnCloseTitle: ["Close this task and its tabs", "关闭此任务及其标签页"],
    btnCloseWindowTitle: ["Close this browser window", "关闭这个浏览器窗口"],
    btnCloseRevokedTitle: ["Remove this stopped task and close its tabs", "移除此已停止的任务并关闭其标签页"],
    policySectionTitle: ["Access limits & sensitive-site protection", "权限限制与敏感网站保护"],
    policySectionDesc: ["Compare what is active right now with saved settings, and manage auto-restriction rules.", "对比当前生效状态与已保存设置，并管理敏感网站自动受限规则。"],
    policyLimitNotice: ["Restricted mode only limits some automation tools and cannot guarantee blocking every payment or action. For banking, payments, or account security, take over the task or click Pause all tasks.", "“受限”模式仅对部分自动化工具施加限制，无法保证拦截所有付款或每一次操作。涉及银行、付款或账号安全时，请点击“接管”或“全部暂停”。"],
    liveCardTitle: ["Current status", "当前运行状态"],
    savedCardTitle: ["Saved settings", "已保存设置"],
    kvHost: ["Connection", "运行状态"],
    kvPaused: ["Paused", "暂停状态"],
    kvHydrated: ["Startup protection", "启动保护"],
    kvDefaultPolicy: ["Default mode", "默认模式"],
    kvAutoGuard: ["Auto-protect", "自动保护"],
    kvCounts: ["Tasks", "任务统计"],
    kvConfigFile: ["Config status", "配置状态"],
    kvSavedPaused: ["Pause setting", "暂停设置"],
    kvSavedDefault: ["Default mode", "默认模式"],
    kvSavedAutoGuard: ["Auto-protect", "自动保护"],
    kvUpdated: ["Last saved", "保存时间"],
    valOnline: ["Connected", "已连接"],
    valOffline: ["Not connected", "未连接"],
    valYes: ["Yes", "是"],
    valNo: ["No", "否"],
    valPausedYes: ["Paused", "已暂停"],
    valPausedNo: ["Running", "允许运行"],
    valUnknown: ["Unknown", "未知"],
    valNA: ["Not reported", "未上报"],
    valUnavailableOffline: ["Unavailable while offline", "未连接（不可用）"],
    valUnavailable: ["Unavailable", "暂无法获取"],
    valOnNative: ["On (automatic)", "已开启（自动）"],
    valOff: ["Off", "已关闭"],
    valPolling: ["Active while panel is open", "仅打开面板时生效"],
    valHydratedOk: ["Active", "已生效"],
    valNotHydrated: ["Pending (tasks blocked)", "尚未完成（已阻止任务）"],
    valCounts: ["{active} active, {revoked} stopped by pause", "运行中 {active} 个，因暂停停止 {revoked} 个"],
    valCountsActiveOnly: ["{active} active", "运行中 {active} 个"],
    valCountsRevokedOnly: ["{revoked} stopped by pause", "因暂停停止 {revoked} 个"],
    valCountWindows: ["{count} window(s)", "个人窗口 {count} 个"],
    valCountTakenOver: ["{count} taken over", "已接管 {count} 个"],
    valCountRevokedOther: ["{count} stopped", "其他已停止 {count} 个"],
    valCountSep: [", ", "，"],
    valOnRules: ["On ({count} rules)", "已开启（{count} 条规则）"],
    valNever: ["Not saved yet", "尚未保存"],
    valCfgDefault: ["Default", "默认"],
    valCfgLoaded: ["Loaded", "已加载"],
    valCfgCorrupt: ["Unreadable (auto-paused)", "无法读取（已自动暂停）"],
    modeChecking: ["Checking...", "检查中..."],
    modeOffline: ["Not connected: changes save now and apply next time my-ego starts.", "浏览器未连接：更改会先保存，下次启动 my-ego 时生效。"],
    modeNative: ["Automatic background protection is enabled.", "后台自动保护已开启，无需一直打开此页面。"],
    modePolling: ["This browser version applies auto-protection only while this panel stays open.", "当前版本仅在打开此面板期间执行自动保护。"],
    autoGuardLabel: ["Automatically switch matching tasks to Restricted", "匹配敏感规则时自动切换为“受限”"],
    isoRuleLabel: ["Require temporary profile for new tasks", "新建任务须使用临时配置"],
    kvIsolation: ["New task profile", "新建任务配置"],
    isoEnforced: ["Required (temporary profile)", "必须使用临时配置"],
    isoSharedAllowed: ["Optional (shared allowed)", "可选（允许共享配置）"],
    isoUnsupported: ["Not supported", "当前版本不支持"],
    isoBadgeEphemeral: ["Temp profile", "临时配置"],
    isoBadgeShared: ["Shared profile", "共享配置"],
    isoBadgeUnknown: ["Profile unknown", "配置未知"],
    isoModeChecking: ["Checking temporary profile support...", "正在检查临时配置支持..."],
    isoModeOffline: ["Applies only to new tasks (existing windows and tasks stay untouched). Off allows shared profiles; on requires temporary profiles (not an OS sandbox). Saved changes apply next time my-ego starts.", "仅对新建任务生效（现有窗口和任务不受影响）。关闭允许共享配置；开启须使用临时配置（并非系统级沙箱）。更改会在下次启动 my-ego 时生效。"],
    isoModeSupported: ["Applies only to new tasks; existing human windows and tasks stay untouched. Off = shared allowed (optional); on = temporary profile required. Temporary profiles do not keep normal session storage, but are not an OS sandbox and do not guarantee complete erasure of all data.", "仅对新建任务生效，现有窗口和任务不受影响。关闭=允许共享配置（可选）；开启=须使用临时配置。临时配置不会保存常规会话数据，但并非系统级沙箱，也不保证彻底清除所有数据。"],
    isoModeUnsupported: ["This browser version lacks task_isolation_v1. Requiring temporary profiles will fail and will not show as active. Existing windows and tasks stay untouched.", "当前浏览器版本不支持 task_isolation_v1，开启“必须使用临时配置”会明确失败且不会显示为已生效。现有窗口和任务不受影响。"],
    sharedTasksWarnText: ["{count} shared automated task(s) are in progress. Rule changes apply only to new tasks; existing shared tasks stay untouched until closed or taken over.", "当前已有 {count} 个共享配置的自动化任务正在运行。更改仅影响新建任务，现有共享任务在关闭或接管前不受影响。"],
    sharedTasksWarnOne: ["1 shared automated task is in progress. Rule changes apply only to new tasks; existing shared tasks stay untouched until closed or taken over.", "当前已有 1 个共享配置的自动化任务正在运行。更改仅影响新建任务，现有共享任务在关闭或接管前不受影响。"],
    confirmDisableIsolation: ["Turn off required temporary profiles? New automated tasks will be allowed to use your shared browser profile (optional). Existing windows and tasks stay untouched.", "确定关闭“必须使用临时配置”？新的自动化任务将允许使用共享浏览器配置（改为可选）。现有窗口和任务不受影响。"],
    isoEnableFail: ["Could not require temporary profiles: {error}", "无法开启“必须使用临时配置”：{error}"],
    driftIsolation: ["new task profile", "新建任务配置"],
    defaultPolicyLabel: ["Default mode for new tasks:", "新建任务默认模式："],
    optPolicyFull: ["Standard (no extra limits)", "常规（不额外限制）"],
    optPolicyGuarded: ["Restricted (partial tool limits)", "受限（部分工具受限）"],
    domainsLabel: ["Sensitive domains or keywords (one per line)", "敏感域名或关键词（每行一条）"],
    domainsPlaceholder: ["bank\\npaypal.com\\nstripe.com", "bank\\npaypal.com\\nstripe.com"],
    btnSaveConfig: ["Save settings", "保存设置"],
    btnSaveConfigTitle: ["Save settings and apply immediately if the browser is running", "保存设置，并在浏览器运行时立即生效"],
    unsavedBadge: ["Unsaved changes", "有未保存更改"],
    detailsSummary: ["Technical diagnostics", "诊断信息"],
    techPipe: ["Control channel", "控制通道"],
    techConfigPath: ["Config file", "配置文件"],
    techProtocol: ["Protocol", "协议版本"],
    techCapabilities: ["Reported features", "已报告功能"],
    techNone: ["None reported", "未上报"],
    msgLoadConfigFail: ["Could not load saved settings: {error}", "读取已保存设置失败：{error}"],
    msgActionOk: ["Updated task {id}.", "已更新任务 {id}。"],
    msgActionOkWindow: ["Closed window {id}.", "已关闭窗口 {id}。"],
    msgActionFail: ["Action failed: {error}", "操作失败：{error}"],
    msgWindowOk: ["Opened a new browser window.", "已打开新的浏览器窗口。"],
    msgWindowFail: ["Could not open window: {error}", "打开窗口失败：{error}"],
    msgPauseNativeOk: ["All tasks paused ({count} stopped). Default mode unchanged.", "已暂停全部任务（已停止 {count} 个任务）。默认模式未改变。"],
    msgPauseLegacyWarn: ["Stopped {count} task(s) and set new tasks to Restricted. {warning}", "已停止 {count} 个任务，并将新建任务默认设为“受限”。{warning}"],
    msgPauseFail: ["Could not pause tasks: {error}", "暂停失败：{error}"],
    msgResumeOk: ["Tasks resumed. Previously stopped tasks will not resume automatically.", "已恢复运行。之前的任务不会自动恢复。"],
    msgResumeHydrationPending: ["Pause cleared, but startup protection is still pending so automated tasks stay blocked. Restart my-ego from the launcher.", "已解除暂停标记，但启动保护尚未完成，自动化任务仍处于阻止状态。请通过启动器重启 my-ego。"],
    msgResumeFail: ["Could not resume tasks: {error}", "恢复失败：{error}"],
    msgSaveOk: ["Settings saved ({note}).", "设置已保存（{note}）。"],
    msgSaveFail: ["Could not save settings: {error}", "保存失败：{error}"],
    saveNoteOffline: ["applies next time my-ego starts", "下次启动 my-ego 时生效"],
    saveNotePolling: ["auto-protection runs while this panel is open", "打开此面板期间生效"],
    saveNoteLive: ["applied now", "已立即生效"],
    confirmResume: ["Resume automated tasks? New tasks will be allowed again. Previous tasks will not resume automatically.", "确定恢复运行？新的自动化任务将重新允许执行，之前的任务不会自动恢复。"],
    confirmClose: ["Close task {id} ({name}) and its open tabs?", "确定关闭任务 {id}（{name}）及其中的标签页？"],
    confirmCloseWindow: ["Close your window {name} ({id}) and its open tabs?", "确定关闭你的窗口 {name}（{id}）及其中的标签页？"],
    confirmHandOff: ["Hand task {id} back to automation?", "确定将任务 {id} 交回自动化执行？"],
    confirmHandOffSensitive: ["Task {id} matched sensitive rule '{rule}'. Hand it back to automation?", "任务 {id} 匹配了敏感规则“{rule}”。确定交回自动化执行？"],
    confirmRelax: ["Switch task {id} to Standard mode (fewer tool limits)?", "确定将任务 {id} 切换为“常规”模式（放宽部分工具限制）？"],
    confirmRelaxLocked: ["Task {id} is currently Restricted ({detail}). Switch it to Standard mode?", "任务 {id} 当前处于“受限”状态（{detail}）。确定切换为“常规”模式？"],
    confirmDisableAutoGuard: ["Turn off automatic sensitive-site protection? Matching tasks will no longer switch to Restricted automatically.", "确定关闭敏感网站自动保护？匹配的自动化任务将不再自动切换为“受限”。"],
    confirmDefaultFull: ["Change default mode for new tasks from Restricted to Standard?", "确定将新建任务的默认模式从“受限”改为“常规”？"],
    confirmCancelled: ["Cancelled.", "已取消操作。"],
    driftSummary: ["Current status differs from saved settings: {fields}.", "当前状态与已保存设置不一致：{fields}。"],
    driftPaused: ["pause state", "暂停状态"],
    driftDefaultPolicy: ["default mode", "默认模式"],
    driftAutoGuard: ["auto-protect", "自动保护"],
    countSummary: ["{count} tasks", "{count} 个任务"],
    countSummaryOne: ["1 task", "1 个任务"],
    badgeAgentOne: ["1 task", "1 个任务"],
    badgeAgent: ["{count} tasks", "{count} 个任务"],
    badgeTakenOverOne: ["1 taken over", "1 个已接管"],
    badgeTakenOver: ["{count} taken over", "{count} 个已接管"],
    badgeStoppedOne: ["1 stopped", "1 个已停止"],
    badgeStopped: ["{count} stopped", "{count} 个已停止"],
    badgeWindowOne: ["1 window", "1 个窗口"],
    badgeWindow: ["{count} windows", "{count} 个窗口"],
  };
  const I18N = { en: {}, zh: {} };
  for (const [k, v] of Object.entries(T_PAIRS)) { I18N.en[k] = v[0]; I18N.zh[k] = v[1]; }

  let lastState = null, lastStateError = null, lastSpacesSig = "", lastSpacesLang = "";
  let lastStatus = { key: null, raw: "", vars: null, kind: "" };
  let lastConfigStatus = { key: null, raw: "", vars: null, kind: "" };
  let savedBaseline = { autoGuardEnabled: false, defaultPolicy: "full", sensitiveDomains: [], requireEphemeral: false };
  let hasKnownRequireEphemeral = false;
  const dirty = { autoGuard: false, defaultPolicy: false, domains: false, requireEphemeral: false };
  let stateInFlight = false, refreshQueued = false, stateSeq = 0;

  const $ = (id) => document.getElementById(id);
  const i18n = UI.createI18n(I18N, {
    onChange: () => {
      document.title = i18n.t("pageTitle");
      updateDirtyBadge();
      if (lastState) renderState(lastState, true);
      else if (lastStateError) renderErrorState(lastStateError);
      else renderLoadingTable();
      replayMessages();
    },
  });
  const t = i18n.t;
  const confirmAction = (msg) => (typeof window.confirm === "function" ? Boolean(window.confirm(msg)) : false);

  const REASON_KEYS = {
    human_paused: "reasonHumanPaused",
    human_paused_revoked: "reasonHumanPausedRevoked",
    human_dashboard_takeover: "reasonHumanTakeover",
    human_resumed: "reasonHumanResumed",
    human_revoked: "reasonHumanRevoked",
    policy_load_failed: "reasonPolicyLoadFailed",
    host_policy_hydration_pending: "reasonHydrationPending",
    user_in_control: "reasonUserInControl",
    agent_completed: "reasonCompleted",
    completed: "reasonCompleted",
  };

  const ZH_SERVER_HINT_RULES = [
    [/^Saved policy config is corrupt \\((.*)\\); fell back to fail-closed.*$/i, (m) => "已保存的配置文件无法读取（" + m[1] + "），已自动回退到安全暂停状态（暂停运行、受限模式、要求临时配置）。"],
    [/^Review and save policy settings.*$/i, () => "请检查并保存设置（或在终端运行 my-ego policy set guarded），确认后再手动点击“恢复运行”。"],
    [/^Start my-ego .*$/i, () => "请先启动 my-ego（my-ego start）以查看实时状态并立即应用更改；已保存的设置会在启动时自动加载。"],
    [/^Human control-plane token was rejected\\..*$/i, () => "控制权限令牌验证失败。请检查 MY_EGO_HUMAN_TOKEN，或重启 my-ego 以刷新连接状态。"],
    [/^Host policy hydration is pending;.*$/i, () => "启动保护尚未加载完成，自动化任务仍处于阻止状态。"],
    [/^Restart my-ego through the launcher so policy state hydrates.*$/i, () => "请通过启动器重启 my-ego，确保启动保护规则加载完成后再允许自动化任务。"],
    [/^Agents are paused \\(([^)]*)\\)\\..*$/i, (m) => "自动化任务已暂停（" + formatReason(m[1]) + "）。之前已停止的任务不会自动恢复；点击“恢复运行”可重新允许新建任务。"],
    [/^Pause state differs: live=(\\w+) vs saved=(\\w+)\\.?$/i, (m) => "暂停状态不一致：当前=" + (m[1] === "paused" ? "已暂停" : "允许运行") + "，已保存=" + (m[2] === "paused" ? "已暂停" : "允许运行") + "。"],
    [/^Default policy differs: live=(\\w+) vs saved=(\\w+)\\.?$/i, (m) => "默认模式不一致：当前=" + formatPolicyLabel(m[1]) + "，已保存=" + formatPolicyLabel(m[2]) + "。"],
    [/^Auto-guard differs: live=(\\w+) vs saved=(\\w+)\\.?$/i, (m) => "自动保护不一致：当前=" + (m[1] === "on" ? "已开启" : "已关闭") + "，已保存=" + (m[2] === "on" ? "已开启" : "已关闭") + "。"],
    [/^New-task isolation differs: live=(\\w+) vs saved=(\\w+)\\.?$/i, (m) => "新建任务配置不一致：当前=" + (m[1] === "ephemeral" ? "临时配置" : "允许共享") + "，已保存=" + (m[2] === "ephemeral" ? "临时配置" : "允许共享") + "。"],
    [/^(\\d+) active shared agent task\\(s\\) remain running;.*$/i, (m) => "当前仍有 " + m[1] + " 个共享配置的自动化任务正在运行；“必须使用临时配置”仅对新建任务生效。"],
    [/^Saved requireEphemeral=true is not active because this host lacks task_isolation_v1\\.?$/i, () => "已保存的“必须使用临时配置”未生效：当前浏览器版本不支持 task_isolation_v1。"],
    [/^Connected host does not advertise pause_all_v1\\..*$/i, () => "当前浏览器版本不支持 pause_all_v1，“全部暂停”只能停止当前任务并将新建任务默认设为“受限”。"],
    [/^Connected host does not advertise native_auto_guard_v1;.*$/i, () => "当前浏览器版本不支持 native_auto_guard_v1，敏感网站自动保护仅在打开此面板期间生效。"],
    [/^Connected host does not advertise task_isolation_v1;.*$/i, () => "当前浏览器版本不支持 task_isolation_v1，无法开启强制临时配置。"],
    [/^Use \`my-ego policy set.*$/i, () => "点击“保存设置”或在终端运行 my-ego policy set <full|guarded> 即可同步当前与已保存的默认模式。"],
    [/^Connection detail:\\s*(.*)$/i, (m) => "连接详情：" + m[1]],
  ];

  function localizeServerHint(raw) {
    const text = String(raw || "");
    if (!text || i18n.getLang() !== "zh") return text;
    for (const [re, fmt] of ZH_SERVER_HINT_RULES) {
      const m = text.match(re);
      if (m) return fmt(m);
    }
    return text;
  }

  function formatReason(raw) {
    if (!raw) return t("reasonHumanPaused");
    const key = REASON_KEYS[raw];
    return key ? t(key) : String(raw);
  }

  const USER_WINDOW_NAME_RE = /^user\\s*window(?:\\s*#?\\s*\\d+)?$/i;
  const GENERIC_TASK_NAME_RE = /^task(?:\\s*space)?(?:\\s*#?\\s*\\d+)?$/i;

  function classifySpace(s) {
    const isRevokedPause = Boolean(s.revokedByPause || s.taskState === "revoked_by_pause");
    const isRevoked = Boolean((s.revoked || s.taskState === "revoked") && !isRevokedPause);
    const isAgent = !isRevokedPause && !isRevoked && s.ownership === "agent";
    const rawName = typeof s.name === "string" ? s.name.trim() : "";
    const isUserWindowName = USER_WINDOW_NAME_RE.test(rawName);
    const isDelegated = s.ownership === "agentDelegatedToUser" || (Boolean(s.userControlReason) && s.createdBy !== "user" && s.createdBy !== "human");
    const isUserWindow = !isRevokedPause && !isRevoked && !isAgent && (
      s.createdBy === "user" ||
      s.createdBy === "human" ||
      (isUserWindowName && s.createdBy !== "agent") ||
      (s.ownership === "user" && !isDelegated)
    );
    const kind = isRevokedPause
      ? "revoked_pause"
      : isRevoked
        ? "revoked"
        : isUserWindow
          ? "human_window"
          : isAgent
            ? "agent"
            : "human_task";
    return { kind, isUserWindow, isAgent, isRevokedPause, isRevoked };
  }

  function formatShortId(id) {
    const raw = String(id ?? "").trim();
    if (!raw) return "";
    if (raw.length <= 5) return "#" + raw;
    return "#…" + raw.slice(-4);
  }

  function stripDuplicateTrailingId(name, id) {
    let clean = String(name || "").trim();
    const rawId = String(id ?? "").trim();
    if (!clean) return "";
    if (rawId) {
      const escaped = rawId.replace(/[.*+?^$\{\}()|[\\]\\\\]/g, "\\\\$&");
      clean = clean.replace(new RegExp("\\\\s+#?" + escaped + "$"), "").trim();
    }
    return clean;
  }

  function formatSpaceDisplay(s, cls) {
    const rawId = String(s.id ?? "").trim();
    const shortId = formatShortId(rawId);
    const rawName = typeof s.name === "string" ? s.name.trim() : "";
    const isUserWindowName = USER_WINDOW_NAME_RE.test(rawName);
    if (cls.isUserWindow) {
      const customName = isUserWindowName ? "" : stripDuplicateTrailingId(rawName, rawId);
      const label = customName || t("humanWindowName");
      const fullTitle = (rawName || t("humanWindowName")) + (rawId && (!rawName || !rawName.endsWith("#" + rawId)) ? " #" + rawId : "");
      return { label, shortId, rawId, fullTitle, plainName: label + (shortId ? " " + shortId : "") };
    }
    const cleanName = stripDuplicateTrailingId(rawName, rawId);
    const isGenericTaskName = GENERIC_TASK_NAME_RE.test(cleanName);
    const label = !cleanName || isGenericTaskName ? t("defaultTaskName") : cleanName;
    const fullTitle = (rawName || t("defaultTaskName")) + (rawId && (!rawName || !rawName.endsWith("#" + rawId)) ? " #" + rawId : "");
    return { label, shortId, rawId, fullTitle, plainName: label + (shortId ? " " + shortId : "") };
  }

  function computeSpaceBreakdown(spaces) {
    let humanWindows = 0, agentTasks = 0, takenOver = 0, revokedPause = 0, revokedOther = 0;
    for (const s of spaces) {
      const cls = classifySpace(s);
      if (cls.isUserWindow) humanWindows += 1;
      else if (cls.isAgent) agentTasks += 1;
      else if (cls.isRevokedPause) revokedPause += 1;
      else if (cls.isRevoked) revokedOther += 1;
      else takenOver += 1;
    }
    return { humanWindows, agentTasks, takenOver, revokedPause, revokedOther, stopped: revokedPause + revokedOther };
  }

  function formatSpacesBadge(spaces) {
    if (!spaces.length) return t("countSummary", { count: 0 });
    const b = computeSpaceBreakdown(spaces);
    const parts = [];
    if (b.agentTasks > 0) parts.push(b.agentTasks === 1 ? t("badgeAgentOne") : t("badgeAgent", { count: b.agentTasks }));
    if (b.takenOver > 0) parts.push(b.takenOver === 1 ? t("badgeTakenOverOne") : t("badgeTakenOver", { count: b.takenOver }));
    if (b.stopped > 0) parts.push(b.stopped === 1 ? t("badgeStoppedOne") : t("badgeStopped", { count: b.stopped }));
    if (b.humanWindows > 0) parts.push(b.humanWindows === 1 ? t("badgeWindowOne") : t("badgeWindow", { count: b.humanWindows }));
    return parts.join(" · ");
  }

  function formatPolicyLabel(mode) {
    if (mode === "guarded") return t("policyGuarded");
    if (mode === "full") return t("policyFull");
    return t("valUnknown");
  }

  function formatTaskCounts(data, live) {
    if (!data.connected) return t("valUnavailableOffline");
    const spaces = Array.isArray(data.taskSpaces) ? data.taskSpaces : null;
    const b = spaces ? computeSpaceBreakdown(spaces) : null;
    const activeCount = typeof live.activeAgentSpaceCount === "number"
      ? live.activeAgentSpaceCount
      : b ? b.agentTasks : null;
    const revokedCount = typeof live.revokedByPauseCount === "number"
      ? live.revokedByPauseCount
      : b ? b.revokedPause : null;
    let base = "";
    if (activeCount !== null && revokedCount !== null) {
      base = t("valCounts", { active: activeCount, revoked: revokedCount });
    } else if (activeCount !== null) {
      base = t("valCountsActiveOnly", { active: activeCount });
    } else if (revokedCount !== null) {
      base = t("valCountsRevokedOnly", { revoked: revokedCount });
    } else {
      return t("valUnavailable");
    }
    if (!b) return base;
    const extras = [];
    if (b.takenOver > 0) extras.push(t("valCountTakenOver", { count: b.takenOver }));
    if (b.revokedOther > 0) extras.push(t("valCountRevokedOther", { count: b.revokedOther }));
    if (b.humanWindows > 0) extras.push(t("valCountWindows", { count: b.humanWindows }));
    return extras.length ? base + t("valCountSep") + extras.join(t("valCountSep")) : base;
  }

  function showStatus(id, key, vars, kind, rawFallback) {
    const rec = { key, vars: vars || null, kind: kind || "", raw: rawFallback || "" };
    if (id === "configStatus") lastConfigStatus = rec;
    else lastStatus = rec;
    UI.setStatus(id, key ? t(key, vars) : rawFallback || "", kind);
  }

  function replayMessages() {
    if (lastStatus.key || lastStatus.raw) UI.setStatus("spacesStatus", lastStatus.key ? t(lastStatus.key, lastStatus.vars) : lastStatus.raw, lastStatus.kind);
    if (lastConfigStatus.key || lastConfigStatus.raw) UI.setStatus("configStatus", lastConfigStatus.key ? t(lastConfigStatus.key, lastConfigStatus.vars) : lastConfigStatus.raw, lastConfigStatus.kind);
  }

  function updateDirtyBadge() {
    const badge = $("configDirtyBadge");
    const isDirty = dirty.autoGuard || dirty.defaultPolicy || dirty.domains || dirty.requireEphemeral;
    badge.classList.toggle("hidden", !isDirty);
    badge.textContent = isDirty ? t("unsavedBadge") : "";
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
  }

  function formatCompactUrl(raw) {
    const safeFull = UI.redactUrlForDisplay(raw);
    if (!safeFull) return { display: "", full: "" };
    try {
      const parsed = new URL(safeFull);
      const q = parsed.search && parsed.search.length > 1
        ? (parsed.search.includes("REDACTED") ? "?REDACTED" : "?...")
        : "";
      const h = parsed.hash && parsed.hash.includes("REDACTED") ? "#REDACTED" : "";
      return { display: parsed.origin + parsed.pathname + q + h, full: safeFull };
    } catch {
      return { display: safeFull, full: safeFull };
    }
  }

  function renderKvRows(container, rows) {
    UI.clear(container);
    for (const [k, v] of rows) {
      container.appendChild(UI.el("div", { className: "kv-row" }, UI.el("span", { className: "kv-key", text: k }), UI.el("span", { className: "kv-val", text: v })));
    }
  }

  function renderEmptyRow(text) {
    const tbody = $("spacesBody");
    UI.clear(tbody);
    tbody.appendChild(UI.el("tr", {}, UI.el("td", { colSpan: 6, className: "empty-cell", text })));
  }

  const renderLoadingTable = () => renderEmptyRow(t("emptyLoading"));

  function renderErrorState(message) {
    const connPill = $("connPill");
    connPill.className = "pill danger";
    connPill.textContent = t("connError");
    $("spacesCountBadge").textContent = "";
    renderEmptyRow(message);
    showStatus("spacesStatus", null, null, "err", message);
  }

  function renderTechnicalDetails(live, saved) {
    UI.setText("pipeLabel", BOOT_PIPE || t("valUnknown"));
    UI.setText("configLabel", BOOT_CONFIG_PATH || t("valUnknown"));
    UI.setText("techProtocolVal", live.protocolVersion !== null && live.protocolVersion !== undefined ? "v" + live.protocolVersion : t("valNA"));
    UI.setText("techUpdatedVal", saved.updatedAt || t("valNever"));
    const capsBox = $("techCapsVal");
    UI.clear(capsBox);
    const caps = Array.isArray(live.capabilities) ? live.capabilities : [];
    if (!caps.length) capsBox.textContent = t("techNone");
    else for (const cap of caps) capsBox.appendChild(UI.el("code", { text: cap }));
  }

  function renderSpacesTable(data, force) {
    const spaces = Array.isArray(data.taskSpaces) ? data.taskSpaces : [];
    const lang = i18n.getLang();
    const sig = JSON.stringify([data.connected, data.connectionErrorCode || "", data.connectionError || "", spaces.map((s) => [
      s.id, s.name, s.ownership, s.ownerRole, s.createdBy, s.taskState, s.revoked, s.revokedByPause, s.userControlReason, s.title, s.url,
      s.sensitiveMatch, s.autoGuarded, s.policyMode, s.policyLockedByHuman, s.isolation, s.ephemeral,
      s.captureNetwork && s.captureNetwork.enabled, s.captureNetwork && s.captureNetwork.entryCount, s.captureNetwork && s.captureNetwork.totalBytes,
    ])]);
    $("spacesCountBadge").textContent = formatSpacesBadge(spaces);
    if (!force && sig === lastSpacesSig && lang === lastSpacesLang) return;

    const tbody = $("spacesBody");
    const activeEl = document.activeElement;
    const focusKey = activeEl && tbody.contains(activeEl) && activeEl.dataset ? activeEl.dataset.focusKey : "";
    lastSpacesSig = sig;
    lastSpacesLang = lang;

    if (!spaces.length) {
      const msg = data.connected
        ? t("emptyConnected")
        : data.connectionErrorCode === "EGO_POLICY_BLOCKED"
          ? t("emptyAuth")
          : lang === "zh"
            ? t("emptyOffline")
            : data.connectionError || t("emptyOffline");
      renderEmptyRow(msg);
      return;
    }

    UI.clear(tbody);
    for (const s of spaces) {
      const cap = s.captureNetwork || { enabled: false, entryCount: 0, totalBytes: 0 };
      const urlInfo = formatCompactUrl(s.url);
      const cls = classifySpace(s);
      const isAgent = cls.isAgent;
      const isUserWindow = cls.isUserWindow;
      const isRevokedPause = cls.isRevokedPause;
      const isRevoked = cls.isRevoked;
      const isStopped = isRevokedPause || isRevoked;
      const isGuarded = s.policyMode === "guarded";
      const displayInfo = formatSpaceDisplay(s, cls);
      const profileLabel = !s.profileName ? "" : s.profileName === "Default" ? t("profileDefault") : s.profileName;

      const ownerCls = isStopped ? "danger" : isUserWindow || s.ownerRole === "human" ? "human" : "agent";
      const ownerIcon = isStopped ? "alert" : isUserWindow ? "window" : s.ownerRole === "human" ? "user" : "agent";
      const ownerLabel = isRevokedPause
        ? t("stateRevokedPause")
        : isRevoked
          ? t("stateRevoked")
          : isUserWindow
            ? t("ownerHumanWindow")
            : s.ownerRole === "human"
              ? t("ownerHuman")
              : t("ownerAgent");
      const bytesLabel = formatBytes(cap.totalBytes);
      const policyText = formatPolicyLabel(isGuarded ? "guarded" : "full") + (s.policyLockedByHuman ? " (" + t("policyLocked") + ")" : "");
      const rawTitle = typeof s.title === "string" ? s.title.trim() : "";
      const isGenericTitle = !rawTitle
        || USER_WINDOW_NAME_RE.test(rawTitle)
        || GENERIC_TASK_NAME_RE.test(rawTitle);
      const displayTitle = isGenericTitle
        ? (isUserWindow ? t("humanWindowTitleFallback") : displayInfo.label)
        : rawTitle;

      const tdSpace = UI.el("td", { dataset: { label: isUserWindow ? t("thWindow") : t("thSpace") } },
        UI.el("div", { className: "cell-title", title: displayInfo.fullTitle },
          displayInfo.label,
          displayInfo.shortId ? " " : null,
          displayInfo.shortId ? UI.el("span", { className: "space-id-tag", text: displayInfo.shortId, title: displayInfo.fullTitle }) : null
        ),
        profileLabel ? UI.el("div", { className: "cell-sub", text: profileLabel }) : null
      );
      const tdOwner = UI.el("td", { dataset: { label: t("thOwner") } },
        UI.el("span", { className: "pill " + ownerCls }, UI.icon(ownerIcon, { size: 12 }), ownerLabel),
        isUserWindow
          ? UI.el("div", { className: "cell-sub", text: t("humanWindowHint") })
          : s.userControlReason
            ? UI.el("div", { className: "cell-sub", text: t("reasonPrefix", { reason: formatReason(s.userControlReason) }) })
            : null
      );
      const tdTitle = UI.el("td", { dataset: { label: t("thContent") } },
        UI.el("div", { className: "cell-title", text: displayTitle }),
        urlInfo.display ? UI.el("div", { className: "task-url", title: urlInfo.full, text: urlInfo.display }) : null,
        s.sensitiveMatch ? UI.el("div", { className: "task-badges" },
          UI.el("span", { className: "pill warn" }, UI.icon("shield", { size: 12 }), t("sensitiveBadge", { rule: s.sensitiveMatch }) + (s.autoGuarded ? " (" + t("sensitiveAuto") + ")" : ""))
        ) : null
      );
      let tdPolicy;
      if (isUserWindow) {
        tdPolicy = UI.el("td", { dataset: { label: t("thPolicy") } },
          UI.el("span", { className: "pill", dataset: { policyMode: "human" } }, UI.icon("user", { size: 12 }), t("policyNotApplicable"))
        );
      } else {
        const iso = s.isolation === "ephemeral" || s.isolation === "shared"
          ? s.isolation
          : typeof s.ephemeral === "boolean" ? (s.ephemeral ? "ephemeral" : "shared") : "unknown";
        const isoCls = iso === "ephemeral" ? "accent" : iso === "shared" ? "warn" : "";
        const isoLabel = iso === "ephemeral" ? t("isoBadgeEphemeral") : iso === "shared" ? t("isoBadgeShared") : t("isoBadgeUnknown");
        tdPolicy = UI.el("td", { dataset: { label: t("thPolicy") } },
          UI.el("span", {
            className: "pill " + (isGuarded ? "guarded" : ""),
            dataset: { policyMode: isGuarded ? "guarded" : "full" },
          }, s.policyLockedByHuman ? UI.icon("lock", { size: 12 }) : null, policyText),
          UI.el("div", { className: "task-badges" },
            UI.el("span", { className: "pill " + isoCls, dataset: { isolation: iso } }, iso === "ephemeral" ? UI.icon("shield", { size: 12 }) : null, isoLabel)
          )
        );
      }
      const tdCap = isUserWindow && !cap.enabled && !(cap.entryCount > 0)
        ? UI.el("td", { title: t("capTitle"), dataset: { label: t("thCapture") } },
          UI.el("span", { className: "cell-sub", text: t("capNotApplicable") })
        )
        : UI.el("td", { title: t("capTitle"), dataset: { label: t("thCapture") } },
          UI.el("span", { className: "pill " + (cap.enabled ? "accent" : "") }, UI.el("span", { className: "dot" }), t(cap.enabled ? "capActive" : "capOff")),
          UI.el("div", { className: "cell-sub tabular", text: t("capCount", { count: cap.entryCount || 0 }) + (bytesLabel ? " · " + bytesLabel : "") })
        );

      const actionItems = [];
      if (isUserWindow) {
        actionItems.push(UI.el("span", { className: "human-only-note" }, UI.icon("user", { size: 12 }), t("humanOnlyBadge")));
      } else {
        actionItems.push(UI.el("button", {
          type: "button", className: isAgent ? "btn-sm btn-primary" : "btn-sm", disabled: !isAgent && isStopped,
          title: isAgent ? t("btnTakeOverTitle") : isStopped ? t("btnHandOffRevokedTitle") : t("btnHandOffTitle"),
          dataset: { focusKey: s.id + ":owner" }, onClick: () => runSpaceAction(s, isAgent ? "takeOver" : "handOff"),
        }, UI.icon(isAgent ? "user" : "agent", { size: 13 }), t(isAgent ? "btnTakeOver" : "btnHandOff")));
        actionItems.push(UI.el("button", {
          type: "button", className: "btn-sm", disabled: isStopped,
          title: isStopped ? t("btnPolicyRevokedTitle") : t("btnPolicyTitle"),
          dataset: { focusKey: s.id + ":policy" }, onClick: () => runSpaceAction(s, "togglePolicy"),
        }, UI.icon(isGuarded ? "unlock" : "shield", { size: 13 }), t(isGuarded ? "btnSetFull" : "btnSetGuarded")));
      }
      actionItems.push(UI.el("button", {
        type: "button", className: "btn-sm btn-danger-outline",
        title: isUserWindow ? t("btnCloseWindowTitle") : isStopped ? t("btnCloseRevokedTitle") : t("btnCloseTitle"),
        dataset: { focusKey: s.id + ":close" }, onClick: () => runSpaceAction(s, "close"),
      }, UI.icon("close", { size: 13 }), t("btnClose")));

      const rowCls = isUserWindow ? "is-human-window" : isStopped ? "is-revoked" : "";
      tbody.appendChild(UI.el("tr", { className: rowCls, dataset: { spaceId: displayInfo.rawId, spaceKind: cls.kind } }, tdSpace, tdOwner, tdTitle, tdPolicy, tdCap, UI.el("td", { className: "td-actions" }, UI.el("div", { className: "cell-actions" }, actionItems))));
    }

    if (focusKey) {
      const target = tbody.querySelector('[data-focus-key="' + focusKey + '"]');
      if (target && !target.disabled && typeof target.focus === "function") target.focus();
    }
  }

  function renderState(data, forceTable) {
    lastState = data;
    lastStateError = null;
    const live = data.liveHostState || {}, saved = data.savedPolicyState || {}, drift = data.drift || {};
    const connPill = $("connPill"), pausePill = $("pausePill"), heroCard = $("heroCard");
    const heroTitle = $("heroStateTitle"), heroDesc = $("heroStateDesc"), pauseBtn = $("pauseAllBtn"), resumeBtn = $("resumeAllBtn");
    const authRejected = !data.connected && data.connectionErrorCode === "EGO_POLICY_BLOCKED";

    connPill.className = "pill " + (data.connected ? "human" : authRejected ? "danger" : "guarded");
    connPill.textContent = t(data.connected ? "connOnline" : authRejected ? "connAuthError" : "connOffline");
    heroCard.className = "card hero-card";
    pauseBtn.className = "danger hero-primary-btn";
    resumeBtn.className = "btn-ok";

    if (!data.connected) {
      pausePill.className = "pill " + (authRejected ? "danger" : "guarded");
      pausePill.textContent = t("gateOffline");
      heroCard.classList.add(authRejected ? "is-paused" : "is-offline");
      heroTitle.textContent = t(authRejected ? "heroAuthTitle" : "heroOfflineTitle");
      heroDesc.textContent = t(authRejected ? "heroAuthDesc" : "heroOfflineDesc");
      resumeBtn.disabled = true;
      pauseBtn.disabled = true;
    } else if (live.hydrationRequired && !live.hydrated) {
      pausePill.className = "pill danger";
      pausePill.textContent = t("gateUnhydrated");
      heroCard.classList.add("is-unhydrated");
      heroTitle.textContent = t("heroUnhydratedTitle");
      heroDesc.textContent = t("heroUnhydratedDesc");
      resumeBtn.disabled = !live.nativePauseSupported;
      pauseBtn.disabled = false;
    } else if (live.nativePauseSupported && live.paused === true) {
      pausePill.className = "pill danger";
      pausePill.textContent = t("gatePaused");
      heroCard.classList.add("is-paused");
      heroTitle.textContent = t("heroPausedTitle");
      heroDesc.textContent = t("heroPausedDesc", { reason: formatReason(live.pauseReason) });
      resumeBtn.disabled = false;
      resumeBtn.className = "btn-primary hero-primary-btn";
      pauseBtn.className = "btn-danger-outline";
      pauseBtn.disabled = false;
    } else if (live.nativePauseSupported && live.paused === false) {
      pausePill.className = "pill human";
      pausePill.textContent = t("gateRunning");
      heroCard.classList.add("is-ok");
      heroTitle.textContent = t("heroRunningTitle");
      heroDesc.textContent = t("heroRunningDesc");
      resumeBtn.disabled = true;
      pauseBtn.disabled = false;
    } else {
      pausePill.className = "pill guarded";
      pausePill.textContent = t("gateLegacy");
      heroCard.classList.add("is-offline");
      heroTitle.textContent = t("heroLegacyTitle");
      heroDesc.textContent = t("heroLegacyDesc");
      resumeBtn.disabled = true;
      pauseBtn.disabled = false;
    }

    const pausedVal = live.paused === true ? t("valPausedYes") + " (" + formatReason(live.pauseReason) + ")" : live.paused === false ? t("valPausedNo") : t("valUnknown");
    const hydratedVal = live.hydrated === true ? t("valHydratedOk") : live.hydrated === false ? t("valNotHydrated") : t("valNA");
    const autoGuardVal = live.autoGuardEnabled === true ? t("valOnNative") : live.autoGuardEnabled === false ? t("valOff") : live.nativeAutoGuardSupported ? t("valUnknown") : t("valPolling");
    const cfgStatusMap = { default: t("valCfgDefault"), loaded: t("valCfgLoaded"), corrupt: t("valCfgCorrupt") };

    const isoLiveVal = data.connected && !live.taskIsolationSupported ? t("isoUnsupported") : live.requireEphemeral === true ? t("isoEnforced") : live.requireEphemeral === false ? t("isoSharedAllowed") : t("valUnknown");
    const isoSavedVal = saved.requireEphemeral === true ? t("isoEnforced") : saved.requireEphemeral === false ? t("isoSharedAllowed") : t("valUnknown");
    const spaces = Array.isArray(data.taskSpaces) ? data.taskSpaces : [];
    const sharedCount = typeof live.sharedAgentSpaceCount === "number"
      ? live.sharedAgentSpaceCount
      : spaces.filter((s) => s.ownership === "agent" && (s.isolation === "shared" || (s.isolation === undefined && s.ephemeral === false))).length;

    renderKvRows($("liveStateBody"), [
      [t("kvHost"), t(data.connected ? "valOnline" : "valOffline")],
      [t("kvPaused"), pausedVal],
      [t("kvHydrated"), hydratedVal],
      [t("kvDefaultPolicy"), formatPolicyLabel(live.defaultPolicy)],
      [t("kvIsolation"), isoLiveVal],
      [t("kvAutoGuard"), autoGuardVal],
      [t("kvCounts"), formatTaskCounts(data, live)],
    ]);
    renderKvRows($("savedStateBody"), [
      [t("kvConfigFile"), cfgStatusMap[saved.configStatus] || saved.configStatus || t("valUnknown")],
      [t("kvSavedPaused"), saved.paused ? t("valPausedYes") + " (" + formatReason(saved.pauseReason) + ")" : t("valPausedNo")],
      [t("kvSavedDefault"), formatPolicyLabel(saved.defaultPolicy)],
      [t("kvIsolation"), isoSavedVal],
      [t("kvSavedAutoGuard"), saved.autoGuardEnabled ? t("valOnRules", { count: saved.sensitiveDomainsCount ?? 0 }) : t("valOff")],
      [t("kvUpdated"), saved.updatedAt || t("valNever")],
    ]);

    $("liveStateCard").className = "panel-inset policy-card" + (drift.any ? " is-drift" : "");
    $("savedStateCard").className = "panel-inset policy-card" + (saved.configStatus === "corrupt" ? " is-corrupt" : drift.any ? " is-drift" : "");
    UI.setText("autoGuardModeLabel", t(!data.connected ? "modeOffline" : live.nativeAutoGuardSupported ? "modeNative" : "modePolling"));
    UI.setText("isolationModeLabel", t(!data.connected ? "isoModeOffline" : live.taskIsolationSupported ? "isoModeSupported" : "isoModeUnsupported"));
    const sharedWarn = $("sharedTasksWarn");
    if (data.connected && sharedCount > 0) {
      sharedWarn.className = "alert warn";
      UI.setText("sharedTasksWarnText", sharedCount === 1 ? t("sharedTasksWarnOne") : t("sharedTasksWarnText", { count: sharedCount }));
    } else {
      sharedWarn.className = "alert warn hidden";
      UI.setText("sharedTasksWarnText", "");
    }

    const driftFields = [drift.paused && t("driftPaused"), drift.defaultPolicy && t("driftDefaultPolicy"), drift.autoGuardEnabled && t("driftAutoGuard"), drift.requireEphemeral && t("driftIsolation")].filter(Boolean);
    const serverWarnings = Array.isArray(data.driftWarnings) ? data.driftWarnings.map(localizeServerHint) : [];
    const serverHints = Array.isArray(data.recoveryHints) ? data.recoveryHints.map(localizeServerHint) : [];
    const hints = [...(driftFields.length ? [t("driftSummary", { fields: driftFields.join(t("listSep")) })] : []), ...serverWarnings, ...serverHints];
    const banner = $("driftBanner"), list = $("hintsList");
    UI.clear(list);
    if (hints.length) {
      banner.className = "alert " + (saved.configStatus === "corrupt" || live.paused === true ? "danger" : "warn");
      for (const h of hints) list.appendChild(UI.el("li", { text: h }));
      $("warningsHeading").textContent = saved.configStatus === "corrupt" ? t("corruptTag") + " — " + t("warningsTitle") : drift.any ? t("driftTag") + " — " + t("warningsTitle") : t("warningsTitle");
    } else {
      banner.classList.add("hidden");
    }

    const sel = $("defaultPolicySel");
    if (data.liveDefaultPolicy && !dirty.defaultPolicy && document.activeElement !== sel) sel.value = data.liveDefaultPolicy;

    renderTechnicalDetails(live, saved);
    renderSpacesTable(data, Boolean(forceTable));
  }

  async function refreshState(forceFollowUp) {
    if (stateInFlight) { if (forceFollowUp) refreshQueued = true; return; }
    stateInFlight = true;
    const seq = ++stateSeq;
    try {
      const data = await api("/api/state");
      if (seq === stateSeq) renderState(data, false);
    } catch (err) {
      if (seq === stateSeq) { lastStateError = err.message || String(err); renderErrorState(lastStateError); }
    } finally {
      stateInFlight = false;
      if (refreshQueued) { refreshQueued = false; refreshState(false); }
    }
  }

  async function runSpaceAction(space, action) {
    const id = space.id;
    const cls = classifySpace(space);
    const displayInfo = formatSpaceDisplay(space, cls);
    const shortId = displayInfo.shortId || ("#" + id);
    if (action === "close") {
      const msg = cls.isUserWindow
        ? t("confirmCloseWindow", { id: shortId, name: displayInfo.label })
        : t("confirmClose", { id: shortId, name: displayInfo.label });
      if (!confirmAction(msg)) return showStatus("spacesStatus", "confirmCancelled", null, "");
    }
    if (action === "handOff" && !confirmAction(space.sensitiveMatch ? t("confirmHandOffSensitive", { id: shortId, rule: space.sensitiveMatch }) : t("confirmHandOff", { id: shortId }))) return showStatus("spacesStatus", "confirmCancelled", null, "");
    if (action === "togglePolicy" && space.policyMode === "guarded") {
      const detail = [space.sensitiveMatch && t("sensitiveBadge", { rule: space.sensitiveMatch }), space.policyLockedByHuman && t("policyLocked")].filter(Boolean).join(t("listSep"));
      if (!confirmAction(detail ? t("confirmRelaxLocked", { id: shortId, detail }) : t("confirmRelax", { id: shortId }))) return showStatus("spacesStatus", "confirmCancelled", null, "");
    }
    try {
      await api("/api/task-spaces/action", "POST", { taskSpaceId: id, action });
      showStatus("spacesStatus", cls.isUserWindow && action === "close" ? "msgActionOkWindow" : "msgActionOk", { id: shortId }, "ok");
      await refreshState(true);
    } catch (err) {
      showStatus("spacesStatus", "msgActionFail", { error: err.message }, "err");
    }
  }

  async function loadConfig() {
    const cfg = await api("/api/config");
    const hasReq = typeof cfg.requireEphemeral === "boolean";
    savedBaseline = {
      autoGuardEnabled: Boolean(cfg.autoGuardEnabled),
      defaultPolicy: cfg.defaultPolicy || "full",
      sensitiveDomains: Array.isArray(cfg.sensitiveDomains) ? cfg.sensitiveDomains.slice() : [],
      requireEphemeral: hasReq ? cfg.requireEphemeral : savedBaseline.requireEphemeral,
    };
    if (hasReq) hasKnownRequireEphemeral = true;
    if (!dirty.autoGuard) $("autoGuardChk").checked = savedBaseline.autoGuardEnabled;
    if (!dirty.defaultPolicy) $("defaultPolicySel").value = savedBaseline.defaultPolicy;
    if (!dirty.domains) $("sensitiveDomainsBox").value = savedBaseline.sensitiveDomains.join("\\n");
    if (!dirty.requireEphemeral && hasReq) $("requireEphemeralChk").checked = savedBaseline.requireEphemeral;
    updateDirtyBadge();
  }

  $("autoGuardChk").addEventListener("change", () => { dirty.autoGuard = $("autoGuardChk").checked !== savedBaseline.autoGuardEnabled; updateDirtyBadge(); });
  $("requireEphemeralChk").addEventListener("change", () => { dirty.requireEphemeral = $("requireEphemeralChk").checked !== savedBaseline.requireEphemeral; updateDirtyBadge(); });
  $("defaultPolicySel").addEventListener("change", () => { dirty.defaultPolicy = true; updateDirtyBadge(); });
  $("sensitiveDomainsBox").addEventListener("input", () => {
    const cur = $("sensitiveDomainsBox").value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean).join("\\n");
    dirty.domains = cur !== savedBaseline.sensitiveDomains.join("\\n");
    updateDirtyBadge();
  });

  $("refreshBtn").addEventListener("click", () => refreshState(true));
  $("newWindowBtn").addEventListener("click", async () => {
    const btn = $("newWindowBtn"); UI.setBusy(btn, true);
    try { await api("/api/open-window", "POST", {}); showStatus("spacesStatus", "msgWindowOk", null, "ok"); }
    catch (err) { showStatus("spacesStatus", "msgWindowFail", { error: err.message }, "err"); }
    finally { UI.setBusy(btn, false); }
  });
  $("pauseAllBtn").addEventListener("click", async () => {
    const btn = $("pauseAllBtn"); UI.setBusy(btn, true);
    try {
      const res = await api("/api/pause-all", "POST", {});
      if (res.nativePauseSupported) showStatus("spacesStatus", "msgPauseNativeOk", { count: res.pausedCount ?? 0 }, "ok");
      else showStatus("spacesStatus", "msgPauseLegacyWarn", { count: res.pausedCount ?? 0, warning: res.warning || "" }, "warn");
      await refreshState(true);
    } catch (err) { showStatus("spacesStatus", "msgPauseFail", { error: err.message }, "err"); }
    finally { UI.setBusy(btn, false); }
  });
  $("resumeAllBtn").addEventListener("click", async () => {
    if (!confirmAction(t("confirmResume"))) return showStatus("spacesStatus", "confirmCancelled", null, "");
    const btn = $("resumeAllBtn"); UI.setBusy(btn, true);
    try {
      const res = await api("/api/resume-all", "POST", {});
      if (res.hydrationRequired === true && res.hydrated === false) showStatus("spacesStatus", "msgResumeHydrationPending", null, "warn");
      else if (res.note && i18n.getLang() === "en") showStatus("spacesStatus", null, null, "ok", res.note);
      else showStatus("spacesStatus", "msgResumeOk", null, "ok");
      await refreshState(true);
    } catch (err) { showStatus("spacesStatus", "msgResumeFail", { error: err.message }, "err"); }
    finally { UI.setBusy(btn, false); }
  });
  $("saveConfigBtn").addEventListener("click", async () => {
    const nextAutoGuard = $("autoGuardChk").checked;
    const nextDefaultPolicy = $("defaultPolicySel").value;
    const nextRequireEphemeral = $("requireEphemeralChk").checked;
    const includeReq = dirty.requireEphemeral || hasKnownRequireEphemeral;
    const lines = $("sensitiveDomainsBox").value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
    if (savedBaseline.autoGuardEnabled && !nextAutoGuard && !confirmAction(t("confirmDisableAutoGuard"))) {
      $("autoGuardChk").checked = true;
      dirty.autoGuard = false;
      updateDirtyBadge();
      return showStatus("configStatus", "confirmCancelled", null, "");
    }
    const livePol = lastState && lastState.liveDefaultPolicy;
    if ((livePol === "guarded" || savedBaseline.defaultPolicy === "guarded") && nextDefaultPolicy === "full" && !confirmAction(t("confirmDefaultFull"))) {
      $("defaultPolicySel").value = "guarded";
      dirty.defaultPolicy = savedBaseline.defaultPolicy !== "guarded";
      updateDirtyBadge();
      return showStatus("configStatus", "confirmCancelled", null, "");
    }
    const liveReq = lastState && lastState.liveHostState && lastState.liveHostState.requireEphemeral;
    if (includeReq && (savedBaseline.requireEphemeral === true || liveReq === true) && !nextRequireEphemeral && !confirmAction(t("confirmDisableIsolation"))) {
      $("requireEphemeralChk").checked = true;
      dirty.requireEphemeral = savedBaseline.requireEphemeral !== true;
      updateDirtyBadge();
      return showStatus("configStatus", "confirmCancelled", null, "");
    }
    const payload = { autoGuardEnabled: nextAutoGuard, defaultPolicy: nextDefaultPolicy, sensitiveDomains: lines };
    if (includeReq) payload.requireEphemeral = nextRequireEphemeral;
    const btn = $("saveConfigBtn"); UI.setBusy(btn, true);
    try {
      const res = await api("/api/config", "POST", payload);
      const hasResReq = typeof res.requireEphemeral === "boolean";
      savedBaseline = {
        autoGuardEnabled: Boolean(res.autoGuardEnabled !== undefined ? res.autoGuardEnabled : nextAutoGuard),
        defaultPolicy: res.defaultPolicy || nextDefaultPolicy,
        sensitiveDomains: Array.isArray(res.sensitiveDomains) ? res.sensitiveDomains.slice() : lines,
        requireEphemeral: hasResReq ? res.requireEphemeral : savedBaseline.requireEphemeral,
      };
      if (hasResReq) hasKnownRequireEphemeral = true;
      dirty.autoGuard = dirty.defaultPolicy = dirty.domains = dirty.requireEphemeral = false;
      $("autoGuardChk").checked = savedBaseline.autoGuardEnabled;
      $("defaultPolicySel").value = savedBaseline.defaultPolicy;
      $("sensitiveDomainsBox").value = savedBaseline.sensitiveDomains.join("\\n");
      if (hasResReq) $("requireEphemeralChk").checked = savedBaseline.requireEphemeral;
      updateDirtyBadge();
      const noteKey = res.browserOffline ? "saveNoteOffline" : res.autoGuardApplied === false ? "saveNotePolling" : "saveNoteLive";
      showStatus("configStatus", "msgSaveOk", { note: t(noteKey) }, res.browserOffline ? "warn" : "ok");
      await refreshState(true);
    } catch (err) {
      if (includeReq && nextRequireEphemeral !== savedBaseline.requireEphemeral) {
        $("requireEphemeralChk").checked = savedBaseline.requireEphemeral;
        dirty.requireEphemeral = false;
        updateDirtyBadge();
      }
      showStatus("configStatus", includeReq && nextRequireEphemeral && !savedBaseline.requireEphemeral ? "isoEnableFail" : "msgSaveFail", { error: err.message }, "err");
    } finally { UI.setBusy(btn, false); }
  });

  i18n.bindSwitch(document);
  document.title = t("pageTitle");
  renderTechnicalDetails({}, {});
  renderLoadingTable();
  loadConfig().catch((err) => showStatus("configStatus", "msgLoadConfigFail", { error: err.message }, "err")).then(() => refreshState(false));
  window.setInterval(() => refreshState(false), 3000);
})();`;

/**
 * Renders the standalone HTML for the `my-ego` Control Panel.
 * @param {{ token: string, browserPipe: string, configPath: string }} params
 * @returns {string}
 */
export function renderDashboardHtml({ token, browserPipe, configPath }) {
  const safePipe = browserPipe || "";
  const safeConfig = configPath || "";
  const bodyHtml = `
    <noscript>
      <div class="noscript-banner">
        <strong>JavaScript is required for live controls.</strong> Enable scripts in this local page, or use the CLI: <code>.\\my-ego.cmd status</code>, <code>.\\my-ego.cmd pause</code>, <code>.\\my-ego.cmd resume</code>.
        <br>此控制面板的实时操作需要启用脚本。也可在终端使用 <code>.\\my-ego.cmd status</code>、<code>.\\my-ego.cmd pause</code>、<code>.\\my-ego.cmd resume</code>。
      </div>
    </noscript>

    <header class="topbar">
      <div class="topbar-brand">
        ${renderBrandMark({ size: 30, title: "my-ego" })}
        <div class="topbar-titles">
          <div class="topbar-title-row">
            <h1 data-i18n="pageTitle">my-ego Control Panel</h1>
            <span id="connPill" class="pill" data-i18n="connConnecting">Connecting</span>
            <span id="pausePill" class="pill" data-i18n="gateUnknown">Checking</span>
          </div>
        </div>
      </div>
      <div class="topbar-actions">${renderLangSwitch({ defaultLang: "en" })}</div>
    </header>

    <section id="heroCard" class="card hero-card" data-i18n-aria-label="heroAria" aria-label="Primary controls">
      <div class="hero-bar">
        <div class="hero-summary">
          <div id="heroStateTitle" class="hero-title" data-i18n="heroLoadingTitle">Checking status</div>
          <p id="heroStateDesc" class="card-desc" data-i18n="heroLoadingDesc">Connecting to your local browser and loading active tasks.</p>
        </div>
        <div class="hero-actions">
          <button id="pauseAllBtn" class="danger hero-primary-btn" type="button" data-i18n-title="btnPauseAllTitle">${renderIcon("pause", { size: 15 })}<span data-btn-label data-i18n="btnPauseAll">Pause all tasks</span></button>
          <button id="resumeAllBtn" class="btn-ok" type="button" disabled data-i18n-title="btnResumeAllTitle">${renderIcon("play", { size: 14 })}<span data-btn-label data-i18n="btnResumeAll">Resume tasks</span></button>
          <div class="hero-secondary-group">
            <button id="refreshBtn" type="button" data-i18n-title="btnRefreshTitle">${renderIcon("refresh", { size: 14 })}<span data-btn-label data-i18n="btnRefresh">Refresh</span></button>
            <button id="newWindowBtn" type="button" data-i18n-title="btnNewWindowTitle">${renderIcon("window", { size: 14 })}<span data-btn-label data-i18n="btnNewWindow">New window</span></button>
          </div>
        </div>
      </div>
    </section>

    <div id="spacesStatus" class="status-line status-bar" role="status" aria-live="polite"></div>

    <div id="driftBanner" class="alert warn hidden" role="alert" aria-live="polite">
      <span class="alert-icon">${renderIcon("alert", { size: 16 })}</span>
      <div class="alert-content">
        <div id="warningsHeading" class="alert-title" data-i18n="warningsTitle">Attention &amp; recovery</div>
        <ul id="hintsList" class="hint-list"></ul>
      </div>
    </div>

    <section class="card">
      <div class="card-header"><div class="card-heading">
        <div class="card-title"><h2 data-i18n="tasksTitle">Tasks &amp; windows</h2><span id="spacesCountBadge" class="pill tabular"></span></div>
        <p class="card-desc" data-i18n="tasksDesc">Review your browser windows and automated tasks. Take over a task, adjust access mode, or close an item.</p>
      </div></div>
      <div class="table-wrap"><table class="data-table task-table">
        <thead><tr>
          <th data-i18n="thSpace">Task</th>
          <th data-i18n="thOwner">Control</th>
          <th data-i18n="thContent">Page / URL</th>
          <th data-i18n="thPolicy">Access</th>
          <th data-i18n="thCapture">Network log</th>
          <th data-i18n="thControls">Actions</th>
        </tr></thead>
        <tbody id="spacesBody"></tbody>
      </table></div>
    </section>

    <section class="card">
      <div class="card-header"><div class="card-heading">
        <div class="card-title">${renderIcon("sliders", { size: 16 })}<h2 data-i18n="policySectionTitle">Access limits &amp; sensitive-site protection</h2><span id="configDirtyBadge" class="pill warn hidden"></span></div>
        <p class="card-desc" data-i18n="policySectionDesc">Compare what is active right now with saved settings, and manage auto-restriction rules.</p>
      </div></div>
      <div class="alert warn">
        <span class="alert-icon">${renderIcon("info", { size: 16 })}</span>
        <div class="alert-content">
          <p id="policyLimitNotice" class="policy-limit-note" data-i18n="policyLimitNotice">Restricted mode only limits some automation tools and cannot guarantee blocking every payment or action. For banking, payments, or account security, take over the task or click Pause all tasks.</p>
        </div>
      </div>
      <div class="section-split">
        <div id="liveStateCard" class="panel-inset policy-card"><h3 data-i18n="liveCardTitle">Current status</h3><div id="liveStateBody" class="kv-list"></div></div>
        <div id="savedStateCard" class="panel-inset policy-card"><h3 data-i18n="savedCardTitle">Saved settings</h3><div id="savedStateBody" class="kv-list"></div></div>
      </div>
      <div class="config-controls">
        <label class="check-row"><input type="checkbox" id="autoGuardChk"><span data-i18n="autoGuardLabel">Automatically switch matching tasks to Restricted</span></label>
        <label class="check-row"><input type="checkbox" id="requireEphemeralChk"><span data-i18n="isoRuleLabel">Require temporary profile for new tasks</span></label>
        <label class="config-select-row"><span data-i18n="defaultPolicyLabel">Default mode for new tasks:</span><select id="defaultPolicySel"><option value="full" data-i18n="optPolicyFull">Standard (no extra limits)</option><option value="guarded" data-i18n="optPolicyGuarded">Restricted (partial tool limits)</option></select></label>
      </div>
      <p class="muted"><span id="autoGuardModeLabel" data-i18n="modeChecking">Checking...</span></p>
      <p class="muted"><span id="isolationModeLabel" data-i18n="isoModeChecking">Checking isolation support...</span></p>
      <div id="sharedTasksWarn" class="alert warn hidden" role="alert" aria-live="polite"><span class="alert-icon">${renderIcon("alert", { size: 15 })}</span><div class="alert-content"><p id="sharedTasksWarnText" class="policy-limit-note"></p></div></div>
      <div class="field">
        <label class="field-label" for="sensitiveDomainsBox" data-i18n="domainsLabel">Sensitive domains or keywords (one per line)</label>
        <textarea id="sensitiveDomainsBox" data-i18n-placeholder="domainsPlaceholder" placeholder="bank&#10;paypal.com&#10;stripe.com"></textarea>
      </div>
      <div class="row">
        <button id="saveConfigBtn" class="btn-primary" type="button" data-i18n-title="btnSaveConfigTitle">${renderIcon("save", { size: 14 })}<span data-btn-label data-i18n="btnSaveConfig">Save settings</span></button>
        <div id="configStatus" class="status-line" role="status" aria-live="polite"></div>
      </div>
    </section>

    <details class="disclosure">
      <summary data-i18n="detailsSummary">Technical diagnostics</summary>
      <div class="disclosure-body"><div class="kv-list">
        <div class="kv-row"><span class="kv-key" data-i18n="techPipe">Control channel</span><code id="pipeLabel" class="kv-val"></code></div>
        <div class="kv-row"><span class="kv-key" data-i18n="techConfigPath">Config file</span><code id="configLabel" class="kv-val"></code></div>
        <div class="kv-row"><span class="kv-key" data-i18n="techProtocol">Protocol</span><span id="techProtocolVal" class="kv-val"></span></div>
        <div class="kv-row"><span class="kv-key" data-i18n="kvUpdated">Last saved</span><span id="techUpdatedVal" class="kv-val"></span></div>
        <div class="kv-row"><span class="kv-key" data-i18n="techCapabilities">Reported features</span><span id="techCapsVal" class="cap-list"></span></div>
      </div></div>
    </details>
  `;

  return renderPageShell({
    title: "my-ego Control Panel",
    bodyHtml,
    boot: { token, browserPipe: safePipe, configPath: safeConfig },
    pageScript: PAGE_SCRIPT,
    extraCss: CONTROL_CSS,
    lang: "en",
  });
}
