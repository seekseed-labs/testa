const selectedDomains = new Set();
const knownDomains = new Set();
let activeTabDomain = null;
let lastPreview = null;

function normalizeDomain(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim().toLowerCase();
  if (!value) return "";
  if (value.startsWith("http://") || value.startsWith("https://")) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  value = value.replace(/^\.+/, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (
    !value ||
    value.includes("*") ||
    /\s/.test(value) ||
    !/^[a-z0-9.-]+$/.test(value) ||
    !value.includes(".")
  ) {
    return "";
  }
  return value;
}

function buildOriginsForDomains(domains) {
  const origins = new Set();
  for (const raw of domains) {
    const domain = normalizeDomain(raw);
    if (!domain) continue;
    origins.add(`https://${domain}/*`);
    origins.add(`https://*.${domain}/*`);
    origins.add(`http://${domain}/*`);
    origins.add(`http://*.${domain}/*`);
  }
  return Array.from(origins);
}

function maybeExtractTokenFromUrlInput() {
  const portEl = document.getElementById("bridgePort");
  const tokenEl = document.getElementById("bridgeToken");
  const raw = (portEl.value || "").trim();
  if (!raw.startsWith("http://127.0.0.1")) return;
  try {
    const parsed = new URL(raw);
    const tokenParam = parsed.searchParams.get("token");
    if (tokenParam && !tokenEl.value.trim()) {
      tokenEl.value = tokenParam.trim();
      parsed.search = "";
      portEl.value = parsed.toString();
      setStatus("Extracted bridge URL and token. Select domains and preview scope below.", "info");
    }
  } catch {
    // Wait until user finishes typing.
  }
}

function resolveBridgeUrl(rawInput) {
  const value = (rawInput || "").trim();
  if (!value) {
    throw new Error(
      "Step 1 incomplete: enter the bridge port or http://127.0.0.1:<port>/import URL from my-ego Onboarding.",
    );
  }
  if (/^\d{1,5}$/.test(value)) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port "${value}". Expected 1..65535.`);
    }
    return `http://127.0.0.1:${port}/import`;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      "Invalid Bridge URL. Enter a port number (e.g. 54321) or http://127.0.0.1:<port>/import.",
    );
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error(
      "Security check: bridge URL must strictly use http://127.0.0.1 (never remote hosts).",
    );
  }
  if (!parsed.port) {
    throw new Error("Bridge URL must include the ephemeral port.");
  }
  const pathname =
    parsed.pathname === "/cookies" || parsed.pathname === "/import"
      ? parsed.pathname
      : "/import";
  return `http://127.0.0.1:${parsed.port}${pathname}`;
}

function setStatus(message, kind = "info") {
  const el = document.getElementById("status");
  el.textContent = message;
  el.className =
    `status${kind === "error" ? " error" : kind === "warn" ? " warn" : kind === "success" ? " success" : ""}`;
}

function invalidatePreview() {
  lastPreview = null;
  const previewEl = document.getElementById("scopePreview");
  const consentChk = document.getElementById("consentChk");
  if (consentChk) {
    consentChk.checked = false;
  }
  if (previewEl) {
    previewEl.textContent =
      selectedDomains.size === 0
        ? "No cookies have been read yet. Add domain(s) and click \"Request Access & Preview Scope\" to inspect exact subdomains and cookie counts before sending."
        : "Selection changed. Click \"Request Access & Preview Scope\" to inspect exact matched domains/subdomains and cookie counts before pushing.";
  }
  updateButtonStates();
}

function previewMatchesSelection() {
  if (!lastPreview) return false;
  const currentKey = Array.from(selectedDomains).sort().join("|");
  return lastPreview.selectionKey === currentKey;
}

function updateButtonStates() {
  const previewBtn = document.getElementById("previewScopeBtn");
  const pushBtn = document.getElementById("pushBtn");
  const summaryEl = document.getElementById("selectionSummary");
  const consentChk = document.getElementById("consentChk");

  const hasSelection = selectedDomains.size > 0;
  if (previewBtn) {
    previewBtn.disabled = !hasSelection;
  }

  const validPreview = previewMatchesSelection();
  if (summaryEl) {
    if (!hasSelection) {
      summaryEl.textContent = "0 domains selected (no cookies read)";
    } else if (!validPreview) {
      summaryEl.textContent = `${selectedDomains.size} domain(s) selected (scope preview required)`;
    } else {
      summaryEl.textContent =
        `${selectedDomains.size} requested -> ${lastPreview.matchedDomains.length} actual domain(s), ${lastPreview.cookies.length} cookie(s)`;
    }
  }

  const consented = Boolean(consentChk && consentChk.checked);
  const canPush =
    hasSelection && validPreview && lastPreview.cookies.length > 0 && consented;
  pushBtn.disabled = !canPush;
  pushBtn.textContent = canPush
    ? `Step 3: Push ${lastPreview.cookies.length} Cookie(s) Across ${lastPreview.matchedDomains.length} Domain(s)`
    : "Step 3: Push Selected Cookies";
}

