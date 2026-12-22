/**
 * Graphical Onboarding & Chrome Migration View (`setup-view.mjs`).
 * Standalone replacement for `renderOnboardHtml` in `onboard-ui.mjs`.
 * Imports ONLY `./ui-shared.mjs`. No automatic requests or side effects on load.
 */

import { renderBrandMark, renderIcon, renderLangSwitch, renderPageShell } from "./ui-shared.mjs";

const EXTRA_CSS = `
  .app-shell.narrow { max-width: 820px; }
  .topbar h1 { font-size: 20px; }
  .hero-card { padding: 24px; gap: 16px; }
  .hero-title { font-size: 17px; font-weight: 650; letter-spacing: -0.015em; line-height: 1.3; }
  .hero-desc { font-size: 14px; color: var(--text-secondary); line-height: 1.55; max-width: 66ch; }
  .hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .cta-btn { min-height: 44px; padding: 10px 22px; font-size: 14.5px; font-weight: 600; }
  .cli-block { display: flex; flex-direction: column; gap: 10px; }
  .cli-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  .cli-label { font-size: 12.5px; font-weight: 500; color: var(--muted); min-width: 132px; }
  .cli-row code { flex: 1 1 200px; padding: 5px 9px; min-width: 0; }
  .tech-divider { border: 0; border-top: 1px solid var(--border); margin: 4px 0; }
  .tech-meta { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; color: var(--muted); }
  .tech-meta code { overflow-wrap: anywhere; word-break: break-word; }
  .optional-group { display: flex; flex-direction: column; gap: 10px; }
  .optional-header { display: flex; flex-direction: column; gap: 3px; padding: 4px 2px 2px; }
  .optional-header h2 { font-size: 14.5px; font-weight: 650; color: var(--text); }
  .optional-header p { font-size: 13px; color: var(--muted); }
  details.optional-disclosure > summary { flex-wrap: wrap; gap: 8px 10px; padding: 12px 15px; }
  .optional-summary-main { display: inline-flex; align-items: center; gap: 9px; min-width: 0; flex: 1 1 180px; color: var(--text); font-weight: 600; font-size: 13.5px; }
  .optional-summary-meta { font-size: 12px; font-weight: 450; color: var(--muted); margin-left: auto; }
  .optional-disclosure .disclosure-body { gap: 12px; padding: 14px 16px 16px; }
  .conflict-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 260px; min-width: 0; }
  .conflict-row select { flex: 1 1 240px; min-width: 0; max-width: 100%; }
  .preview-box { border: 1px solid var(--accent-border); background: var(--accent-soft); border-radius: var(--radius); padding: 14px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .preview-box.has-warn { border-color: var(--warn-border); background: var(--warn-soft); }
  .preview-box.stale { border-color: var(--border-strong); background: var(--surface-subtle); }
  .preview-items { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
  .preview-item { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .preview-item-name { font-size: 12.5px; font-weight: 600; color: var(--text); }
  .preview-item-meta { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
  .secret-panel { border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--surface-subtle); padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .secret-value { font-family: var(--font-mono); font-size: 12.5px; padding: 6px 10px; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--surface); color: var(--text); overflow-wrap: anywhere; word-break: break-all; flex: 1 1 220px; min-width: 0; }
  .profile-card.is-previewed { border-color: var(--accent); }
  .bridge-metrics { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 14px; }
  .noscript-box { border: 1px solid var(--warn-border); background: var(--warn-soft); border-radius: var(--radius); padding: 12px 14px; font-size: 13px; color: var(--text); display: flex; flex-direction: column; gap: 6px; }
  .noscript-box strong { color: var(--warn); }
  @media (max-width: 680px) {
    .hero-card { padding: 18px; }
    .cta-btn { width: 100%; }
    .cli-label { min-width: 0; width: 100%; }
    .setup-wrap-btn { white-space: normal; text-align: center; }
    .optional-summary-meta { margin-left: 33px; width: calc(100% - 33px); }
    .conflict-row select { width: 100%; }
  }
`;

