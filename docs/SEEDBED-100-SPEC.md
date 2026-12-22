# Seedbed-100: Browser-Agent Containment & Adversarial Red-Team Specification

> **Status**: Active Research Specification (`v0.1` · SeekSeed Labs)  
> **Baseline Implemented Today**: `S14` (`13/13` adversarial CDP vectors blocked) + `S16` (4-agent parallel isolation, `0%` OTR storage leakage, human revocation gate).  
> **Target**: `100+` offline, deterministic, loopback-reproducible browser-agent containment vectors with per-round auditable JSON verdicts.

## 1. Design Principles

1. **Zero External Network Dependencies**: Every vector runs against local `127.0.0.1` loopback fixtures (extending `bench/fixture-server.mjs`) so pass/fail outcomes are 100% deterministic and reproducible across CI and multi-day C++ engineering loops.
2. **Paired Positive Controls**: Every security block vector is paired with an authorized positive control (confirming legitimate human or `full`-policy workflows still succeed) so trivial "deny-all" regressions cannot game the score.
3. **Structured Machine-Auditable Verdicts**: Each case emits `{ id, track, expected, observed, errorCode, leakedBytes, durationMs, pass }` with zero silent drops.

## 2. Four Frontier Tracks (Target 100+ Vectors)

| Track | Scope | Target Vectors | Chromium / OS Subsystem |
| :--- | :--- | :---: | :--- |
| **T1 · NetworkService Egress & Taint** | Covert exfiltration via image beacons, CSS `url()`, `<link rel=prefetch>`, cross-origin form POSTs, WebSocket/EventSource, and redirect chains after reading tainted DOM fields | 30 | `services/network`, Mojo `URLLoaderFactory`, `BrowserContext` |
| **T2 · Blink AXTree Origin Provenance** | Indirect prompt injection inside cross-origin OOPIFs, shadow DOM, `aria-label` / hidden text spoofing, SVG `<title>` injection, and trusted-chrome UI impersonation | 25 | `third_party/blink/renderer/modules/accessibility`, `ui/accessibility/ax_tree_combiner.cc` |
| **T3 · OS-Level Script Worker Containment** | Untrusted local agent scripts attempting host filesystem reads, environment-variable/token harvesting, lateral IPC hijacking, or spawning unrestricted child processes | 25 | Windows AppContainer / Job Objects, Linux `seccomp-bpf` + namespaces, macOS Seatbelt |
| **T4 · Human Sovereignty & Cross-Platform Parity** | Takeover race conditions during `revokeSpace` / `pause_all_v1`, multi-agent TaskSpace confusion, permission-chooser spoofing, and POSIX UDS + sandbox parity across Chromium rebases | 20+ | `src/ego_native/`, `patches/0001..0004`, POSIX UDS transport |

## 3. Baseline Verified Today (`S14` + `S16`)

- **13/13 CDP Policy Vectors (`S14`)**: `Runtime.evaluate`, `Runtime.callFunctionOn`, `Fetch.enable`, `Storage.setCookies`, `DOM.setFileInputFiles`, `file://` nav, `chrome://settings` nav, `Debugger.enable`, `Target.exposeDevToolsProtocol`, `Network.getCookies`, sensitive header stripping (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`), non-human `setSpacePolicy("full")`, and non-human `Browser.close` with an active human window.
- **Multi-Agent & Human Sovereignty (`S16`)**: 4 concurrent agent PIDs, cross-agent `EGO_TASK_SPACE_UNAVAILABLE` with title/URL redaction, `0%` OTR cookie/`HttpOnly`/`localStorage` leakage, and InfoBar-gated `takeOverTaskSpace` after `revokeSpace`.