function getVisibleDomains() {
  const filter = (document.getElementById("domainFilter").value || "")
    .trim()
    .toLowerCase();
  const entries = Array.from(knownDomains);
  entries.sort((a, b) => {
    if (activeTabDomain) {
      if (a === activeTabDomain && b !== activeTabDomain) return -1;
      if (b === activeTabDomain && a !== activeTabDomain) return 1;
    }
    return a.localeCompare(b);
  });
  return entries.filter((domain) => !filter || domain.includes(filter));
}

function renderDomainList() {
  const container = document.getElementById("domainList");
  container.textContent = "";

  const visible = getVisibleDomains();
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "badge";
    empty.textContent =
      "Type a domain above (e.g. github.com) and click Add. Nothing is scanned automatically.";
    container.appendChild(empty);
    updateButtonStates();
    return;
  }

  for (const domain of visible) {
    const row = document.createElement("div");
    row.className = "domain-item";

    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selectedDomains.has(domain);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        selectedDomains.add(domain);
      } else {
        selectedDomains.delete(domain);
      }
      invalidatePreview();
    });

    const text = document.createElement("span");
    text.textContent =
      activeTabDomain && domain === activeTabDomain
        ? `${domain} (active tab)`
        : domain;

    label.appendChild(checkbox);
    label.appendChild(text);

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = selectedDomains.has(domain) ? "selected" : "unselected";

    row.appendChild(label);
    row.appendChild(badge);
    container.appendChild(row);
  }

  updateButtonStates();
}

async function detectActiveTabDomainOnly() {
  try {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (activeTab && activeTab.url) {
      const parsed = new URL(activeTab.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        activeTabDomain = normalizeDomain(parsed.hostname);
        if (activeTabDomain) {
          knownDomains.add(activeTabDomain);
        }
      }
    }
  } catch {
    activeTabDomain = null;
  }
  renderDomainList();
}

async function ensureHostPermissionsForDomains(domains) {
  const origins = buildOriginsForDomains(domains);
  if (origins.length === 0) {
    return { granted: false, origins: [] };
  }
  if (!chrome.permissions || typeof chrome.permissions.request !== "function") {
    return { granted: true, origins };
  }
  const alreadyGranted =
    typeof chrome.permissions.contains === "function"
      ? await chrome.permissions.contains({ origins })
      : false;
  if (alreadyGranted) {
    return { granted: true, origins };
  }
  const granted = await chrome.permissions.request({ origins });
  return { granted, origins };
}

function summarizeCookieScope(cookies) {
  const byDomain = new Map();
  let httpOnlyCount = 0;
  let secureCount = 0;
  let partitionedCount = 0;

  for (const c of cookies) {
    const rawDom = typeof c.domain === "string" ? c.domain : "(unknown)";
    byDomain.set(rawDom, (byDomain.get(rawDom) || 0) + 1);
    if (c.httpOnly) httpOnlyCount += 1;
    if (c.secure) secureCount += 1;
    if (c.partitionKey) partitionedCount += 1;
  }

  const matchedDomains = Array.from(byDomain.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([domain, count]) => ({ domain, count }));

  return {
    matchedDomains,
    httpOnlyCount,
    secureCount,
    partitionedCount,
  };
}

async function collectCookiesForSelectedDomains(domains) {
  const deduped = new Map();
  let partitionedSkippedNote = null;
  let partitionedQueried = false;

  for (const domain of domains) {
    const standardCookies = await chrome.cookies.getAll({ domain });
    for (const c of standardCookies) {
      const partKey = c.partitionKey ? JSON.stringify(c.partitionKey) : "";
      const key = `${c.storeId || "0"}|${partKey}|${c.domain}|${c.path}|${c.name}`;
      if (!deduped.has(key)) {
        deduped.set(key, c);
      }
    }

    // Attempt to inspect CHIPS / partitioned cookies so scope preview is honest.
    try {
      const partitioned = await chrome.cookies.getAll({
        domain,
        partitionKey: {},
      });
      partitionedQueried = true;
      for (const c of partitioned) {
        const partKey = c.partitionKey ? JSON.stringify(c.partitionKey) : "";
        const key = `${c.storeId || "0"}|${partKey}|${c.domain}|${c.path}|${c.name}`;
        if (!deduped.has(key)) {
          deduped.set(key, c);
        }
      }
    } catch {
      partitionedSkippedNote =
        "Browser does not expose partitioned (CHIPS) cookies via this query; only unpartitioned cookies are shown.";
    }
  }

  return {
    cookies: Array.from(deduped.values()),
    partitionedQueried,
    partitionedSkippedNote,
  };
}