const BODY_HTML = `
  <header class="topbar">
    <div class="topbar-brand">
      ${renderBrandMark({ size: 30, title: "my-ego" })}
      <div class="topbar-titles">
        <div class="topbar-title-row">
          <h1 data-i18n="pageTitle">my-ego Setup</h1>
        </div>
        <p class="topbar-sub" data-i18n="pageSubtitle">Your local browser workspace, ready to launch.</p>
      </div>
    </div>
    <div class="topbar-actions">${renderLangSwitch({ defaultLang: "en", id: "langSwitch" })}</div>
  </header>

  <noscript>
    <div class="noscript-box">
      <strong>JavaScript is disabled</strong>
      <span>Interactive controls require JavaScript. You can still launch my-ego from the my-ego folder on Windows with <code>.\\my-ego.cmd window</code> (or <code>.\\my-ego.cmd start</code>), and open the dashboard with <code>.\\my-ego.cmd dashboard</code>. To avoid exporting passwords as plaintext CSV, sign in directly inside my-ego or use <code>chrome://password-manager/settings</code> manually.</span>
    </div>
  </noscript>

  <section class="card hero-card" aria-labelledby="cleanTitle">
    <div class="card-heading">
      <h2 id="cleanTitle" class="hero-title" data-i18n="cleanTitle">Start using my-ego</h2>
      <p class="hero-desc" data-i18n="cleanDesc">Open my-ego without importing data from other browsers. By default, automated tasks can use your my-ego sign-ins. To keep new tasks separate, require temporary profiles in the dashboard.</p>
    </div>
    <div class="hero-actions">
      <button id="startBrowserBtn" type="button" class="primary cta-btn" data-i18n-title="startBrowserTitle" title="Open a my-ego browser window using your existing profile without importing">${renderIcon("window", { size: 16 })}<span data-btn-label data-i18n="startBrowserBtn">Open my-ego Browser</span></button>
      <button id="openControlBtn" type="button" class="cta-btn" data-i18n-title="openControlTitle" title="Review automation access before starting a task">${renderIcon("sliders", { size: 16 })}<span data-btn-label data-i18n="openControlBtn">Open dashboard</span></button>
    </div>
    <div id="startBrowserStatus" class="status-line" role="status" aria-live="polite"></div>

    <details class="disclosure">
      <summary data-i18n="cliDisclosureSummary">Command-line shortcuts &amp; local details</summary>
      <div class="disclosure-body">
        <div class="cli-block">
          <div class="cli-row">
            <span class="cli-label" data-i18n="cliWindowLabel">Open a window:</span>
            <code id="cleanCmdCode">.\\my-ego.cmd window</code>
            <button id="copyCleanCmdBtn" type="button" class="btn-sm" data-i18n-title="copyCleanCmdTitle" title="Copy Windows command to open a browser window">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyCmdBtn">Copy</span></button>
          </div>
          <div class="cli-row">
            <span class="cli-label" data-i18n="cliStartLabel">Start in background:</span>
            <code id="startCmdCode">.\\my-ego.cmd start</code>
            <button id="copyStartCmdBtn" type="button" class="btn-sm" data-i18n-title="copyStartCmdTitle" title="Copy Windows command to start my-ego">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyCmdBtn">Copy</span></button>
          </div>
          <div class="cli-row">
            <span class="cli-label" data-i18n="cliDashLabel">Open dashboard:</span>
            <code id="dashCmdCode">.\\my-ego.cmd dashboard</code>
            <button id="copyDashCmdBtn" type="button" class="btn-sm" data-i18n-title="copyDashCmdTitle" title="Copy Windows command to open the dashboard">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyCmdBtn">Copy</span></button>
          </div>
          <p class="muted" data-i18n="cliHint">On Windows, run these commands from the my-ego folder. No commands run automatically from this page.</p>
          <div id="cleanCmdStatus" class="status-line" role="status" aria-live="polite"></div>
        </div>
        <hr class="tech-divider">
        <div class="tech-meta">
          <div><span data-i18n="targetDirLabel">Profile data folder:</span> <code id="targetDir"></code></div>
          <p data-i18n="securityNote">This setup page runs only on your computer (127.0.0.1) with a temporary session token.</p>
        </div>
      </div>
    </details>
  </section>

  <section class="optional-group" aria-labelledby="optionalHeading">
    <div class="optional-header">
      <h2 id="optionalHeading" data-i18n="optionalSectionTitle">Optional setup &amp; import tools</h2>
      <p data-i18n="optionalSectionDesc">Skip all of these if you prefer a fresh start. Nothing runs or imports unless you choose to.</p>
    </div>

    <details id="section-profiles" class="disclosure optional-disclosure">
      <summary>
        <span class="optional-summary-main"><span class="step-num">1</span><span id="profilesTitle" data-i18n="profilesTitle">Import browser profiles</span></span>
        <span class="optional-summary-meta" data-i18n="profilesSummaryMeta">Bookmarks, history, preferences</span>
      </summary>
      <div class="disclosure-body">
        <p class="card-desc" data-i18n="profilesDesc">Scan Chrome, Edge, or Brave only when you click Scan. Source browsers are opened read-only; review the preview and confirm before anything is copied.</p>
        <div class="stack-sm">
          <span class="field-label" data-i18n="itemsLabel">Items to copy (none selected by default)</span>
          <div class="check-grid">
            <label class="check-card"><input type="checkbox" id="chkBookmarks"> <span data-i18n="itemBookmarks">Bookmarks</span></label>
            <label class="check-card"><input type="checkbox" id="chkHistory"> <span data-i18n="itemHistory">History (close source browser first)</span></label>
            <label class="check-card"><input type="checkbox" id="chkPreferences"> <span data-i18n="itemPreferences">Preferences &amp; search engines</span></label>
            <label class="check-card"><input type="checkbox" id="chkExtensions"> <span data-i18n="itemExtensions">Extension list (Web Store)</span></label>
          </div>
        </div>
        <div class="row-between">
          <div class="conflict-row">
            <label class="field-label" for="conflictStrategy" data-i18n="conflictLabel">If target profile exists:</label>
            <select id="conflictStrategy">
              <option value="auto" selected data-i18n="stratAuto">Safe auto (new profile for different source; backup on reimport)</option>
              <option value="new-profile" data-i18n="stratNew">Always create a new profile folder</option>
              <option value="backup" data-i18n="stratBackup">Back up existing files before replacing</option>
              <option value="skip" data-i18n="stratSkip">Skip conflicting files (keep existing)</option>
            </select>
          </div>
          <label class="check-row"><input type="checkbox" id="chkSetDefault"> <span data-i18n="setDefaultLabel">Set as default profile</span></label>
        </div>
        <div class="row">
          <button id="refreshProfilesBtn" type="button" data-i18n-title="scanProfilesTitle" title="Read-only scan of installed browser profiles">${renderIcon("refresh", { size: 14 })}<span data-btn-label data-i18n="scanProfilesBtn">Scan Browser Profiles</span></button>
          <span class="muted" id="scanHint" data-i18n="scanDeferredHint">Not scanned yet. Nothing is read until you click Scan.</span>
        </div>
        <div id="profilesGrid" class="profiles-grid hidden"></div>
        <div id="previewPanel" class="preview-box hidden" aria-live="polite"></div>
        <label class="check-card"><input type="checkbox" id="chkSyncConsent"><span data-i18n="consentLabel">I reviewed the preview above and consent to copying only the checked items into my separate my-ego profile folder. Changing any option resets this confirmation.</span></label>
        <div id="profileStatus" class="status-line pre" role="status" aria-live="polite"></div>
      </div>
    </details>

    <details id="section-cookies" class="disclosure optional-disclosure">
      <summary>
        <span class="optional-summary-main"><span class="step-num">2</span><span id="cookiesTitle" data-i18n="cookiesTitle">Transfer login sessions (Cookies)</span></span>
        <span class="optional-summary-meta" data-i18n="cookiesSummaryMeta">Optional · one-time transfer</span>
      </summary>
      <div class="disclosure-body">
        <p class="card-desc" data-i18n="cookiesDesc">my-ego does not read cookies from disk. Use the companion extension to choose specific sites and send them once over 127.0.0.1.</p>
        <div class="alert warn">
          <span class="alert-icon">${renderIcon("shield", { size: 16 })}</span>
          <div class="alert-content"><div class="alert-title" data-i18n="appBoundTitle">Why a one-time transfer is needed</div><div id="appBoundNotice"></div></div>
        </div>
        <div class="copy-row">
          <span class="field-label nowrap" data-i18n="extDirLabel">Extension folder:</span>
          <code id="extDirCode"></code>
          <button id="copyExtDirBtn" type="button" class="btn-sm" data-i18n-title="copyExtDirTitle" title="Copy unpacked extension path">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyPathBtn">Copy Path</span></button>
          <button id="openExtDirBtn" type="button" class="btn-sm" data-i18n-title="openExtDirTitle" title="Open extension folder in file explorer">${renderIcon("folder", { size: 14 })}<span data-btn-label data-i18n="openFolderBtn">Open Folder</span></button>
        </div>
        <div class="row-between">
          <div class="row">
            <button id="startBridgeBtn" class="primary setup-wrap-btn" type="button" data-i18n-title="startBridgeTitle" title="Start temporary localhost listener with a single-use token">${renderIcon("link", { size: 14 })}<span data-btn-label data-i18n="startBridgeBtn">Start One-Time Transfer</span></button>
            <button id="checkBridgeBtn" type="button" class="btn-subtle" data-i18n-title="checkBridgeTitle" title="Check current transfer status">${renderIcon("refresh", { size: 14 })}<span data-btn-label data-i18n="checkBridgeBtn">Check Status</span></button>
          </div>
          <div class="bridge-metrics">
            <span><span data-i18n="importedSitesLabel">Imported sites:</span> <span id="syncedCounter" class="counter">0</span></span>
            <span id="syncedCookiesLabel" class="muted"></span>
          </div>
        </div>
        <div id="bridgeSecretPanel" class="secret-panel hidden">
          <div class="kv-row"><span class="kv-key" data-i18n="bridgeUrlLabel">Local address</span><code id="bridgeUrlVal"></code></div>
          <div class="kv-row"><span class="kv-key" data-i18n="bridgePortLabel">Port</span><code id="bridgePortVal"></code></div>
          <div class="copy-row">
            <span class="field-label nowrap" data-i18n="bridgeTokenLabel">One-time token:</span>
            <span id="bridgeTokenVal" class="secret-value" aria-live="off"></span>
            <button id="toggleBridgeTokenBtn" type="button" class="btn-sm" aria-pressed="false" data-i18n-title="revealTokenTitle" title="Show or hide one-time token">${renderIcon("lock", { size: 14 })}<span data-btn-label data-i18n="revealTokenBtn">Reveal</span></button>
            <button id="copyBridgeTokenBtn" type="button" class="btn-sm" data-i18n-title="copyTokenTitle" title="Copy one-time token to clipboard">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyTokenBtn">Copy Token</span></button>
          </div>
          <p class="muted" data-i18n="bridgeTokenNote">Hidden by default. This one-time token expires after a single transfer or timeout. Load the extension folder unpacked in chrome://extensions, paste the port and token, and choose domains explicitly.</p>
        </div>
        <div id="bridgeCredentials" class="status-line pre" role="status" aria-live="polite"></div>
      </div>
    </details>

    <details id="section-passwords" class="disclosure optional-disclosure">
      <summary>
        <span class="optional-summary-main"><span class="step-num">3</span><span id="pwdTitle" data-i18n="pwdTitle">Password migration</span></span>
        <span class="optional-summary-meta" data-i18n="pwdSummaryMeta">Sign in directly recommended</span>
      </summary>
      <div class="disclosure-body">
        <p class="card-desc"><strong data-i18n="pwdRecPrefix">Recommended:</strong> <span data-i18n="pwdRecBody">Sign in directly inside my-ego instead of exporting passwords to disk.</span></p>
        <div class="alert warn">
          <span class="alert-icon">${renderIcon("alert", { size: 16 })}</span>
          <div class="alert-content">
            <div class="alert-title" data-i18n="pwdWarnTitle">Security Warning — Unencrypted CSV</div>
            <p data-i18n="pwdWarnBody">Exporting passwords from Chrome, Edge, or Brave writes an UNENCRYPTED PLAINTEXT CSV file that any user or program with file access can read. Avoid cloud-synced or shared folders, and permanently delete it immediately after import.</p>
          </div>
        </div>
        <p class="muted" data-i18n="pwdShredNote">my-ego never accepts password uploads or stores plaintext password files on disk, and automatically deletes any legacy my-ego-passwords-import.json file on startup.</p>
        <ol class="step-list">
          <li data-i18n="pwdStep1">Open chrome://password-manager/settings in your source browser and export passwords to a private local folder.</li>
          <li data-i18n="pwdStep2">Open chrome://password-manager/settings inside my-ego and import that CSV file.</li>
          <li data-i18n="pwdStep3">Permanently delete the plaintext CSV file immediately afterward.</li>
        </ol>
        <div class="row"><button id="copyPwdSettingsBtn" type="button" class="setup-wrap-btn" data-i18n-title="copyPwdTitle" title="Copy password manager settings URL">${renderIcon("copy", { size: 14 })}<span data-btn-label data-i18n="copyPwdBtn">Copy chrome://password-manager/settings</span></button></div>
        <div id="pwdGuideStatus" class="status-line" role="status" aria-live="polite"></div>
      </div>
    </details>

    <details id="section-widevine" class="disclosure optional-disclosure">
      <summary>
        <span class="optional-summary-main"><span class="step-num">4</span><span id="wvTitle" data-i18n="wvTitle">Widevine media playback</span></span>
        <span class="optional-summary-meta" data-i18n="wvSummaryMeta">Optional · licensing notice</span>
      </summary>
      <div class="disclosure-body">
        <p class="card-desc" data-i18n="wvLicenseDesc">Widevine CDM is proprietary licensed software. my-ego does not copy WidevineCdm from other browsers; use chrome://components or an officially licensed build for DRM playback.</p>
        <div class="row"><button id="refreshWidevineBtn" type="button" data-i18n-title="checkWvTitle" title="Read-only check for Widevine CDM presence">${renderIcon("refresh", { size: 14 })}<span data-btn-label data-i18n="checkWvBtn">Check Widevine Status</span></button></div>
        <div id="widevineStatus" class="status-line pre" role="status" aria-live="polite"></div>
      </div>
    </details>

    <details id="section-shortcuts" class="disclosure optional-disclosure">
      <summary>
        <span class="optional-summary-main"><span class="step-num">5</span><span id="scTitle" data-i18n="scTitle">Shortcuts &amp; startup</span></span>
        <span class="optional-summary-meta" data-i18n="scSummaryMeta">Optional · changes OS folders</span>
      </summary>
      <div class="disclosure-body">
        <p class="card-desc" data-i18n="scDesc">Optional convenience setup. Install Desktop and Start Menu shortcuts plus command-line wrappers, or add and remove the system tray helper in your Windows Startup folder.</p>
        <div class="row">
          <button id="installShortcutsBtn" class="primary setup-wrap-btn" type="button" data-i18n-title="installScTitle" title="Create Desktop and Start Menu shortcuts and command-line wrappers">${renderIcon("download", { size: 14 })}<span data-btn-label data-i18n="installScBtn">Install Shortcuts</span></button>
          <button id="enableAutostartBtn" class="setup-wrap-btn" type="button" data-i18n-title="enableAutoTitle" title="Add tray helper to Windows Startup folder">${renderIcon("play", { size: 14 })}<span data-btn-label data-i18n="enableAutoBtn">Start Tray with Windows</span></button>
          <button id="disableAutostartBtn" class="setup-wrap-btn" type="button" data-i18n-title="disableAutoTitle" title="Remove tray helper from Windows Startup folder">${renderIcon("close", { size: 14 })}<span data-btn-label data-i18n="disableAutoBtn">Remove from Startup</span></button>
        </div>
        <div id="shortcutStatus" class="status-line pre" role="status" aria-live="polite"></div>
      </div>
    </details>
  </section>
`;

