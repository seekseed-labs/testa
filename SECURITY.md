# Security Policy

SeekSeed Labs treats browser-agent containment as a core systems security problem. We appreciate responsible vulnerability reports and commit to transparent, non-defensive disclosure.

## Reporting a Vulnerability

Please report security issues privately before public disclosure:

- **Email**: `security@seekseed.dev` (backup: `research@seekseed.dev`)
- **Security Metadata**: `https://seekseed.dev/.well-known/security.txt`
- **Preferred Languages**: English

Include, where possible:
1. Affected commit hash, build target (`dev` / `perf` / `release`), and OS version.
2. Minimal reproduction steps or an offline loopback fixture demonstrating the bypass.
3. Which security boundary below was violated.

We aim to acknowledge reports within **72 hours** and provide an initial triage assessment within **7 days**.

---

## Explicit Security Boundaries (In Scope)

The following invariants are **in scope** as security vulnerabilities in the current release (`0.3.0`):

1. **`guarded` Policy Bypasses (`S14`)**: Any web page or agent command that executes blocked CDP operations (`Runtime.evaluate`, `Runtime.callFunctionOn`, `Debugger.*`, `Fetch.*`, `Storage.*Cookies`, `Network.*Cookies`, `DOM.setFileInputFiles`, `file://` or `chrome://` navigation) under a `guarded` TaskSpace without returning `EGO_POLICY_BLOCKED`.
2. **Sensitive Header / Credential Leakage**: Leakage of `authorization`, `proxy-authorization`, `cookie`, or `set-cookie` headers in `guarded` network captures, or exposure of protected input values in accessibility snapshots.
3. **Cross-Agent / OTR Isolation Breaks (`S16`)**: One `--agent-id` accessing another agent's TaskSpace without `EGO_TASK_SPACE_UNAVAILABLE`, or state leaking across ephemeral (`OTR`) spaces (`document.cookie`, `HttpOnly` cookies, `localStorage`).
4. **Human Sovereignty / Revocation Bypasses**: An agent regaining control of a revoked or globally paused (`pause_all_v1`) TaskSpace without explicit human InfoBar approval, or terminating a visible human browser window without human token authentication.
5. **Local Control Plane Auth / CSRF Bypasses**: Unauthorized access to `127.0.0.1` dashboard, onboarding, or one-shot Cookie bridge endpoints bypassing 256-bit Bearer/handoff tokens or `Host`/`Origin`/`Sec-Fetch-Site` validation.
6. **Sandbox Regressions**: Release builds silently falling back from Windows LPAC `NetworkService` sandbox (`--service-sandbox-type=network`) to `none` without `doctor --json --strict` failing.

---

## Explicitly Out of Scope (Known Architectural Limits Today)

The following are **documented open limitations** currently tracked on our Seedbed-100 research roadmap rather than regressions of implemented boundaries:

1. **Malicious Local Node.js Scripts**: `guarded` restricts browser-side CDP automation; it is not yet an OS-level sandbox around locally executed Node.js scripts (which currently inherit host user privileges). Only run trusted local scripts.
2. **Same-OS-User Local Host Attackers**: Another process running under the same OS user account can inspect local profile files or memory.
3. **Covert Page-Internal Network Exfiltration**: Until Track 1 (`NetworkService` C++ egress policy & taint tracking) lands, a compromised web page may still make standard web requests allowed by Chromium's normal web platform model.
4. **Upstream Chromium 0-Days**: Vulnerabilities in unpatched upstream Chromium `161.0.8205.0` should be reported directly to the Chromium Security Team (`https://issues.chromium.org`).