async function handlePreviewScope() {
  const domains = Array.from(selectedDomains).sort();
  if (domains.length === 0) {
    setStatus("Select or add at least one domain first.", "error");
    return;
  }

  setStatus(`Requesting permission for: ${domains.join(", ")}...`);
  try {
    const perm = await ensureHostPermissionsForDomains(domains);
    if (!perm.granted) {
      setStatus(
        `Permission denied for ${domains.join(", ")}. No cookies were read.`,
        "error",
      );
      return;
    }

    const { cookies, partitionedSkippedNote } =
      await collectCookiesForSelectedDomains(domains);
    const scope = summarizeCookieScope(cookies);
    const selectionKey = domains.join("|");
    lastPreview = {
      selectionKey,
      requestedDomains: domains,
      origins: perm.origins,
      cookies,
      matchedDomains: scope.matchedDomains,
      httpOnlyCount: scope.httpOnlyCount,
      secureCount: scope.secureCount,
      partitionedCount: scope.partitionedCount,
      partitionedSkippedNote,
    };

    const previewLines = [
      `Requested domain(s): ${domains.join(", ")}`,
      `Granted origin pattern(s): ${perm.origins.join(", ")}`,
      `Note: chrome.cookies.getAll({ domain }) includes matching subdomains.`,
      `Actual matched domain(s) (${scope.matchedDomains.length}):`,
      ...(scope.matchedDomains.length > 0
        ? scope.matchedDomains.map((m) => `  - ${m.domain}: ${m.count} cookie(s)`)
        : ["  - (none found)"]),
      `Totals: ${cookies.length} cookie(s) (HttpOnly: ${scope.httpOnlyCount}, Secure: ${scope.secureCount}, Partitioned: ${scope.partitionedCount})`,
    ];
    if (partitionedSkippedNote) {
      previewLines.push(`Limitation: ${partitionedSkippedNote}`);
    }
    if (scope.partitionedCount > 0) {
      previewLines.push(
        "Limitation: Partitioned cookies may not be accepted identically via CDP Network.setCookie.",
      );
    }

    document.getElementById("scopePreview").textContent = previewLines.join("\n");
    if (cookies.length === 0) {
      setStatus(
        `Preview complete: 0 cookies found for ${domains.join(", ")}.`,
        "warn",
      );
    } else {
      setStatus(
        `Preview ready: ${cookies.length} cookie(s) across ${scope.matchedDomains.length} actual domain(s). Check consent and click Step 3 to send.`,
        "info",
      );
    }
  } catch (err) {
    lastPreview = null;
    setStatus(
      `Failed to preview cookie scope: ${err instanceof Error ? err.message : String(err)}`,
      "error",
    );
  } finally {
    updateButtonStates();
  }
}

function formatBridgeHttpError(status, serverMessage) {
  if (status === 401) {
    return "Authentication failed (401): check the 64-character single-use Bearer token from my-ego Onboarding.";
  }
  if (status === 403) {
    return `Access rejected (403): ${serverMessage || "verify extension origin and 127.0.0.1 host header."}`;
  }
  if (status === 410) {
    return "Bridge token already consumed or closed (410). Start a new Cookie Bridge in my-ego Onboarding.";
  }
  if (status === 502) {
    return `Cookie import rejected by browser (502): ${serverMessage || "0 cookies written; start a new bridge and verify browser state."}`;
  }
  if (status === 503) {
    return `Browser offline / cookies NOT imported (503): ${serverMessage || "start my-ego and try again with a new bridge token."}`;
  }
  if (status === 207) {
    return `Partial import (207): ${serverMessage || "some cookies failed to write into my-ego."}`;
  }
  return serverMessage || `Bridge returned HTTP ${status}`;
}