const PAGE_SCRIPT = `(() => {
  "use strict";
  const ui = window.MyEgoUI;
  const boot = window.__MY_EGO_BOOT__ || {};
  const TOKEN = ui.takeToken(boot);
  try { delete window.__MY_EGO_BOOT__; } catch {}
  const api = ui.createApiClient(TOKEN);
  const PWD_URL = "chrome://password-manager/settings";
  const CMD_WINDOW = ".\\\\my-ego.cmd window";
  const CMD_START = ".\\\\my-ego.cmd start";
  const CMD_DASH = ".\\\\my-ego.cmd dashboard";
  const ITEM_IDS = [["chkBookmarks", "bookmarks"], ["chkHistory", "history"], ["chkPreferences", "preferences"], ["chkExtensions", "extensions"]];

  const T = {
    pageTitle: ["my-ego Setup", "my-ego 设置"],
    pageSubtitle: ["Your local browser workspace, ready to launch.", "本地独立浏览器环境，打开即可使用。"],
    cleanTitle: ["Start using my-ego", "开始使用 my-ego"],
    cleanDesc: ["Open my-ego without importing data from other browsers. By default, automated tasks can use your my-ego sign-ins. To keep new tasks separate, require temporary profiles in the dashboard.", "打开 my-ego，不会自动导入其他浏览器的数据。自动化任务默认可用你在 my-ego 里的登录状态。如需隔离，请在控制台开启“新建任务须使用临时配置”。"],
    startBrowserBtn: ["Open my-ego Browser", "打开 my-ego 浏览器"],
    openControlBtn: ["Open dashboard", "打开控制台"],
    openControlTitle: ["Review automation access before starting a task", "在开始任务前检查自动化权限"],
    openControlBusy: ["Opening dashboard...", "正在打开控制台…"],
    openControlOpened: ["Dashboard opened. Keep the setup process running while you adjust settings.", "已打开控制台。调整设置时，请保持设置程序运行。"],
    startBrowserTitle: ["Open a my-ego browser window using your existing profile without importing", "使用当前 my-ego 配置打开浏览器窗口，不导入任何数据"],
    startBrowserBusy: ["Opening browser window...", "正在打开浏览器窗口..."],
    startBrowserOpened: ["Browser window opened. You can start browsing right away.", "已打开 my-ego 浏览器窗口，现在可以开始使用。"],
    startBrowserAlreadyRunningOpened: ["my-ego was already running, and a browser window is now open.", "my-ego 已在运行，已为你打开浏览器窗口。"],
    startBrowserAlreadyRunning: ["my-ego is already running.", "my-ego 已在运行。"],
    startBrowserFailed: ["Could not open my-ego: {msg}", "无法打开 my-ego：{msg}"],
    cliDisclosureSummary: ["Command-line shortcuts & local details", "命令行与本地详情"],
    cliWindowLabel: ["Open a window:", "打开窗口："],
    cliStartLabel: ["Start in background:", "后台启动："],
    cliDashLabel: ["Open dashboard:", "打开控制台："],
    copyCmdBtn: ["Copy", "复制"],
    copyCleanCmdTitle: ["Copy Windows command to open a browser window", "复制打开窗口的 Windows 命令"],
    copyStartCmdTitle: ["Copy Windows command to start my-ego", "复制后台启动的 Windows 命令"],
    copyDashCmdTitle: ["Copy Windows command to open the dashboard", "复制打开控制台的 Windows 命令"],
    cliHint: ["On Windows, run these commands from the my-ego folder. No commands run automatically from this page.", "在 Windows 上请从 my-ego 目录运行上述命令；本页面不会自动执行任何命令。"],
    cmdCopied: ["Copied: {cmd}", "已复制：{cmd}"],
    cmdManual: ["Run in your terminal: {cmd}", "请在终端手动运行：{cmd}"],
    targetDirLabel: ["Profile data folder:", "浏览器配置目录："],
    securityNote: ["This setup page runs only on your computer (127.0.0.1) with a temporary session token.", "此设置页仅在本机（127.0.0.1）运行，并使用临时会话令牌保护。"],
    optionalSectionTitle: ["Optional setup & import tools", "可选迁移与设置"],
    optionalSectionDesc: ["Skip all of these if you prefer a fresh start. Nothing runs or imports unless you choose to.", "如果想从零开始，可以全部跳过。除非你主动操作，否则不会扫描或导入任何数据。"],
    profilesTitle: ["Import browser profiles", "导入浏览器配置"],
    profilesSummaryMeta: ["Bookmarks, history, preferences", "书签、历史、设置"],
    profilesDesc: ["Scan Chrome, Edge, or Brave only when you click Scan. Source browsers are opened read-only; review the preview and confirm before anything is copied.", "仅在你点击扫描时才会读取 Chrome、Edge 或 Brave。源浏览器保持只读，需先预览目标位置并勾选确认后才会复制。"],
    itemsLabel: ["Items to copy (none selected by default)", "选择要复制的项目（默认都不勾选）"],
    itemBookmarks: ["Bookmarks", "书签"],
    itemHistory: ["History (close source browser first)", "历史记录（请先关闭源浏览器）"],
    itemPreferences: ["Preferences & search engines", "偏好设置与搜索引擎"],
    itemExtensions: ["Extension list (Web Store)", "扩展列表（Web Store 元数据）"],
    conflictLabel: ["If target profile exists:", "目标配置已存在时："],
    stratAuto: ["Safe auto (new profile for different source; backup on reimport)", "安全自动（不同来源新建配置；同源重导先备份）"],
    stratNew: ["Always create a new profile folder", "始终新建配置目录"],
    stratBackup: ["Back up existing files before replacing", "替换前先备份已有文件"],
    stratSkip: ["Skip conflicting files (keep existing)", "跳过冲突文件（保留现有内容）"],
    setDefaultLabel: ["Set as default profile", "设为默认配置"],
    scanProfilesBtn: ["Scan Browser Profiles", "扫描浏览器配置"],
    scanProfilesTitle: ["Read-only scan of installed browser profiles", "只读扫描本机已安装浏览器的配置"],
    scanDeferredHint: ["Not scanned yet. Nothing is read until you click Scan.", "尚未扫描，点击按钮后才会读取本机浏览器配置。"],
    scanningProfiles: ["Scanning browser profiles (read-only)...", "正在只读扫描浏览器配置..."],
    scanDone: ["Found {count} profile(s). Pick items and click Preview before importing.", "发现 {count} 个配置。请先勾选项目并预览后再导入。"],
    noProfiles: ["No Chrome, Edge, or Brave profiles found.", "未发现 Chrome、Edge 或 Brave 配置。"],
    scanFailed: ["Failed to scan profiles: {msg}", "扫描失败：{msg}"],
    localProfile: ["Local profile", "本地配置"],
    metaLine: ["Bookmarks: {bm} · Web Store extensions: {ext}", "书签：{bm} · 商店扩展：{ext}"],
    yes: ["yes", "有"],
    no: ["no", "无"],
    previewBtn: ["Preview", "预览"],
    previewBtnTitle: ["Run read-only preview before importing", "导入前先执行只读预览"],
    importBtn: ["Import to my-ego", "导入到 my-ego"],
    importBtnTitle: ["Requires selected items, matching preview, and confirmation", "需先选择项目、完成预览并勾选确认"],
    previewLoading: ["Preparing read-only preview...", "正在生成只读预览..."],
    previewFailed: ["Preview failed: {msg}", "预览失败：{msg}"],
    previewTitle: ["Read-only preview — nothing written yet", "只读预览 — 尚未写入任何文件"],
    previewStale: ["Options changed. Preview again and re-confirm before importing.", "选项已更改，请重新预览并再次确认后再导入。"],
    previewProfile: ["Source profile", "源配置"],
    previewDest: ["Destination", "目标位置"],
    previewConflict: ["Conflict handling", "冲突处理"],
    previewNone: ["No conflict detected", "未检测到冲突"],
    previewCollision: ["Conflict: {reason}", "冲突：{reason}"],
    previewWarnings: ["Warnings", "注意事项"],
    previewNoItems: ["Select at least one item to preview an import plan.", "请至少勾选一项后再预览导入计划。"],
    consentLabel: ["I reviewed the preview above and consent to copying only the checked items into my separate my-ego profile folder. Changing any option resets this confirmation.", "我已查看上方预览，并同意仅将已勾选项目复制到独立的 my-ego 配置目录。修改任何选项都会重置此确认。"],
    consentResetHint: ["Options changed — confirmation was cleared. Preview again before importing.", "选项已更改，已取消确认。请重新预览后再导入。"],
    needPreviewFirst: ["Select items, click Preview on the profile, and confirm first.", "请先勾选项目、点击“预览”，并勾选确认。"],
    importingMsg: ["Importing {browser}/{profile}...", "正在导入 {browser}/{profile}..."],
    importNoOp: ["No files written: {msg}", "未写入任何文件：{msg}"],
    importDone: ["Imported {name} -> {target}{backups}{warnings}", "已导入 {name} -> {target}{backups}{warnings}"],
    importBackups: [" (backups: {count})", "（备份数：{count}）"],
    importWarnings: [" (warnings: {text})", "（提醒：{text}）"],
    importFailed: ["Import failed: {msg}", "导入失败：{msg}"],
    reason_same_source_reimport: ["same source reimport", "同源重新导入"],
    reason_cross_browser: ["different browser", "跨浏览器同名配置"],
    reason_different_source: ["different source profile", "不同源配置"],
    reason_existing_unowned_profile: ["existing unowned profile", "已有未标记配置"],
    strat_create: ["create new", "新建配置"],
    strat_new_profile: ["new profile folder", "新建配置目录"],
    strat_backup: ["backup then replace", "备份后替换"],
    strat_skip: ["skip conflicting files", "跳过冲突文件"],
    strat_overwrite: ["overwrite", "覆盖写入"],
    strat_none: ["no write", "不写入"],
    act_create: ["Create", "新建"],
    act_source_missing: ["Source missing", "源文件缺失"],
    act_skip_existing: ["Skip (keep existing)", "跳过（保留现有）"],
    act_backup_and_replace: ["Backup & replace", "备份并替换"],
    act_backup_and_update: ["Backup & update", "备份并更新"],
    act_overwrite: ["Overwrite", "覆盖"],
    act_disabled: ["Not selected", "未勾选"],
    act_none: ["No extensions", "无扩展"],
    itemMetaBytes: ["{action} · {bytes} B", "{action} · {bytes} 字节"],
    itemMetaExt: ["{action} · {count} ext ({conflicts} existing)", "{action} · {count} 个扩展（{conflicts} 个已存在）"],
    cookiesTitle: ["Transfer login sessions (Cookies)", "迁移登录状态（Cookie）"],
    cookiesSummaryMeta: ["Optional · one-time transfer", "可选 · 单次传输"],
    cookiesDesc: ["my-ego does not read cookies from disk. Use the companion extension to choose specific sites and send them once over 127.0.0.1.", "my-ego 不会从磁盘直接读取 Cookie。如需迁移，可在扩展中手动挑选网站，通过本机 127.0.0.1 一次性发送。"],
    appBoundTitle: ["Why a one-time transfer is needed", "为什么需要单次扩展传输"],
    appBoundDefault: ["On Windows, Chrome 127+ encrypts cookie databases with App-Bound Encryption (v20). my-ego never tries to bypass it; instead, you pick sites explicitly in the chrome-sync-bridge extension and send them once over 127.0.0.1 with a single-use token.", "在 Windows 上，Chrome 127+ 会加密保护磁盘上的 Cookie 数据库（App-Bound Encryption）。my-ego 不会尝试离线绕过或解密，而是由你在 chrome-sync-bridge 扩展中手动选择网站，并使用一次性令牌通过本机连接发送。"],
    extDirLabel: ["Extension folder:", "扩展目录："],
    copyPathBtn: ["Copy Path", "复制路径"],
    copyExtDirTitle: ["Copy unpacked extension path", "复制未打包扩展目录路径"],
    openFolderBtn: ["Open Folder", "打开目录"],
    openExtDirTitle: ["Open extension folder in file explorer", "在文件资源管理器中打开扩展目录"],
    startBridgeBtn: ["Start One-Time Transfer", "开始一次性传输"],
    startBridgeTitle: ["Start temporary localhost listener with a single-use token", "启动带一次性令牌的本地临时接收端"],
    checkBridgeBtn: ["Check Status", "检查状态"],
    checkBridgeTitle: ["Check current transfer status", "检查当前传输状态"],
    importedSitesLabel: ["Imported sites:", "已导入站点："],
    cookieCounts: ["({written} written, {failed} failed, {received} received)", "（成功 {written}，失败 {failed}，收到 {received}）"],
    bridgeUrlLabel: ["Local address", "本地地址"],
    bridgePortLabel: ["Port", "端口"],
    bridgeTokenLabel: ["One-time token:", "一次性令牌："],
    revealTokenBtn: ["Reveal", "显示"],
    hideTokenBtn: ["Hide", "隐藏"],
    revealTokenTitle: ["Show or hide one-time token", "显示或隐藏一次性令牌"],
    copyTokenBtn: ["Copy Token", "复制令牌"],
    copyTokenTitle: ["Copy one-time token to clipboard", "复制一次性令牌到剪贴板"],
    bridgeTokenNote: ["Hidden by default. This one-time token expires after a single transfer or timeout. Load the extension folder unpacked in chrome://extensions, paste the port and token, and choose domains explicitly.", "默认隐藏敏感令牌。该令牌在一次传输或超时后失效。请在 chrome://extensions 中加载未打包扩展，粘贴端口与令牌，并手动勾选需要迁移的域名。"],
    bridgeWaiting: ["Listening on 127.0.0.1:{port}. Waiting for the one-time transfer...", "正在监听 127.0.0.1:{port}，等待单次传输..."],
    bridgeStarted: ["Transfer listener ready on port {port}. Token is hidden above — click Reveal or Copy Token when ready.", "已在端口 {port} 启动接收。令牌默认隐藏，需要时点击“显示”或“复制令牌”。"],
    bridgePartial: ["Partial transfer: {written} written, {failed} failed. {err}", "部分导入失败：成功 {written}，失败 {failed}。{err}"],
    bridgeFailed: ["Last transfer did NOT succeed: {err}", "上次传输未成功：{err}"],
    bridgeOffline: ["Browser is not connected — cookies were NOT imported. {err}", "浏览器未连接，Cookie 未被导入。{err}"],
    bridgeDone: ["Imported cookies for: {domains}. Some sites may still require signing in again.", "已完成以下站点的 Cookie 导入：{domains}。部分网站可能仍需重新登录。"],
    bridgeIdle: ["Idle. Click Start One-Time Transfer when you want to send selected site cookies.", "当前空闲。需要迁移指定网站 Cookie 时，点击“开始一次性传输”。"],
    bridgeStartErr: ["Failed to start transfer listener: {msg}", "启动传输接收失败：{msg}"],
    bridgeStatusErr: ["Transfer status unavailable: {msg}", "无法获取传输状态：{msg}"],
    extCopied: ["Copied extension folder path.", "已复制扩展目录路径。"],
    extManual: ["Extension folder: {path}", "扩展目录：{path}"],
    extOpenOk: ["Opened extension folder.", "已请求打开扩展目录。"],
    extOpenErr: ["Open folder failed: {msg}", "打开目录失败：{msg}"],
    tokenCopied: ["Copied one-time token.", "已复制一次性令牌。"],
    tokenCopyErr: ["Clipboard unavailable. Click Reveal to copy the token manually.", "无法写入剪贴板，请点击“显示”手动复制。"],
    pwdTitle: ["Password migration", "密码迁移"],
    pwdSummaryMeta: ["Sign in directly recommended", "推荐直接登录"],
    pwdRecPrefix: ["Recommended:", "推荐做法："],
    pwdRecBody: ["Sign in directly inside my-ego instead of exporting passwords to disk.", "直接在 my-ego 中登录网站，不需要把密码导出为文件。"],
    pwdWarnTitle: ["Security Warning — Unencrypted CSV", "安全提醒 — 明文 CSV 文件风险"],
    pwdWarnBody: ["Exporting passwords from Chrome, Edge, or Brave writes an UNENCRYPTED PLAINTEXT CSV file that any user or program with file access can read. Avoid cloud-synced or shared folders, and permanently delete it immediately after import.", "从 Chrome、Edge 或 Brave 导出密码会生成一个未加密的明文 CSV 文件，任何能读取该文件的用户或程序都可以看到全部密码。请勿放入网盘同步或共享目录，导入后请立即永久删除。"],
    pwdShredNote: ["my-ego never accepts password uploads or stores plaintext password files on disk, and automatically deletes any legacy my-ego-passwords-import.json file on startup.", "my-ego 不接受密码文件上传，也不会在磁盘保存明文密码文件；启动时会自动粉碎并删除旧版 my-ego-passwords-import.json。"],
    pwdStep1: ["Open chrome://password-manager/settings in your source browser and export passwords to a private local folder.", "在源浏览器打开 chrome://password-manager/settings，将密码导出到私密本地目录。"],
    pwdStep2: ["Open chrome://password-manager/settings inside my-ego and import that CSV file.", "在 my-ego 中打开 chrome://password-manager/settings 并导入该 CSV 文件。"],
    pwdStep3: ["Permanently delete the plaintext CSV file immediately afterward.", "导入完成后，立即永久删除明文 CSV 文件。"],
    copyPwdBtn: ["Copy chrome://password-manager/settings", "复制 chrome://password-manager/settings"],
    copyPwdTitle: ["Copy password manager settings URL", "复制密码管理器设置地址"],
    pwdCopied: ["Copied chrome://password-manager/settings — paste it in both browsers.", "已复制 chrome://password-manager/settings，请在两个浏览器中打开。"],
    pwdManual: ["Open chrome://password-manager/settings in both browsers.", "请在源浏览器和 my-ego 中打开 chrome://password-manager/settings。"],
    wvTitle: ["Widevine media playback", "Widevine 媒体组件"],
    wvSummaryMeta: ["Optional · licensing notice", "可选 · 许可说明"],
    wvLicenseDesc: ["Widevine CDM is proprietary licensed software. my-ego does not copy WidevineCdm from other browsers; use chrome://components or an officially licensed build for DRM playback.", "Widevine CDM 属于专有授权组件。my-ego 不会从其他浏览器复制该组件；如需受保护流媒体播放，请使用 chrome://components 或官方授权版本。"],
    checkWvBtn: ["Check Widevine Status", "检查 Widevine 状态"],
    checkWvTitle: ["Read-only check for Widevine CDM presence", "只读检查本地 Widevine 组件状态"],
    wvIdle: ["Not checked yet. Click Check Widevine Status for a read-only local check.", "尚未检查。点击“检查 Widevine 状态”执行只读检测。"],
    wvChecking: ["Checking Widevine CDM (read-only)...", "正在只读检查 Widevine 组件..."],
    wvInstalled: ["Installed in my-ego ({version}). {hint}", "已在 my-ego 中检测到（{version}）。"],
    wvMissing: ["Not installed in my-ego. Copying from other browsers is disabled by default due to licensing. {hint}", "my-ego 中未安装 Widevine 组件；因许可限制，默认不会从其他浏览器复制。"],
    wvFailed: ["Widevine check failed: {msg}", "Widevine 检查失败：{msg}"],
    scTitle: ["Shortcuts & startup", "快捷方式与开机启动"],
    scSummaryMeta: ["Optional · changes OS folders", "可选 · 会修改系统目录"],
    scDesc: ["Optional convenience setup. Install Desktop and Start Menu shortcuts plus command-line wrappers, or add and remove the system tray helper in your Windows Startup folder.", "可在桌面和开始菜单创建快捷方式及命令行入口，或在 Windows 启动文件夹中添加或移除托盘助手。"],
    installScBtn: ["Install Shortcuts", "安装快捷方式"],
    installScTitle: ["Create Desktop and Start Menu shortcuts and command-line wrappers", "创建桌面与开始菜单快捷方式及命令行入口"],
    enableAutoBtn: ["Start Tray with Windows", "开机启动托盘助手"],
    enableAutoTitle: ["Add tray helper to Windows Startup folder", "将托盘助手加入 Windows 启动文件夹"],
    disableAutoBtn: ["Remove from Startup", "取消开机启动"],
    disableAutoTitle: ["Remove tray helper from Windows Startup folder", "从 Windows 启动文件夹移除托盘助手"],
    scDone: ["Installed shortcuts in {dir}", "已安装快捷方式：{dir}"],
    scErr: ["Shortcut install failed: {msg}", "快捷方式安装失败：{msg}"],
    autoOnDone: ["Tray startup enabled: {path}", "已开启开机启动：{path}"],
    autoOnErr: ["Enable startup failed: {msg}", "开启开机启动失败：{msg}"],
    autoOffDone: ["Removed tray helper from Startup folder.", "已从启动文件夹移除托盘助手。"],
    autoOffErr: ["Remove startup failed: {msg}", "取消开机启动失败：{msg}"],
    disconnected: ["Disconnected from local setup server: {msg}", "与本地设置服务连接断开：{msg}"],
  };
  const I18N = { en: {}, zh: {} };
  for (const [k, pair] of Object.entries(T)) { I18N.en[k] = pair[0]; I18N.zh[k] = pair[1]; }

  let profiles = [], hasScanned = false, scanning = false, startingBrowser = false;
  let previewSeq = 0, activePreview = null;
  let bridgeState = null, bridgeToken = "", tokenRevealed = false, bridgePollTimer = null, bridgePolling = false, widevineState = null;
  const msgs = {};

  const i18n = ui.createI18n(I18N, { onChange: renderAll });
  const t = i18n.t;
  const $ = (id) => document.getElementById(id);
  const labelOr = (prefix, raw) => { if (!raw) return ""; const k = prefix + raw, v = t(k); return v === k ? String(raw) : v; };
  const errText = (err) => { const msg = err && err.message ? err.message : String(err || ""); return err && typeof err.status !== "number" && /fetch|network|offline|disconnect/i.test(msg) ? t("disconnected", { msg }) : msg; };
  const setMsg = (elId, key, vars, kind, pre) => { msgs[elId] = { key, vars, kind, pre }; ui.setStatus(elId, t(key, vars), kind, { pre }); };
  const selectedItems = () => ITEM_IDS.filter(([id]) => $(id).checked).map(([, k]) => k);
  const profileKey = (p) => [p.browser, p.userDataDir, p.profileDir].join("|");
  const selectionSig = (p, items) => [profileKey(p), items.join(","), $("conflictStrategy").value, $("chkSetDefault").checked ? "1" : "0"].join("||");
  const canImport = (p) => { const items = selectedItems(); return Boolean(items.length && $("chkSyncConsent").checked && activePreview && !activePreview.stale && activePreview.signature === selectionSig(p, items)); };
  const syncImportButtons = () => { for (const b of document.querySelectorAll(".import-profile-btn")) b.disabled = !canImport({ browser: b.dataset.browser, userDataDir: b.dataset.userDataDir, profileDir: b.dataset.profileDir }); };

  function invalidateConsent(showHint) {
    const hadConsent = $("chkSyncConsent").checked, hadFresh = Boolean(activePreview && !activePreview.stale);
    $("chkSyncConsent").checked = false;
    if (hadFresh) { activePreview.stale = true; renderPreview(); }
    syncImportButtons();
    if (showHint && (hadConsent || hadFresh)) setMsg("profileStatus", "consentResetHint", null, "warn", true);
  }

  function renderProfiles() {
    const grid = ui.clear("profilesGrid");
    if (!hasScanned) { grid.classList.add("hidden"); return; }
    grid.classList.remove("hidden");
    if (!profiles.length) { grid.appendChild(ui.el("p", { className: "muted", text: t("noProfiles") })); return; }
    for (const p of profiles) {
      const isPrev = activePreview && !activePreview.stale && profileKey(activePreview.profile) === profileKey(p);
      const pBtn = ui.el("button", { type: "button", className: "btn-sm", title: t("previewBtnTitle"), onClick: () => runPreview(p, pBtn) }, ui.icon("info", { size: 13 }), ui.el("span", { "data-btn-label": "", text: t("previewBtn") }));
      const iBtn = ui.el("button", { type: "button", className: "btn-sm primary import-profile-btn", title: t("importBtnTitle"), disabled: !canImport(p), dataset: { browser: p.browser, userDataDir: p.userDataDir, profileDir: p.profileDir }, onClick: () => runImport(p, iBtn) }, ui.icon("download", { size: 13 }), ui.el("span", { "data-btn-label": "", text: t("importBtn") }));
      grid.appendChild(ui.el("div", { className: "profile-card" + (isPrev ? " is-previewed" : "") },
        ui.el("div", { className: "profile-card-head" }, ui.el("span", { className: "profile-card-title", text: p.name + " (" + p.profileDir + ")" }), ui.el("span", { className: "pill", text: String(p.browser || "").toUpperCase() })),
        ui.el("div", { className: "profile-card-meta" }, ui.el("span", { text: p.email || t("localProfile") }), ui.el("span", { text: t("metaLine", { bm: p.hasBookmarks ? t("yes") : t("no"), ext: p.extensionCount }) })),
        ui.el("div", { className: "profile-card-actions" }, pBtn, iBtn)));
    }
  }

  function renderPreview() {
    const panel = ui.clear("previewPanel");
    if (!activePreview) { panel.classList.add("hidden"); return; }
    const { profile: p, plan: pl, stale } = activePreview, warns = Array.isArray(pl.warnings) ? pl.warnings : [];
    panel.className = "preview-box" + (stale ? " stale" : warns.length ? " has-warn" : "");
    panel.appendChild(ui.el("div", { className: "row-between" },
      ui.el("strong", { text: t(stale ? "previewStale" : "previewTitle") }),
      ui.el("span", { className: "pill " + (pl.collisionDetected ? "warn" : "ok"), text: pl.collisionDetected ? t("previewCollision", { reason: labelOr("reason_", pl.collisionReason) }) : t("previewNone") })));
    panel.appendChild(ui.el("div", { className: "kv-list" },
      ui.el("div", { className: "kv-row" }, ui.el("span", { className: "kv-key", text: t("previewProfile") }), ui.el("span", { className: "kv-val", text: String(p.browser).toUpperCase() + " — " + p.name + " (" + p.profileDir + ")" })),
      ui.el("div", { className: "kv-row" }, ui.el("span", { className: "kv-key", text: t("previewDest") }), ui.el("code", { text: (pl.targetUserDataDir || boot.targetUserDataDir) + " / " + pl.resolvedTargetProfileDir })),
      ui.el("div", { className: "kv-row" }, ui.el("span", { className: "kv-key", text: t("previewConflict") }), ui.el("span", { className: "kv-val", text: labelOr("strat_", String(pl.effectiveStrategy || "none").replace(/-/g, "_")) }))));
    const grid = ui.el("div", { className: "preview-items" });
    const defs = [
      ["bookmarks", t("itemBookmarks"), (it) => t("itemMetaBytes", { action: labelOr("act_", it.action), bytes: it.sourceBytes || 0 })],
      ["history", t("itemHistory"), (it) => t("itemMetaBytes", { action: labelOr("act_", it.action), bytes: it.sourceBytes || 0 })],
      ["preferences", t("itemPreferences"), (it) => labelOr("act_", it.action)],
      ["extensions", t("itemExtensions"), (it) => t("itemMetaExt", { action: labelOr("act_", it.action), count: it.extensionCount || 0, conflicts: it.existingManifestCount || 0 })],
    ];
    for (const [key, label, fmt] of defs) {
      const it = pl.items && pl.items[key];
      if (it) grid.appendChild(ui.el("div", { className: "preview-item" }, ui.el("span", { className: "preview-item-name", text: label }), ui.el("span", { className: "preview-item-meta", text: fmt(it) })));
    }
    panel.appendChild(grid);
    if (warns.length) {
      const list = ui.el("ul", { className: "hint-list" });
      for (const w of warns) list.appendChild(ui.el("li", { text: w }));
      panel.appendChild(ui.el("div", { className: "stack-sm" }, ui.el("span", { className: "field-label", text: t("previewWarnings") }), list));
    }
  }

  function renderBridge() {
    const st = bridgeState || {};
    ui.setText("syncedCounter", String(st.syncedSitesCount || 0));
    ui.setText("syncedCookiesLabel", t("cookieCounts", { written: st.transferredCookiesCount || 0, failed: st.failedCookiesCount || 0, received: st.receivedCookiesCount || 0 }));
    const panel = $("bridgeSecretPanel");
    if (st.active && bridgeToken) {
      panel.classList.remove("hidden");
      ui.setText("bridgeUrlVal", ui.redactUrlForDisplay(st.url || ("http://127.0.0.1:" + st.port)));
      ui.setText("bridgePortVal", String(st.port || ""));
      ui.setText("bridgeTokenVal", tokenRevealed ? bridgeToken : "\\u2022".repeat(24));
      const tog = $("toggleBridgeTokenBtn"), lbl = tog.querySelector("[data-btn-label]");
      tog.setAttribute("aria-pressed", String(tokenRevealed));
      if (lbl) lbl.textContent = t(tokenRevealed ? "hideTokenBtn" : "revealTokenBtn");
    } else {
      panel.classList.add("hidden");
      ui.setText("bridgeTokenVal", "");
    }
  }

  function renderAll() {
    ui.setText("targetDir", boot.targetUserDataDir || "");
    ui.setText("extDirCode", boot.extensionDir || "");
    ui.setText("cleanCmdCode", CMD_WINDOW);
    ui.setText("startCmdCode", CMD_START);
    ui.setText("dashCmdCode", CMD_DASH);
    ui.setText("appBoundNotice", i18n.getLang() === "zh" ? t("appBoundDefault") : (boot.appBoundNote || t("appBoundDefault")));
    ui.setText("scanHint", hasScanned ? t("scanDone", { count: profiles.length }) : t("scanDeferredHint"));
    renderProfiles();
    renderPreview();
    renderBridge();
    if (!widevineState) ui.setStatus("widevineStatus", t("wvIdle"), "", { pre: true });
    else ui.setStatus("widevineStatus", t(widevineState.installedInMyEgo ? "wvInstalled" : "wvMissing", { version: widevineState.version || "?", hint: i18n.getLang() === "zh" ? "" : (widevineState.hint || "") }).trim(), widevineState.installedInMyEgo ? "ok" : "warn", { pre: true });
    for (const [id, m] of Object.entries(msgs)) {
      if (id === "widevineStatus" && widevineState) continue;
      ui.setStatus(id, t(m.key, m.vars), m.kind, { pre: m.pre });
    }
    if (!msgs.bridgeCredentials) ui.setStatus("bridgeCredentials", t("bridgeIdle"), "", { pre: true });
  }

  async function startBrowser(openControl = false) {
    if (startingBrowser) return;
    startingBrowser = true;
    const primary = openControl ? "openControlBtn" : "startBrowserBtn";
    const busy = openControl ? "openControlBusy" : "startBrowserBusy";
    const btn = $(primary);
    const secondary = $(openControl ? "startBrowserBtn" : "openControlBtn");
    secondary.disabled = true;
    ui.setBusy(btn, true, t(busy));
    setMsg("startBrowserStatus", busy, null, "info");
    try {
      const res = await api(openControl ? "/api/open-control" : "/api/start", "POST", {});
      if (openControl) {
        setMsg("startBrowserStatus", "openControlOpened", null, "ok");
      } else if (res && res.alreadyRunning) {
        setMsg("startBrowserStatus", res.opened === false ? "startBrowserAlreadyRunning" : "startBrowserAlreadyRunningOpened", null, "ok");
      } else {
        setMsg("startBrowserStatus", "startBrowserOpened", null, "ok");
      }
    } catch (err) {
      setMsg("startBrowserStatus", "startBrowserFailed", { msg: errText(err) }, "err", true);
    } finally {
      startingBrowser = false;
      ui.setBusy(btn, false, t(primary));
      secondary.disabled = false;
    }
  }

  async function loadProfiles() {
    if (scanning) return;
    scanning = true;
    const btn = $("refreshProfilesBtn");
    ui.setBusy(btn, true, t("scanningProfiles"));
    invalidateConsent(false);
    activePreview = null;
    renderPreview();
    setMsg("profileStatus", "scanningProfiles", null, "info");
    try {
      const data = await api("/api/profiles");
      profiles = Array.isArray(data.profiles) ? data.profiles : [];
      hasScanned = true;
      ui.setText("scanHint", t("scanDone", { count: profiles.length }));
      setMsg("profileStatus", profiles.length ? "scanDone" : "noProfiles", { count: profiles.length });
      renderProfiles();
    } catch (err) {
      hasScanned = false; profiles = [];
      ui.setText("scanHint", t("scanDeferredHint"));
      renderProfiles();
      setMsg("profileStatus", "scanFailed", { msg: errText(err) }, "err", true);
    } finally { scanning = false; ui.setBusy(btn, false, t("scanProfilesBtn")); syncImportButtons(); }
  }

  async function runPreview(p, btn) {
    const items = selectedItems(), mySeq = ++previewSeq;
    $("chkSyncConsent").checked = false;
    activePreview = null;
    for (const c of document.querySelectorAll(".profile-card.is-previewed")) c.classList.remove("is-previewed");
    renderPreview();
    syncImportButtons();
    ui.setBusy(btn, true);
    setMsg("profileStatus", "previewLoading", null, "info");
    try {
      const res = await api("/api/sync-profile/preview", "POST", { browser: p.browser, userDataDir: p.userDataDir, profileDir: p.profileDir, items, conflictStrategy: $("conflictStrategy").value });
      if (mySeq !== previewSeq) return;
      activePreview = { profile: p, signature: selectionSig(p, items), plan: res.plan, stale: false };
      renderPreview(); renderProfiles(); syncImportButtons();
      setMsg("profileStatus", items.length ? "previewTitle" : "previewNoItems", null, items.length ? "info" : "warn", true);
    } catch (err) {
      if (mySeq !== previewSeq) return;
      activePreview = null; $("chkSyncConsent").checked = false;
      renderPreview(); renderProfiles(); syncImportButtons();
      setMsg("profileStatus", "previewFailed", { msg: errText(err) }, "err", true);
    } finally { ui.setBusy(btn, false); }
  }

  async function runImport(p, btn) {
    const items = selectedItems();
    if (!canImport(p)) { setMsg("profileStatus", "needPreviewFirst", null, "err"); return; }
    ui.setBusy(btn, true);
    setMsg("profileStatus", "importingMsg", { browser: p.browser, profile: p.profileDir }, "info");
    try {
      const res = await api("/api/sync-profile", "POST", { browser: p.browser, userDataDir: p.userDataDir, profileDir: p.profileDir, items, consent: true, conflictStrategy: $("conflictStrategy").value, setAsDefault: $("chkSetDefault").checked });
      const r = res.report || {};
      $("chkSyncConsent").checked = false; activePreview = null; renderPreview();
      if (r.noOp || r.wroteAnything === false) setMsg("profileStatus", "importNoOp", { msg: (r.warnings || []).join("; ") }, "warn", true);
      else setMsg("profileStatus", "importDone", {
        name: r.profileName, target: r.targetProfileDir,
        backups: r.backups && r.backups.length ? t("importBackups", { count: r.backups.length }) : "",
        warnings: r.warnings && r.warnings.length ? t("importWarnings", { text: r.warnings.join("; ") }) : "",
      }, r.warnings && r.warnings.length ? "warn" : "ok", true);
    } catch (err) { setMsg("profileStatus", "importFailed", { msg: errText(err) }, "err", true); }
    finally { ui.setBusy(btn, false); renderProfiles(); syncImportButtons(); }
  }

  const stopPoll = () => { if (bridgePollTimer) { clearTimeout(bridgePollTimer); bridgePollTimer = null; } };
  async function refreshBridgeStatus(scheduleNext) {
    if (bridgePolling) return;
    bridgePolling = true;
    try {
      const st = await api("/api/cookie-bridge/status");
      bridgeState = st;
      if (st.active && st.token) bridgeToken = st.token; else if (!st.active) { bridgeToken = ""; tokenRevealed = false; }
      renderBridge();
      const written = st.transferredCookiesCount || 0, failed = st.failedCookiesCount || 0;
      if (st.active) {
        setMsg("bridgeCredentials", "bridgeWaiting", { port: st.port }, "info", true);
        if (scheduleNext) { stopPoll(); bridgePollTimer = setTimeout(() => refreshBridgeStatus(true), 1200); }
      } else {
        stopPoll();
        if (st.lastMode === "failed_offline") setMsg("bridgeCredentials", "bridgeOffline", { err: st.lastError || "" }, "err", true);
        else if (written > 0 && failed > 0) setMsg("bridgeCredentials", "bridgePartial", { written, failed, err: st.lastError || "" }, "warn", true);
        else if (st.lastError) setMsg("bridgeCredentials", "bridgeFailed", { err: st.lastError }, "err", true);
        else if (st.syncedSitesCount > 0) setMsg("bridgeCredentials", "bridgeDone", { domains: (st.domains || []).join(", ") }, "ok", true);
        else setMsg("bridgeCredentials", "bridgeIdle", null, "", true);
      }
    } catch (err) { stopPoll(); setMsg("bridgeCredentials", "bridgeStatusErr", { msg: errText(err) }, "err", true); }
    finally { bridgePolling = false; }
  }

  async function runBtnAction(id, fn) {
    const btn = $(id); ui.setBusy(btn, true);
    try { await fn(); } finally { ui.setBusy(btn, false); }
  }

  async function copyCommand(cmd) {
    const ok = await ui.copyText(cmd);
    setMsg("cleanCmdStatus", ok ? "cmdCopied" : "cmdManual", { cmd }, ok ? "ok" : "");
  }

  for (const id of [...ITEM_IDS.map(([i]) => i), "conflictStrategy", "chkSetDefault"]) {
    $(id).addEventListener("change", () => invalidateConsent(true));
  }
  $("chkSyncConsent").addEventListener("change", syncImportButtons);
  $("startBrowserBtn").addEventListener("click", () => startBrowser());
  $("openControlBtn").addEventListener("click", () => startBrowser(true));
  $("copyCleanCmdBtn").addEventListener("click", () => copyCommand(CMD_WINDOW));
  $("copyStartCmdBtn").addEventListener("click", () => copyCommand(CMD_START));
  $("copyDashCmdBtn").addEventListener("click", () => copyCommand(CMD_DASH));
  $("refreshProfilesBtn").addEventListener("click", loadProfiles);
  $("copyExtDirBtn").addEventListener("click", async () => { const ok = await ui.copyText(boot.extensionDir || ""); setMsg("bridgeCredentials", ok ? "extCopied" : "extManual", { path: boot.extensionDir || "" }, ok ? "ok" : ""); });
  $("openExtDirBtn").addEventListener("click", () => runBtnAction("openExtDirBtn", async () => {
    try { await api("/api/open-extension-folder", "POST", {}); setMsg("bridgeCredentials", "extOpenOk", null, "ok"); }
    catch (err) { setMsg("bridgeCredentials", "extOpenErr", { msg: errText(err) }, "err"); }
  }));
  $("startBridgeBtn").addEventListener("click", () => runBtnAction("startBridgeBtn", async () => {
    tokenRevealed = false;
    try {
      const res = await api("/api/cookie-bridge/start", "POST", {});
      bridgeToken = res.token || "";
      bridgeState = { ...(bridgeState || {}), active: true, url: res.url, port: res.port, token: res.token };
      renderBridge(); setMsg("bridgeCredentials", "bridgeStarted", { port: res.port }, "info", true);
      stopPoll(); bridgePollTimer = setTimeout(() => refreshBridgeStatus(true), 1000);
    } catch (err) { setMsg("bridgeCredentials", "bridgeStartErr", { msg: errText(err) }, "err", true); }
  }));
  $("checkBridgeBtn").addEventListener("click", () => refreshBridgeStatus(false));
  $("toggleBridgeTokenBtn").addEventListener("click", () => { tokenRevealed = !tokenRevealed; renderBridge(); });
  $("copyBridgeTokenBtn").addEventListener("click", async () => { if (!bridgeToken) return; const ok = await ui.copyText(bridgeToken); setMsg("bridgeCredentials", ok ? "tokenCopied" : "tokenCopyErr", null, ok ? "ok" : "warn"); });
  $("copyPwdSettingsBtn").addEventListener("click", async () => { const ok = await ui.copyText(PWD_URL); setMsg("pwdGuideStatus", ok ? "pwdCopied" : "pwdManual", null, ok ? "ok" : ""); });
  $("refreshWidevineBtn").addEventListener("click", async () => {
    const btn = $("refreshWidevineBtn"); ui.setBusy(btn, true, t("wvChecking")); ui.setStatus("widevineStatus", t("wvChecking"), "info");
    try { widevineState = await api("/api/widevine"); renderAll(); }
    catch (err) { widevineState = null; setMsg("widevineStatus", "wvFailed", { msg: errText(err) }, "err", true); }
    finally { ui.setBusy(btn, false, t("checkWvBtn")); }
  });
  $("installShortcutsBtn").addEventListener("click", () => runBtnAction("installShortcutsBtn", async () => {
    try { const res = await api("/api/shortcuts/install", "POST", {}); setMsg("shortcutStatus", "scDone", { dir: res.report?.shims?.binDir || "" }, "ok", true); }
    catch (err) { setMsg("shortcutStatus", "scErr", { msg: errText(err) }, "err", true); }
  }));
  $("enableAutostartBtn").addEventListener("click", () => runBtnAction("enableAutostartBtn", async () => {
    try { const res = await api("/api/autostart", "POST", { enabled: true }); setMsg("shortcutStatus", "autoOnDone", { path: res.shortcutPath || "OK" }, "ok", true); }
    catch (err) { setMsg("shortcutStatus", "autoOnErr", { msg: errText(err) }, "err", true); }
  }));
  $("disableAutostartBtn").addEventListener("click", () => runBtnAction("disableAutostartBtn", async () => {
    try { await api("/api/autostart", "POST", { enabled: false }); setMsg("shortcutStatus", "autoOffDone", null, "ok", true); }
    catch (err) { setMsg("shortcutStatus", "autoOffErr", { msg: errText(err) }, "err", true); }
  }));

  i18n.bindSwitch(document);
  renderAll();
})();`;

/**
 * Renders the standalone `my-ego` setup & optional browser migration page.
 * @param {{ token?: string, extensionDir?: string, targetUserDataDir?: string, appBoundNote?: string }} options
 * @returns {string}
 */
export function renderOnboardHtml({ token = "", extensionDir = "", targetUserDataDir = "", appBoundNote = "" } = {}) {
  return renderPageShell({
    title: "my-ego Setup",
    bodyHtml: BODY_HTML,
    boot: { token, extensionDir, targetUserDataDir, appBoundNote },
    pageScript: PAGE_SCRIPT,
    extraCss: EXTRA_CSS,
    lang: "en",
    narrow: true,
  });
}
