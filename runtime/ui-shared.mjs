/**
 * Shared design system, inline SVG brand/icon assets, safe SSR helpers, and
 * zero-dependency client runtime (`ui-shared.mjs`) for `my-ego` Phase 7 UI views
 * (`control-view.mjs` and `setup-view.mjs`).
 *
 * Security invariants:
 * - Zero remote assets, CDNs, or external fonts (system fonts only).
 * - Zero Web Storage (`localStorage` / `sessionStorage`) usage anywhere.
 * - Strict inline JSON escaping (`<`, `>`, `&`, U+2028, U+2029).
 * - All client DOM helpers use `textContent` / `createElementNS` (no `innerHTML`).
 * - Tokens are stripped from `window.location.search` via `history.replaceState`.
 * - Strictly compatible with CSP:
 *   `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';
 *    connect-src 'self'; img-src 'self' data:; frame-ancestors 'none';
 *    base-uri 'none'; form-action 'none'`
 */

/**
 * Escapes untrusted text for safe insertion into HTML element content or
 * quoted attribute values.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Serializes a JSON-compatible value so it can be embedded safely inside an
 * inline `<script>` tag. Escapes `<`, `>`, `&`, `\u2028`, and `\u2029`.
 * @param {unknown} data
 * @returns {string}
 */
