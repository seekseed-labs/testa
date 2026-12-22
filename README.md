# Testa

**Chromium-native containment shell and adversarial evaluation substrate for autonomous browser agents.**

Built by [SeekSeed Labs](https://seekseed.dev) · MIT Licensed (first-party C++ & runtime)

> **Status (`0.3.0` · Windows x64 Research Preview)**: Verified Static ThinLTO Chromium `161.0.8205.0` release build passing `4/4` Windows LPAC `NetworkService` sandboxing, `92/92` upstream `citrolabs/ego-lite` compatibility E2E specs (`1,478` assertions), and `13/13` adversarial CDP containment vectors. Unsigned local preview — see [Known Limitations & Threat Model](#known-limitations--threat-model) and [SECURITY.md](SECURITY.md) before running untrusted code.

---

## Project Identity & Upstream Relationship

- **Origin & Code Identifiers**: Testa was originally developed under the internal codename **`my-ego`**. Existing C++ namespaces, directories, IPC error codes, and branding constants (`src/ego_native/`, `my_ego_cli_win.cc`, `EGO_*`, `MyEgo`) remain in place for compatibility and are being migrated incrementally alongside the Seedbed-100 tracks.
- **Independent Host + Upstream SDK Compatibility**: Testa is an independent Chromium C++ native host and zero-dependency Node.js runtime. It includes a drop-in compatibility layer for the unmodified open-source [`citrolabs/ego-lite`](https://github.com/citrolabs/ego-lite) `ego-browser` SDK (MIT; pinned SHA-256 in [UPSTREAM_PINS.json](UPSTREAM_PINS.json); the upstream bundle itself inlines `acorn` and `tslib`, see [docs/third-party.md](docs/third-party.md)).
- **Initial Public Release Note**: This repository is published as a clean flattened open-source snapshot of `0.3.0` exported from our development workspace.

---

## Why Testa?

Autonomous browser agents increasingly operate for hours inside authenticated web sessions—reading untrusted DOM trees, crossing origin boundaries, and sharing desktops with human operators. Wrapping stock Chrome with external DevTools ports or disabling OS sandboxes creates unacceptable security and reliability gaps.

**Testa** moves containment, isolation, human takeover, and accessibility observation into Chromium C++ itself:

- **Out-of-process binary IPC (`16–17 ms` P50)**: Replaces `--remote-debugging-port` and yellow debugging infobars with a local Windows Named Pipe transport (`4B uint32 LE` length header + optional `1B` `0x01` fast-path CDP prefix + UTF-8 JSON; `0x02` reserved in constants, POSIX UDS reserved in protocol) and a standalone Win32 C++20 thin CLI (`4.2×–4.5×` faster IPC latency vs. the Official `ego-browser 0.6.4.31` embedded-runtime baseline).
- **Strict OS Sandbox Integrity (`4/4` LPAC)**: Static ThinLTO release builds run `NetworkService` inside `--service-sandbox-type=network` (`*S-1-15-2-2=OK`) with `0` fallbacks and `0` `--no-sandbox` flags.
- **Engine-Side Policy & Human Sovereignty**: Native `guarded` policy blocks `13/13` adversarial CDP vectors with structured `EGO_POLICY_BLOCKED`, strips sensitive headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`), supports `pause_all_v1` emergency stop, fail-closed startup on corrupted policy config, and human `revokeSpace` with InfoBar-gated takeover approval.
- **Multi-Agent Parallel Pool & Ephemeral OTR Isolation**: Process-isolated worker pool (`2.77×` P50 / `2.63×–3.08×` across 10 interleaved rounds for 4 concurrent agents) with `0%` cross-agent and post-close leakage across `document.cookie`, `HttpOnly` cookies, and `localStorage`.
- **Low-Entropy Cross-OOPIF Observation**: Native `ui::AXTreeCombiner` ref unification + incremental `snapshotDiff` (`99.22%–99.51%` reduction on DOM mutation: `232 B`; `99.55%–99.72%` on repeat unchanged poll: `134 B` on 181 refs) and local `pageFind` excerpt filtering.

---

## Architecture

```text
  [Thin Win32 C++20 CLI / Local Control Plane (127.0.0.1 Bearer Auth)]
                 |  Wire Protocol v1 (Windows Named Pipe; UDS reserved)
                 v
  [Supervisor Daemon (runtime/daemon.mjs) — Zero npm deps in runtime]
     |-- Worker pool (queue cap 32, 4 MiB output cap), SDK path allowlist
     v
  [Isolated Agent Worker (runtime/daemon-worker.mjs)]
     |-- Strips human control token immediately on startup
     |-- Drop-in compatibility shim for unmodified citrolabs/ego-lite SDK
     v
  [Patched Chromium Browser Process (src/ego_native/ + patches/)]
     |-- ego_ipc_transport    (Win32 Named Pipe server + framing)
     |-- ego_native           (content::DevToolsAgentHostClient bridge)
     '-- ego_shell_host       (TaskSpace lifecycle, guarded/full gate,
                               pause_all_v1, AXTreeCombiner diff, ring capture)
```

### Repository Footprint

| Path | Role |
| :--- | :--- |
| `src/ego_native/` | `13,185` total lines (`12,029` non-comment LoC; includes `1,804`-line standalone M1 smoke server + `BUILD.gn`) of C++20 native IPC, CDP bridge, shell host, and Win32 thin CLI |
| `patches/` | `4` numbered patchsets across `23` Chromium `161.0.8205.0` files (incl. `2,747` new lines in `ego_chrome_extra_parts.{h,cc}`): host mount, `5` device/media chooser hooks supporting `18` takeover reason keys, `AXTreeCombiner` + Blink protected-value tagging, and Windows LPAC `NetworkService` sandbox |
| `configs/` | Reproducible Chromium GN args (`dev`, `perf`, `release`; proprietary media/Widevine flags disabled by default in public configs) |
| `runtime/` | Zero-dependency Node.js `22+` ESM daemon, isolated workers, wire codec, local `127.0.0.1` dashboard/onboarding UI, and `node:test` suites |
| `bench/` | Offline synthetic efficiency harness (`efficiency.mjs`, mock dry-run by default), live observation scripts (`live.mjs`, `rounds.mjs`), and sanitized Wave 2 JSON artifacts in [bench/results/](bench/results/README.md) |

---

## Verified Benchmark Summary

Audited per-round JSON artifacts are published in [bench/results/](bench/results/README.md) (`ab-phase6-wave2-release-local10r-ab.json`, 10-round interleaved alternating `[a,b]` / `[b,a]` vs. Official `ego-browser 0.6.4.31`, `RECOMPUTE_MISMATCHES=0`):

| Metric / Suite | Verified Result | Artifact / Notes |
| :--- | :--- | :--- |
| **IPC Ping (`S1_ping`, 30 samples)** | `17 ms` P50 (`30/30`) | `4.3×` faster than `73 ms` baseline (`ab-phase6-wave2-release-local10r-ab.json`) |
| **Metadata (`S1`, 10 rounds)** | `17 ms` P50 (`10/10`) | `4.2×` faster than `71 ms` baseline (`ab-phase6-wave2-release-local10r-ab.json`) |
| **AXTree `snapshotDiff` (`S11`)** | `232 B` mut / `134 B` repeat | `99.22%–99.51%` (mutated) / `99.55%–99.72%` (unchanged) on 181 refs |
| **Adversarial CDP Gate (`S14`)** | `13/13` `EGO_POLICY_BLOCKED` | `10/10` rounds + positive `full` controls & human restore |
| **4-Agent Parallel Pool (`S16`)** | `2.77×` P50 (`2.63×–3.08×` range) | `4,189 ms` serial vs `1,513 ms` parallel (R10); `0%` OTR leakage |
| **Windows LPAC Sandbox (`S15`)** | `4/4` (`*S-1-15-2-2=OK`) | `NetworkService=["network"]`, `0` fallbacks (Release & Portable v3) |
| **Upstream Compatibility E2E** | `92/92 (100%)` | `1,478` assertions (`166.0s`) on upstream `citrolabs/ego-lite` E2E suite |

---

## Quick Verification (No Chromium Rebuild Required)

Requires Node.js `22+`:

```bash
# 1. Offline protocol, Named Pipe, efficiency & rounds tests (clean-clone safe;
#    tests requiring sibling citrolabs/ego-lite SDK auto-skip if absent)
node --test bench/efficiency.test.mjs bench/rounds.test.mjs runtime/integration.test.mjs

# 2. Offline synthetic efficiency harness (mock dry-run — never launches a browser)
node bench/efficiency.mjs --format json
```

On Windows with PowerShell (`5.1+` / `pwsh`):

```powershell
# 3. Read-only check against a local Chromium 161.0.8205.0 checkout
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 -ChromiumSrc <chromium>\src -Check -Json

# 4. Windows reproducibility tests (requires PowerShell)
node --test runtime/phase7-reproduce.test.mjs runtime/phase7-source.test.mjs
```

---

## Known Limitations & Threat Model

We document containment boundaries honestly rather than overstating them:

1. **Trusted Local Script Boundary**: `guarded` mode enforces policy at the Chromium CDP layer to mitigate web prompt injection and unintended browser actions. It is **not yet an OS-level sandbox** around untrusted local Node.js scripts (which run with host OS user privileges).
2. **Engine-Level Covert Egress (Seedbed-100 Roadmap)**: CDP-layer policy gates cannot yet block covert exfiltration triggered inside a page via image beacons, CSS URLs, or cross-origin form submissions. Pushing per-TaskSpace egress filtering into Chromium's `NetworkService` and origin-provenance tagging into Blink `AXObject`/`AXTreeCombiner` is our active research frontier (see [docs/SEEDBED-100-SPEC.md](docs/SEEDBED-100-SPEC.md)).
3. **Platform Coverage**: Native IPC (`ego_ipc_server_win.cc`) and LPAC sandbox hooks currently target **Windows x64**. POSIX UDS paths are protocol-reserved; Linux (`seccomp-bpf`) and macOS (`Seatbelt`) native servers are not yet implemented.
4. **Unsigned Binaries & Public Media Flags**: Local preview builds are unsigned and have no auto-updater. Public GN configs disable `proprietary_codecs`, `ffmpeg_branding = "Chrome"`, and `enable_widevine` by default.
5. **No Credential Decryption**: Testa never copies or decrypts OS DPAPI / App-Bound Encryption (`v20`) browser cookie databases.
6. **Internal Engineering Docs Language**: Root docs (`README.md`, `SECURITY.md`, `bench/README.md`, `docs/SEEDBED-100-SPEC.md`) are in English; legacy engineering notes in `docs/` (`architecture.md`, `ipc-protocol.md`, `build-windows.md`, `privacy.md`, `third-party.md`) are currently in Chinese and are being translated.

---

## License & Contact

- First-party code: [MIT License](LICENSE) (`Copyright (c) 2026 SeekSeed Labs (my-ego contributors)`).
- Upstream Chromium (BSD-3-Clause) and `citrolabs/ego-lite` (MIT) retain their respective licenses (see [THIRD_PARTY/ego-lite-LICENSE.txt](THIRD_PARTY/ego-lite-LICENSE.txt) and [docs/third-party.md](docs/third-party.md)).
- Research & technical collaboration: `research@seekseed.dev`
- Lab lead: `founder@seekseed.dev`
- Security disclosures: `security@seekseed.dev` (see [SECURITY.md](SECURITY.md))