async function handlePush() {
  const pushBtn = document.getElementById("pushBtn");
  const portInput = document.getElementById("bridgePort");
  const tokenInput = document.getElementById("bridgeToken");
  const consentChk = document.getElementById("consentChk");

  let bridgeUrl;
  try {
    bridgeUrl = resolveBridgeUrl(portInput.value);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), "error");
    return;
  }

  const token = (tokenInput.value || "").trim();
  if (!token) {
    setStatus(
      "Step 1 incomplete: paste the single-use 256-bit Bearer token from my-ego Onboarding.",
      "error",
    );
    return;
  }
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    setStatus(
      "Warning: Bearer token does not look like a 64-character hex token — double-check for missing characters.",
      "error",
    );
    return;
  }

  if (!previewMatchesSelection() || !lastPreview || lastPreview.cookies.length === 0) {
    setStatus(
      "Step 2 incomplete: click \"Request Access & Preview Scope\" before sending.",
      "error",
    );
    return;
  }
  if (!consentChk || !consentChk.checked) {
    setStatus(
      "Explicit consent required: check the consent box after reviewing the domain scope.",
      "error",
    );
    return;
  }

  const domains = lastPreview.requestedDomains;
  const actualDomains = lastPreview.matchedDomains.map((m) => m.domain);
  const cookies = lastPreview.cookies;

  pushBtn.disabled = true;
  setStatus(`Sending ${cookies.length} previewed cookie(s) to ${bridgeUrl}...`);

  try {
    const response = await fetch(bridgeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        domains,
        actualDomains,
        cookies,
      }),
    });

    const data = await response.json().catch(() => ({}));
    const receivedCount =
      typeof data.receivedCount === "number" ? data.receivedCount : cookies.length;
    const importedCount =
      typeof data.importedCount === "number" ? data.importedCount : 0;
    const failedCount =
      typeof data.failedCount === "number"
        ? data.failedCount
        : Math.max(0, receivedCount - importedCount);

    // Clear the single-use token if the bridge consumed it.
    if (
      response.status === 200 ||
      response.status === 207 ||
      response.status === 410 ||
      response.status === 500 ||
      response.status === 502 ||
      response.status === 503
    ) {
      tokenInput.value = "";
    }

    if (response.status === 207 || data.partial === true) {
      const detail = data.error || data.note || "Some cookies were rejected by CDP.";
      setStatus(
        `Partial transfer (${importedCount}/${receivedCount} written, ${failedCount} failed). ${detail} One-time bridge closed. Verify sign-in inside my-ego.`,
        "warn",
      );
      return;
    }

    if (!response.ok || data.ok === false || importedCount === 0) {
      const errMsg = formatBridgeHttpError(response.status, data.error || data.note);
      setStatus(
        `NOT imported (${importedCount}/${receivedCount} written, ${failedCount} failed): ${errMsg}`,
        "error",
      );
      return;
    }

    setStatus(
      `Imported ${importedCount}/${receivedCount} cookie(s) into my-ego (${actualDomains.join(", ")}). One-time bridge closed. Note: websites may still require re-authentication.`,
      "success",
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const friendly = /Failed to fetch|NetworkError/i.test(msg)
      ? `Cannot reach ${bridgeUrl}. Make sure the Cookie Bridge is running in my-ego Onboarding (a one-time bridge closes after each transfer or timeout).`
      : msg;
    setStatus(`Push failed (0 written): ${friendly}`, "error");
  } finally {
    consentChk.checked = false;
    updateButtonStates();
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("bridgePort").addEventListener("input", () => {
    maybeExtractTokenFromUrlInput();
  });

  document.getElementById("domainFilter").addEventListener("input", () => {
    renderDomainList();
  });

  document.getElementById("addDomainBtn").addEventListener("click", () => {
    const filterEl = document.getElementById("domainFilter");
    const domain = normalizeDomain(filterEl.value);
    if (!domain) {
      setStatus("Enter a valid hostname such as github.com (no wildcards or paths).", "error");
      return;
    }
    knownDomains.add(domain);
    selectedDomains.add(domain);
    filterEl.value = "";
    invalidatePreview();
    renderDomainList();
  });

  document.getElementById("selectCurrentBtn").addEventListener("click", () => {
    if (!activeTabDomain) {
      setStatus("Active tab does not have an http/https domain.", "error");
      return;
    }
    knownDomains.add(activeTabDomain);
    selectedDomains.add(activeTabDomain);
    invalidatePreview();
    renderDomainList();
  });

  document.getElementById("previewScopeBtn").addEventListener("click", () => {
    void handlePreviewScope();
  });

  document.getElementById("clearBtn").addEventListener("click", () => {
    selectedDomains.clear();
    invalidatePreview();
    renderDomainList();
  });

  document.getElementById("consentChk").addEventListener("change", () => {
    updateButtonStates();
  });

  document.getElementById("pushBtn").addEventListener("click", () => {
    void handlePush();
  });

  void detectActiveTabDomainOnly();
});