export function escapeInlineJson(data) {
  const json = JSON.stringify(data === undefined ? null : data);
  return (json === undefined ? "null" : json)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * Alias for `escapeInlineJson` intended for page bootstrap payloads.
 * @param {unknown} data
 * @returns {string}
 */
export function serializeBoot(data) {
  return escapeInlineJson(data);
}

/**
 * Geometric 16x16 stroke-icon descriptors (no diagrams, zero external assets).
 * Each entry is an array of `[tagName, attributes]` tuples rendered cleanly
 * on both server (inline SVG string) and client (`createElementNS`).
 */
export const UI_ICONS = Object.freeze({
  refresh: Object.freeze([
    ["path", { d: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.5" }],
    ["path", { d: "M13.5 2.5v3h-3" }],
  ]),
  window: Object.freeze([
    ["rect", { x: "2", y: "3", width: "12", height: "10", rx: "1.8" }],
    ["path", { d: "M2 6.2h12" }],
    ["path", { d: "M8 8.3v2.8M6.6 9.7h2.8" }],
  ]),
  pause: Object.freeze([
    ["rect", { x: "4", y: "3", width: "3", height: "10", rx: "0.8" }],
    ["rect", { x: "9", y: "3", width: "3", height: "10", rx: "0.8" }],
  ]),
  play: Object.freeze([
    ["path", { d: "M5 3.3v9.4L12.5 8 5 3.3Z" }],
  ]),
  shield: Object.freeze([
    ["path", { d: "M8 2.2 13 4v4c0 3-2.1 4.9-5 5.8-2.9-.9-5-2.8-5-5.8V4l5-1.8Z" }],
    ["path", { d: "M6.1 8.1 7.4 9.4l2.7-2.8" }],
  ]),
  lock: Object.freeze([
    ["rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.5" }],
    ["path", { d: "M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" }],
  ]),
  unlock: Object.freeze([
    ["rect", { x: "3.5", y: "7", width: "9", height: "6.5", rx: "1.5" }],
    ["path", { d: "M5.5 7V5.2a2.5 2.5 0 0 1 4.6-1.3" }],
  ]),
  check: Object.freeze([
    ["path", { d: "M3.2 8.4 6.5 11.7l6.3-7" }],
  ]),
  alert: Object.freeze([
    ["path", { d: "M8 2.5 13.8 12.6a.7.7 0 0 1-.6 1H2.8a.7.7 0 0 1-.6-1L8 2.5Z" }],
    ["path", { d: "M8 6.4v3.2" }],
    ["path", { d: "M8 11.4h.01" }],
  ]),
  info: Object.freeze([
    ["circle", { cx: "8", cy: "8", r: "5.8" }],
    ["path", { d: "M8 7.3v3.5" }],
    ["path", { d: "M8 5.2h.01" }],
  ]),
  close: Object.freeze([
    ["path", { d: "M4.5 4.5 11.5 11.5M11.5 4.5l-7 7" }],
  ]),
  copy: Object.freeze([
    ["rect", { x: "5.5", y: "5.5", width: "8", height: "8", rx: "1.4" }],
    ["path", { d: "M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5" }],
  ]),
  folder: Object.freeze([
    ["path", { d: "M2.5 4.2a1.2 1.2 0 0 1 1.2-1.2h2.7l1.3 1.5h4.6a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V4.2Z" }],
  ]),
  chevron: Object.freeze([
    ["path", { d: "M6 3.8 10.2 8 6 12.2" }],
  ]),
  user: Object.freeze([
    ["circle", { cx: "8", cy: "5.3", r: "2.3" }],
    ["path", { d: "M3.2 13.2a4.8 4.8 0 0 1 9.6 0" }],
  ]),
  agent: Object.freeze([
    ["rect", { x: "3", y: "4.5", width: "10", height: "8", rx: "1.8" }],
    ["path", { d: "M8 2.2v2.3M5.8 8.3h.01M10.2 8.3h.01M6 10.6h4" }],
  ]),
  sliders: Object.freeze([
    ["path", { d: "M2.5 4.5h6M11 4.5h2.5M2.5 8h2M7 8h6.5M2.5 11.5h7.5M12.5 11.5h1" }],
    ["circle", { cx: "9.8", cy: "4.5", r: "1.3" }],
    ["circle", { cx: "5.8", cy: "8", r: "1.3" }],
    ["circle", { cx: "11.2", cy: "11.5", r: "1.3" }],
  ]),
  download: Object.freeze([
    ["path", { d: "M8 2.5v7.8M5 7.6 8 10.6l3-3M3 13h10" }],
  ]),
  globe: Object.freeze([
    ["circle", { cx: "8", cy: "8", r: "5.7" }],
    ["path", { d: "M2.5 8h11M8 2.3a8.8 8.8 0 0 1 2.2 5.7A8.8 8.8 0 0 1 8 13.7 8.8 8.8 0 0 1 5.8 8 8.8 8.8 0 0 1 8 2.3Z" }],
  ]),
  key: Object.freeze([
    ["circle", { cx: "5.8", cy: "8.2", r: "2.8" }],
    ["path", { d: "M8.6 8.2h5M11.6 8.2v2.2M13.5 8.2v1.6" }],
  ]),
  link: Object.freeze([
    ["path", { d: "M6.7 9.3a2.6 2.6 0 0 0 3.7 0l1.9-1.9a2.6 2.6 0 0 0-3.7-3.7L7.5 4.8" }],
    ["path", { d: "M9.3 6.7a2.6 2.6 0 0 0-3.7 0L3.7 8.6a2.6 2.6 0 0 0 3.7 3.7l1.1-1.1" }],
  ]),
  save: Object.freeze([
    ["path", { d: "M3.2 2.5h7.6l2.7 2.7v7.6a.7.7 0 0 1-.7.7H3.2a.7.7 0 0 1-.7-.7V3.2a.7.7 0 0 1 .7-.7Z" }],
    ["path", { d: "M5.2 2.5v3.2h5V2.5M5.2 13.5V9.2h5.6v4.3" }],
  ]),
});

/**
 * Renders a compact inline SVG icon by name.
 * @param {keyof typeof UI_ICONS} name
 * @param {{ size?: number, className?: string, label?: string }} [options]
 * @returns {string}
 */
export function renderIcon(name, options = {}) {
  const nodes = UI_ICONS[name];
  if (!nodes) return "";
  const size = Number.isFinite(options.size) ? options.size : 15;
  const cls = options.className
    ? `ui-icon ${escapeHtml(options.className)}`
    : "ui-icon";
  const a11y = options.label
    ? `role="img" aria-label="${escapeHtml(options.label)}"`
    : 'aria-hidden="true"';
  const body = nodes
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}="${escapeHtml(v)}"`)
        .join(" ");
      return `<${tag} ${attrStr}/>`;
    })
    .join("");
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" ${a11y}>${body}</svg>`;
}

/**
 * Original compact dark geometric brand mark for `my-ego`:
 * a grounded rounded frame containing an offset browser pane and restrained
 * teal focal diamond symbolizing shared human + agent control.
 */
export const BRAND_MARK_SVG = renderBrandMark();

/**
 * Renders the `my-ego` inline geometric brand mark.
 * @param {{ size?: number, title?: string, className?: string }} [options]
 * @returns {string}
 */
export function renderBrandMark(options = {}) {
  const size = Number.isFinite(options.size) ? options.size : 28;
  const cls = options.className
    ? `brand-mark ${escapeHtml(options.className)}`
    : "brand-mark";
  const a11y = options.title
    ? `role="img" aria-label="${escapeHtml(options.title)}"`
    : 'aria-hidden="true"';
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 28 28" fill="none" ${a11y}><rect x="1" y="1" width="26" height="26" rx="7" fill="var(--brand-bg, #18201e)" stroke="var(--brand-ring, #2d3a36)" stroke-width="1.2"/><rect x="6" y="7" width="16" height="14" rx="3" stroke="#e9eeec" stroke-width="1.6"/><path d="M6.6 11.2h14.8" stroke="#e9eeec" stroke-width="1.4"/><path d="M14 13.4l3.1 2.9L14 19.2l-3.1-2.9L14 13.4Z" fill="#38b2a6"/></svg>`;
}

/**
 * Renders the compact `EN | 中文` language switcher control.
 * Works purely in-memory with zero Web Storage usage.
 * @param {{ defaultLang?: "en" | "zh", id?: string }} [options]
 * @returns {string}
 */
export function renderLangSwitch(options = {}) {
  const active = options.defaultLang === "zh" ? "zh" : "en";
  const idAttr = options.id ? ` id="${escapeHtml(options.id)}"` : "";
  return `<div${idAttr} class="lang-switch" role="group" aria-label="Language"><button type="button" class="lang-btn" data-lang-choice="en" aria-pressed="${active === "en"}">EN</button><button type="button" class="lang-btn" data-lang-choice="zh" aria-pressed="${active === "zh"}">中文</button></div>`;
}

/**
 * Shared stylesheet for `control-view.mjs` and `setup-view.mjs`.
 * Light eggshell canvas, crisp white surfaces, restrained teal/green accent,
 * deep charcoal ink, cohesive dark mode via `prefers-color-scheme: dark`.
 * Zero gradients, zero remote assets, minimum 12px readable labels.
 */
export const UI_CSS = `
:root {
  color-scheme: light dark;
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;

  /* Light palette (default): warm eggshell canvas, crisp white surfaces, restrained teal */
  --bg: #f6f6f3;
  --surface: #ffffff;
  --surface-subtle: #efefeb;
  --surface-hover: #e6e6e0;
  --border: #dfdfd8;
  --border-strong: #c6c6bd;
  --text: #1c2220;
  --text-secondary: #434d49;
  --muted: #59635f;

  --brand-bg: #18201e;
  --brand-ring: #2d3a36;

  --accent: #0f766e;
  --accent-hover: #0b5f59;
  --accent-fg: #ffffff;
  --accent-soft: #e6f2f0;
  --accent-border: #99cbc4;

  --ok: #15693c;
  --ok-fg: #ffffff;
  --ok-soft: #e7f4ec;
  --ok-border: #a5d3b8;

  --warn: #8a5308;
  --warn-soft: #fbf2e1;
  --warn-border: #e5c994;

  --danger: #a42823;
  --danger-soft: #faeae9;
  --danger-border: #e4b2af;
  --danger-solid: #b3261e;
  --danger-solid-hover: #941e18;
  --danger-fg: #ffffff;

  --focus: #0f766e;
  --radius-sm: 6px;
  --radius: 10px;
  --radius-lg: 12px;
  --shadow-sm: 0 1px 2px rgba(17, 24, 21, 0.04);
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131615;
    --surface: #1b1f1e;
    --surface-subtle: #232826;
    --surface-hover: #2c3330;
    --border: #2e3532;
    --border-strong: #434d49;
    --text: #edf0ee;
    --text-secondary: #c5ccc9;
    --muted: #9aa4a0;

    --brand-bg: #0f1413;
    --brand-ring: #384440;

    --accent: #38b2a6;
    --accent-hover: #4cc4b8;
    --accent-fg: #0b1615;
    --accent-soft: #152c29;
    --accent-border: #245952;

    --ok: #58c488;
    --ok-fg: #0b1615;
    --ok-soft: #172c21;
    --ok-border: #2b5940;

    --warn: #eab354;
    --warn-soft: #2e2414;
    --warn-border: #5e461d;

    --danger: #f0807a;
    --danger-soft: #311c1b;
    --danger-border: #61312e;
    --danger-solid: #c93b34;
    --danger-solid-hover: #b33029;
    --danger-fg: #ffffff;

    --focus: #4cc4b8;
    --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.24);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14.5px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  overflow-x: clip;
}

h1, h2, h3, h4, p {
  margin: 0;
}

h1 {
  font-size: 20px;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.3;
}

h2 {
  font-size: 15.5px;
  font-weight: 650;
  letter-spacing: -0.01em;
  line-height: 1.35;
}

h3 {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}

a {
  color: var(--accent);
  text-decoration: none;
}

a:hover {
  text-decoration: underline;
}

code, .mono {
  font-family: var(--font-mono);
  font-size: 12.5px;
}

code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--text);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.ui-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: -2px;
}

.brand-mark {
  display: block;
  flex-shrink: 0;
}

/* Focus visibility */
:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}

/* Layout shell */
.app-shell {
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
  padding: 18px 24px 36px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.app-shell.narrow {
  max-width: 1020px;
}

.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}

.topbar-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.topbar-titles {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.topbar-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.topbar-sub {
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.topbar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* Language switch */
.lang-switch {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  flex-shrink: 0;
}

.lang-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  min-height: 26px;
  padding: 5px 9px;
  border-radius: 4px;
  cursor: pointer;
}

.lang-btn:hover {
  color: var(--text);
}

.lang-btn[aria-pressed="true"] {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

/* Optional section nav */
.section-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.section-nav a,
.section-nav button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
  cursor: pointer;
}

.section-nav a:hover,
.section-nav button:hover {
  background: var(--surface-subtle);
  color: var(--text);
  text-decoration: none;
}

.section-nav a[aria-current="true"],
.section-nav button[aria-pressed="true"] {
  background: var(--surface);
  border-color: var(--border);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

/* Cards & surfaces */
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.card-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
}

.card-heading {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.card-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.card-desc {
  font-size: 13.5px;
  color: var(--muted);
  max-width: 78ch;
  line-height: 1.5;
}

.card-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.card-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

.panel-inset {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* Grids & layout helpers */
.section-split {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.grid-auto {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}

.profiles-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
}

.profile-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.profile-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.profile-card-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}

.profile-card-meta {
  font-size: 12.5px;
  color: var(--muted);
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-wrap: anywhere;
}

.profile-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: auto;
  padding-top: 4px;
}

/* Summary strip */
.summary-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.metric {
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  border-right: 1px solid var(--border);
}

.metric:last-child {
  border-right: 0;
}

.metric-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}

.metric-value {
  font-size: 17px;
  font-weight: 650;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
}

.metric-sub {
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

/* Key-value lists */
.kv-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.kv-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
  font-size: 13px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--border);
}

.kv-row:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}

.kv-key {
  color: var(--muted);
  font-weight: 500;
}

.kv-val {
  color: var(--text);
  font-weight: 500;
  text-align: right;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}

/* Badges & pills (minimum 12px readable text) */
.pill,
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
  white-space: nowrap;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text-secondary);
}

.pill .dot,
.badge .dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
}

.pill.ok,
.pill.human,
.pill.is-ok,
.badge.ok,
.badge.is-ok {
  background: var(--ok-soft);
  border-color: var(--ok-border);
  color: var(--ok);
}

.pill.accent,
.pill.agent,
.pill.is-accent,
.badge.accent,
.badge.is-accent {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent);
}

.pill.warn,
.pill.guarded,
.pill.is-warn,
.badge.warn,
.badge.is-warn {
  background: var(--warn-soft);
  border-color: var(--warn-border);
  color: var(--warn);
}

.pill.danger,
.pill.revoked,
.pill.err,
.pill.is-danger,
.badge.danger,
.badge.is-danger {
  background: var(--danger-soft);
  border-color: var(--danger-border);
  color: var(--danger);
}

/* Alerts & banners */
.alert,
.banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text);
  font-size: 13px;
  line-height: 1.45;
  min-width: 0;
}

.alert-icon {
  margin-top: 2px;
  color: var(--muted);
  flex-shrink: 0;
}

.alert-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.alert-title {
  font-weight: 600;
  color: var(--text);
}

.alert.info,
.banner.info {
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.alert.info .alert-icon,
.banner.info .alert-icon {
  color: var(--accent);
}

.alert.ok,
.banner.ok {
  background: var(--ok-soft);
  border-color: var(--ok-border);
}

.alert.ok .alert-icon,
.banner.ok .alert-icon {
  color: var(--ok);
}

.alert.warn,
.banner.warn {
  background: var(--warn-soft);
  border-color: var(--warn-border);
}

.alert.warn .alert-icon,
.alert.warn .alert-title,
.banner.warn .alert-icon {
  color: var(--warn);
}

.alert.danger,
.alert.err,
.banner.danger,
.banner.err {
  background: var(--danger-soft);
  border-color: var(--danger-border);
}

.alert.danger .alert-icon,
.alert.danger .alert-title,
.alert.err .alert-icon,
.alert.err .alert-title,
.banner.danger .alert-icon,
.banner.err .alert-icon {
  color: var(--danger);
}

.hint-list {
  margin: 4px 0 0 18px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

/* Status feedback line */
.status-line,
.status {
  font-size: 13px;
  color: var(--muted);
  min-height: 1.2em;
  overflow-wrap: anywhere;
}

.status-line.pre,
.status.pre {
  white-space: pre-wrap;
}

.status-line.ok,
.status.ok {
  color: var(--ok);
}

.status-line.warn,
.status.warn {
  color: var(--warn);
}

.status-line.err,
.status-line.danger,
.status.err {
  color: var(--danger);
}

.status-line.info,
.status.info {
  color: var(--accent);
}

/* Buttons & native actions */
button,
.btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: 6px 13px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  font-size: 13px;
  font-weight: 550;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

button:hover:not(:disabled):not([aria-disabled="true"]),
.btn:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--surface-subtle);
  border-color: var(--border-strong);
}

button:active:not(:disabled):not([aria-disabled="true"]),
.btn:active:not(:disabled):not([aria-disabled="true"]) {
  background: var(--surface-hover);
}

button.primary,
.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-fg);
}

button.primary:hover:not(:disabled):not([aria-disabled="true"]),
.btn-primary:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}

button.ok,
.btn-ok {
  background: var(--ok-soft);
  border-color: var(--ok-border);
  color: var(--ok);
}

button.ok:hover:not(:disabled):not([aria-disabled="true"]),
.btn-ok:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--ok);
  border-color: var(--ok);
  color: var(--ok-fg);
}

button.danger,
.btn-danger {
  background: var(--danger-solid);
  border-color: var(--danger-solid);
  color: var(--danger-fg);
}

button.danger:hover:not(:disabled):not([aria-disabled="true"]),
.btn-danger:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--danger-solid-hover);
  border-color: var(--danger-solid-hover);
}

.btn-danger-outline {
  background: var(--surface);
  border-color: var(--danger-border);
  color: var(--danger);
}

.btn-danger-outline:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--danger-soft);
  border-color: var(--danger-border);
}

.btn-subtle,
.btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--text-secondary);
}

.btn-subtle:hover:not(:disabled):not([aria-disabled="true"]),
.btn-ghost:hover:not(:disabled):not([aria-disabled="true"]) {
  background: var(--surface-subtle);
  border-color: transparent;
  color: var(--text);
}

.btn-sm {
  min-height: 29px;
  padding: 4px 10px;
  font-size: 12.5px;
}

button:disabled,
.btn:disabled,
[aria-disabled="true"] {
  opacity: 0.5;
  cursor: not-allowed;
}

button[aria-busy="true"],
.btn[aria-busy="true"],
.is-busy {
  cursor: progress;
  opacity: 0.78;
}

@keyframes ui-spin {
  to { transform: rotate(360deg); }
}

.is-busy .ui-icon,
button[aria-busy="true"] .ui-icon {
  animation: ui-spin 0.85s linear infinite;
}

/* Native form controls */
input[type="text"],
input[type="search"],
input[type="url"],
input[type="number"],
select,
textarea {
  font-family: inherit;
  font-size: 13px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  min-height: 34px;
  max-width: 100%;
}

textarea {
  width: 100%;
  min-height: 124px;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.5;
  resize: vertical;
}

input[type="checkbox"],
input[type="radio"] {
  accent-color: var(--accent);
  width: 15px;
  height: 15px;
  margin: 0;
  flex-shrink: 0;
  cursor: pointer;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.field-label {
  font-size: 13px;
  font-weight: 550;
  color: var(--text);
}

.field-help {
  font-size: 12.5px;
  color: var(--muted);
}

.check-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 8px;
}

.check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  color: var(--text);
  cursor: pointer;
}

.check-row input[type="checkbox"],
.check-row input[type="radio"] {
  margin-top: 2px;
}

.check-card {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  font-size: 13px;
  cursor: pointer;
}

.check-card input[type="checkbox"] {
  margin-top: 2px;
}

.check-card:hover {
  border-color: var(--border-strong);
}

.copy-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.copy-row code {
  padding: 5px 9px;
  flex: 1 1 240px;
  min-width: 0;
}

/* Native disclosures */
details.disclosure {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  overflow: hidden;
}

details.disclosure > summary {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 550;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

details.disclosure > summary::-webkit-details-marker {
  display: none;
}

details.disclosure > summary::before {
  content: "";
  width: 6px;
  height: 6px;
  border-right: 1.7px solid currentColor;
  border-bottom: 1.7px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 0.14s ease;
  flex-shrink: 0;
  margin-left: 2px;
}

details.disclosure[open] > summary::before {
  transform: rotate(45deg);
}

details.disclosure > summary:hover {
  background: var(--surface-subtle);
  color: var(--text);
}

.disclosure-body {
  padding: 12px 14px 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
}

/* Tables */
.table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

table.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  min-width: 700px;
}

table.data-table th {
  text-align: left;
  padding: 10px 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  background: var(--surface-subtle);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

table.data-table td {
  padding: 11px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
  color: var(--text);
}

table.data-table tbody tr:last-child td {
  border-bottom: 0;
}

table.data-table tbody tr:hover td {
  background: var(--surface-subtle);
}

.cell-title {
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}

.cell-sub {
  font-size: 12.5px;
  color: var(--muted);
  margin-top: 2px;
  overflow-wrap: anywhere;
}

.cell-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.empty-cell {
  text-align: center;
  padding: 26px 16px;
  color: var(--muted);
  font-size: 13px;
}

/* Numbered step indicator */
.step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--surface-subtle);
  border: 1px solid var(--border-strong);
  color: var(--text);
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.step-list {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 13px;
  color: var(--text-secondary);
}

.counter {
  font-size: 20px;
  font-weight: 700;
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}

/* Flex & text utilities */
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.row-between {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
}

.stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.stack-sm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.stack-lg {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.grow {
  flex: 1 1 auto;
  min-width: 0;
}

.noscript-banner {
  border: 1px solid var(--warn-border);
  background: var(--warn-soft);
  color: var(--text);
  border-radius: var(--radius);
  padding: 12px 14px;
  font-size: 14px;
  line-height: 1.5;
}

.muted {
  color: var(--muted);
  font-size: 12.5px;
}

.secondary {
  color: var(--text-secondary);
}

.tabular {
  font-variant-numeric: tabular-nums;
}

.nowrap {
  white-space: nowrap;
}

.hidden {
  display: none !important;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Responsive adjustments */
@media (max-width: 900px) {
  .section-split {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 680px) {
  .app-shell {
    padding: 14px 14px 32px;
    gap: 14px;
  }

  .card {
    padding: 15px;
  }

  .topbar-actions {
    width: 100%;
  }

  .summary-strip {
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  }

  .metric {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }

  .metric:last-child {
    border-bottom: 0;
  }

  .kv-val {
    text-align: left;
  }
}

@media (prefers-reduced-motion: reduce) {
  button,
  .btn,
  details.disclosure > summary::before {
    transition: none;
  }

  .is-busy .ui-icon,
  button[aria-busy="true"] .ui-icon {
    animation: none;
  }
}
`;

/**
 * Generates the zero-dependency inline client helper script (`window.MyEgoUI`).
 * Never uses `localStorage`, `sessionStorage`, `indexedDB`, cookies, or `innerHTML`.
 * @returns {string}
 */
export function getClientHelpersScript() {
  const iconsJson = escapeInlineJson(UI_ICONS);
  return `(() => {
  "use strict";
  const ICON_DEFS = ${iconsJson};
  const TOKEN_PARAM_RE = /^(?:humanToken|token|authToken|secret)$/i;
  const SENSITIVE_QUERY_RE = /^(?:humanToken|token|authToken|secret|accessToken|refreshToken|apiKey|password|passwd|cookie|cookies|authorization|code|state|sig|signature)$/i;
  const SENSITIVE_HASH_RE = /(?:^|[&;])(?:access_token|id_token|token|authToken|secret|code)=/i;
  const SVG_NS = "http://www.w3.org/2000/svg";

  let capturedUrlToken = null;

  function stripTokenFromUrl() {
    try {
      const search = window.location.search;
      if (!search || search.length <= 1) return capturedUrlToken;
      const params = new URLSearchParams(search);
      let removed = false;
      for (const key of Array.from(params.keys())) {
        if (TOKEN_PARAM_RE.test(key)) {
          if (capturedUrlToken === null) {
            const val = params.get(key);
            if (val) capturedUrlToken = val;
          }
          params.delete(key);
          removed = true;
        }
      }
      if (removed && window.history && typeof window.history.replaceState === "function") {
        const nextQuery = params.toString();
        const nextUrl = window.location.pathname + (nextQuery ? "?" + nextQuery : "") + window.location.hash;
        window.history.replaceState(null, "", nextUrl);
      }
    } catch {
      // Ignore restricted history/location environments.
    }
    return capturedUrlToken;
  }

  // Immediately strip any handoff token from the address bar and history.
  stripTokenFromUrl();

  function takeToken(bootOrToken) {
    stripTokenFromUrl();
    const urlToken = capturedUrlToken;
    capturedUrlToken = null;
    if (typeof bootOrToken === "string" && bootOrToken) return bootOrToken;
    if (bootOrToken && typeof bootOrToken === "object" && typeof bootOrToken.token === "string" && bootOrToken.token) {
      return bootOrToken.token;
    }
    return urlToken || "";
  }

  function detectLanguage(nav) {
    const target = nav || (typeof navigator !== "undefined" ? navigator : null);
    if (!target) return "en";
    const candidates = Array.isArray(target.languages) && target.languages.length > 0
      ? target.languages
      : target.language
        ? [target.language]
        : [];
    const primary = candidates.find((entry) => typeof entry === "string" && entry.trim());
    return primary && primary.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  function formatTemplate(template, vars) {
    if (!vars || typeof vars !== "object") return template;
    return String(template).replace(/\\{([a-zA-Z0-9_]+)\\}/g, (_, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null
        ? String(vars[key])
        : ""
    );
  }

  function createI18n(dict, options) {
    const opts = options || {};
    const table = dict || { en: {}, zh: {} };
    let current = opts.lang === "zh" || opts.lang === "en" ? opts.lang : detectLanguage();

    function t(key, vars) {
      const langMap = table[current] || {};
      const enMap = table.en || {};
      const raw = Object.prototype.hasOwnProperty.call(langMap, key)
        ? langMap[key]
        : Object.prototype.hasOwnProperty.call(enMap, key)
          ? enMap[key]
          : key;
      return formatTemplate(raw, vars);
    }

    function applyDom(root) {
      const scope = root || document;
      if (document.documentElement) {
        document.documentElement.lang = current === "zh" ? "zh-CN" : "en";
      }
      for (const node of scope.querySelectorAll("[data-i18n]")) {
        node.textContent = t(node.getAttribute("data-i18n"));
      }
      for (const node of scope.querySelectorAll("[data-i18n-placeholder]")) {
        node.setAttribute("placeholder", t(node.getAttribute("data-i18n-placeholder")));
      }
      for (const node of scope.querySelectorAll("[data-i18n-title]")) {
        node.setAttribute("title", t(node.getAttribute("data-i18n-title")));
      }
      for (const node of scope.querySelectorAll("[data-i18n-aria-label]")) {
        node.setAttribute("aria-label", t(node.getAttribute("data-i18n-aria-label")));
      }
      for (const btn of scope.querySelectorAll("[data-lang-choice]")) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-lang-choice") === current));
      }
    }

    function setLang(next) {
      const normalized = next === "zh" ? "zh" : "en";
      current = normalized;
      applyDom(document);
      if (typeof opts.onChange === "function") {
        opts.onChange(normalized);
      }
      return normalized;
    }

    function bindSwitch(root) {
      const scope = root || document;
      for (const btn of scope.querySelectorAll("[data-lang-choice]")) {
        btn.addEventListener("click", () => {
          const choice = btn.getAttribute("data-lang-choice");
          if (choice === "zh" || choice === "en") setLang(choice);
        });
      }
      applyDom(document);
    }

    return {
      getLang: () => current,
      setLang,
      t,
      applyDom,
      bindSwitch,
    };
  }

  function redactUrlForDisplay(value) {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    if (!trimmed) return "";
    try {
      const parsed = new URL(trimmed);
      let changed = false;
      for (const key of Array.from(parsed.searchParams.keys())) {
        if (SENSITIVE_QUERY_RE.test(key)) {
          parsed.searchParams.set(key, "REDACTED");
          changed = true;
        }
      }
      if (parsed.hash && SENSITIVE_HASH_RE.test(parsed.hash.slice(1))) {
        parsed.hash = "#REDACTED";
        changed = true;
      }
      return changed ? parsed.toString() : trimmed;
    } catch {
      return trimmed.replace(
        /([?&](?:humanToken|token|authToken|secret|accessToken|refreshToken|apiKey|password|passwd)=)[^&#]*/gi,
        "$1REDACTED"
      );
    }
  }

  function createApiClient(token) {
    return async function api(url, method, body) {
      const httpMethod = method || "GET";
      const headers = { Authorization: "Bearer " + token };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(url, {
        method: httpMethod,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({ ok: false, error: "Invalid JSON response" }));
      if (!res.ok || data.ok === false) {
        const err = new Error(data.error || ("HTTP " + res.status));
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    };
  }

  function resolveEl(target) {
    return typeof target === "string" ? document.getElementById(target) : target;
  }

  function clear(target) {
    const node = resolveEl(target);
    if (node) node.textContent = "";
    return node;
  }

  function setText(target, value) {
    const node = resolveEl(target);
    if (node) node.textContent = value === null || value === undefined ? "" : String(value);
    return node;
  }

  function setStatus(target, text, kind, options) {
    const node = resolveEl(target);
    if (!node) return null;
    const pre = options && options.pre ? " pre" : "";
    node.textContent = text === null || text === undefined ? "" : String(text);
    node.className = "status-line" + (kind ? " " + kind : "") + pre;
    return node;
  }

  function appendChildSafe(parent, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) appendChildSafe(parent, item);
      return;
    }
    if (typeof child === "object" && typeof child.nodeType === "number") {
      parent.appendChild(child);
      return;
    }
    parent.appendChild(document.createTextNode(String(child)));
  }

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs && typeof attrs === "object") {
      for (const [key, val] of Object.entries(attrs)) {
        if (val === undefined || val === null || val === false) continue;
        if (key === "className" || key === "class") {
          node.className = String(val);
        } else if (key === "text") {
          node.textContent = String(val);
        } else if (key === "dataset" && typeof val === "object") {
          for (const [dk, dv] of Object.entries(val)) {
            if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
          }
        } else if (key.startsWith("on") && typeof val === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === "disabled" || key === "checked" || key === "hidden" || key === "open" || key === "selected") {
          node[key] = Boolean(val);
        } else if (val === true) {
          node.setAttribute(key, "");
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    for (const child of children) appendChildSafe(node, child);
    return node;
  }

  function icon(name, options) {
    const defs = ICON_DEFS[name];
    if (!defs) return document.createTextNode("");
    const opts = options || {};
    const size = typeof opts.size === "number" ? opts.size : 15;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", opts.className ? "ui-icon " + opts.className : "ui-icon");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.55");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    if (opts.label) {
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", opts.label);
    } else {
      svg.setAttribute("aria-hidden", "true");
    }
    for (const [tag, attrs] of defs) {
      const part = document.createElementNS(SVG_NS, tag);
      for (const [ak, av] of Object.entries(attrs)) {
        part.setAttribute(ak, String(av));
      }
      svg.appendChild(part);
    }
    return svg;
  }

  function setBusy(target, busy, nextLabel) {
    const node = resolveEl(target);
    if (!node) return;
    const isBusy = Boolean(busy);
    node.disabled = isBusy;
    if (isBusy) {
      node.setAttribute("aria-busy", "true");
      node.classList.add("is-busy");
    } else {
      node.removeAttribute("aria-busy");
      node.classList.remove("is-busy");
    }
    if (nextLabel !== undefined) {
      const labelSlot = node.querySelector("[data-btn-label]");
      if (labelSlot) {
        labelSlot.textContent = String(nextLabel);
      } else if (!node.querySelector(".ui-icon")) {
        node.textContent = String(nextLabel);
      }
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(String(text));
        return true;
      }
    } catch {
      // Fall through to false.
    }
    return false;
  }

  window.MyEgoUI = Object.freeze({
    detectLanguage,
    createI18n,
    stripTokenFromUrl,
    takeToken,
    createApiClient,
    redactUrlForDisplay,
    el,
    clear,
    icon,
    setText,
    setStatus,
    setBusy,
    copyText,
  });
})();`;
}

/**
 * Renders a complete HTML document shell with shared CSS, safe boot JSON
 * serialization, and the zero-dependency `window.MyEgoUI` helper script.
 *
 * @param {{
 *   title: string,
 *   bodyHtml: string,
 *   boot?: unknown,
 *   pageScript?: string,
 *   extraCss?: string,
 *   lang?: "en" | "zh",
 *   narrow?: boolean,
 *   bodyClass?: string,
 * }} options
 * @returns {string}
 */
export function renderPageShell({
  title,
  bodyHtml,
  boot = undefined,
  pageScript = "",
  extraCss = "",
  lang = "en",
  narrow = false,
  bodyClass = "",
}) {
  const htmlLang = lang === "zh" ? "zh-CN" : "en";
  const shellCls = narrow ? "app-shell narrow" : "app-shell";
  const bodyClsAttr = bodyClass ? ` class="${escapeHtml(bodyClass)}"` : "";
  const bootScript =
    boot !== undefined
      ? `<script>window.__MY_EGO_BOOT__ = ${serializeBoot(boot)};</script>\n  `
      : "";
  const pageScriptTag = pageScript
    ? `\n  <script>\n${pageScript}\n  </script>`
    : "";
  const extraStyle = extraCss ? `\n${extraCss}` : "";

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(title)}</title>
  <style>${UI_CSS}${extraStyle}
  </style>
</head>
<body${bodyClsAttr}>
  <main class="${shellCls}">
${bodyHtml}
  </main>
  ${bootScript}<script>
${getClientHelpersScript()}
  </script>${pageScriptTag}
</body>
</html>`;
}
