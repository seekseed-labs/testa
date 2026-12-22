# my-ego Cookie Sync Bridge (Manifest V3)

This Manifest V3 Chrome extension lets you **explicitly select domains**,
request host access **only for those domains**, preview the **exact matched
domains/subdomains and cookie counts**, and push them once into a running
`my-ego` browser session via Chrome's official `chrome.cookies.getAll()` API and
CDP `Network.setCookie`.

## Why This Exists

Chromium encrypts on-disk cookie databases with OS DPAPI / App-Bound Encryption
tied to the original browser binary. Instead of attempting to copy or decrypt
another browser's `Cookies` database, `my-ego` uses a one-time localhost bridge
where **you explicitly choose and preview which domains to share**.

## Permissions & Privacy Model

- **Minimal default permissions**:
  - `permissions`: `cookies`, `tabs` (used only to read the active tab hostname).
  - `host_permissions`: `http://127.0.0.1/*` (localhost bridge only; no `<all_urls>`).
  - `optional_host_permissions`: `https://*/*`, `http://*/*` — requested **per
    selected domain** only when you click **Request Access & Preview Scope**.
- **No automatic cookie scan**: Opening the popup does **not** call
  `chrome.cookies.getAll({})` or enumerate cookies across all sites.
- **Exact scope preview**: Before sending, the popup shows the exact matched
  domains/subdomains returned by `chrome.cookies.getAll({ domain })` (which
  includes matching subdomains), plus HttpOnly, Secure, and Partitioned (CHIPS)
  counts/limitations.
- **Explicit consent**: Sending stays disabled until you preview the scope and
  check the consent box.
- **Localhost only & single-use token**: `startCookieBridgeServer` binds
  strictly to `127.0.0.1` on an ephemeral port, rejects non-`127.0.0.1` `Host`
  headers and web `Origin` headers, and invalidates its 256-bit Bearer token
  immediately upon the first transfer, 5 failed auth attempts, or timeout.
- **Honest status reporting**: Offline, failed, and partial transfers are never
  reported as full success; the popup reports `importedCount/receivedCount` and
  `failedCount`. Copying cookies does not guarantee a website will keep the
  session signed in.

## Loading the Extension in Chrome

1. Open `chrome://extensions` in your regular Chrome browser.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select `<my-ego>/extensions/chrome-sync-bridge`.
4. Launch the `my-ego` onboarding UI (or `--cookie-bridge`), paste the
   ephemeral port and single-use Bearer token into the extension popup, add the
   domains you want, click **Request Access & Preview Scope**, review the exact
   matched subdomains, check consent, and click **Step 3: Push Selected Cookies**.
