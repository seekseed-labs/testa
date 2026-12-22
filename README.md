# Testa

**Chromium-native containment shell and adversarial evaluation substrate for autonomous browser agents.**

Built by [SeekSeed Labs](https://seekseed.dev) · MIT Licensed (first-party C++ & runtime)

> **Status (`0.3.0` · Windows x64 Preview)**: Verified Static ThinLTO Chromium `161.0.8205.0` release build passing `4/4` Windows LPAC `NetworkService` sandboxing, `92/92` real-browser E2E specs (`1,478` assertions), and `13/13` adversarial CDP containment vectors. Unsigned local preview — see [Known Limitations & Threat Model](#known-limitations--threat-model) and [SECURITY.md](SECURITY.md) before running untrusted code.

---

## Why Testa?

Autonomous browser agents increasingly operate for hours inside authenticated web sessions—reading untrusted DOM trees, crossing origin boundaries, and sharing desktops with human operators. Wrapping stock Chrome with external DevTools ports or disabling OS sandboxes creates unacceptable security and reliability gaps.

**Testa** moves containment, isolation, human takeover, and accessibility observation into Chromium C++ itself:

- **Out-of-process binary IPC (`16–17 ms` P50)**: Replaces `--remote-debugging-port` and yellow debugging infobars with a local Named Pipe transport (`4B uint32 LE + UTF-8 JSON` with `0x01`/`0x02` fast tags) and a standalone Win32 C++20 thin CLI (`4.2×–4.5×` faster IPC latency vs. embedded runtime baseline).
- **Strict OS Sandbox Integrity (`4/4` LPAC)**: Static ThinLTO release builds run `NetworkService` inside `--service-sandbox-type=network` (`*S-1-15-2-2=OK`) with `0` fallbacks and `0` `--no-sandbox` flags.
- **Engine-Side Policy & Human Sovereignty**: Native `guarded` policy blocks `13/13` adversarial CDP vectors with structured `EGO_POLICY_BLOCKED`, strips sensitive headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`), supports `pause_all_v1` emergency stop, fail-closed startup on corrupted policy config, and human `revokeSpace` with InfoBar-gated takeover approval.
- **Multi-Agent Parallel Pool & Ephemeral OTR Isolation**: Process-isolated worker pool (`2.77×–3.08×` speedup for 4 concurrent agents) with `0%` cross-agent and post-close leakage across `document.cookie`, `HttpOnly` cookies, and `localStorage`.
- **Low-Entropy Cross-OOPIF Observation (`99.22%–99.55%` reduction)**: Native `ui::AXTreeCombiner` ref unification + incremental `snapshotDiff` (`181` refs → `134 B` unchanged / `232 B` mutated) and local `pageFind` excerpt filtering.
- **Zero-Dependency Runtime & Drop-In Adapter**: Zero third-party npm dependencies in `runtime/`. Includes a zero-modification compatibility adapter verified at `92/92 (100%)` on real-browser E2E specs.

---

## Architecture

```text
  [Thin Win32 C++20 CLI / Local Control Plane (127.0.0.1 Bearer Auth)]
                 |  Wire Protocol v1 (Named Pipe; UDS reserved)
                 v
  [Supervisor Daemon (runtime/daemon.mjs) — Zero npm deps]
     |-- Worker pool (queue cap 32, 4 MiB output cap), SDK path allowlist
     v
  [Isolated Agent Worker (runtime/daemon-worker.mjs)]
     |-- Strips human control token immediately on startup
     |-- Optional protocol compatibility adapter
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
| `src/ego_native/` | `13,185` lines of custom C++20 (`BUILD.gn`, Named Pipe IPC server, CDP bridge, shell host, Win32 thin CLI, standalone M1 smoke server) |
| `patches/` | `4` numbered patchsets across `23` Chromium `161.0.8205.0` files (host mount, 18 permission/device choosers, `AXTreeCombiner` + Blink protected-value tagging, Windows LPAC `NetworkService` sandbox & branding) |
| `configs/` | Reproducible Chromium GN args (`dev`, `perf`, `release`) |
| `runtime/` | Zero-dependency Node.js 22+ ESM daemon, isolated workers, wire codec, local `127.0.0.1` dashboard/onboarding UI, and `node:test` integration suite |
| `bench/` | Offline-first deterministic efficiency harness (`efficiency.mjs`), live browser observation benchmarks (`live.mjs`, `rounds.mjs`), and interleaved A/B scripts |

---

## Verified Benchmark Summary

All numbers below are from Wave 2 Static ThinLTO Release (`ab-phase6-wave2-release-local10r-ab.json`, 10-round interleaved alternating `[a,b]` / `[b,a]`, `RECOMPUTE_MISMATCHES=0`):

| Metric / Suite | Verified Result | Notes |
| :--- | :--- | :--- |
| **IPC Ping (`S1_ping`, 30 samples)** | `17 ms` P50 (`30/30`) | `4.3×` faster than `73 ms` baseline |
| **Metadata (`S1`, 10 rounds)** | `17 ms` P50 (`10/10`) | `4.2×` faster than `71 ms` baseline |
| **AXTree `snapshotDiff` (`S11`)** | `99.55%` / `99.22%` smaller | `181` refs → `134 B` unchanged / `232 B` mutated |
| **Adversarial CDP Gate (`S14`)** | `13/13` `EGO_POLICY_BLOCKED` | Verified alongside positive `full` controls & human restore |
| **4-Agent Parallel Pool (`S16`)** | `2.77×–3.08×` speedup | `4,189 ms` serial vs `1,513 ms` parallel; `0%` OTR leakage |
| **Windows LPAC Sandbox (`S15`)** | `4/4` (`*S-1-15-2-2=OK`) | `NetworkService=["network"]`, `0` fallbacks |
| **Real-Browser E2E Regression** | `92/92 (100%)` | `1,478` assertions in `166.0s`, `0` stray processes |

---

## Quick Verification (No Chromium Rebuild Required)

Requires Node.js `22+`:

```powershell
# 1. Zero-dependency protocol, IPC, and reproducibility tests
node --test runtime/integration.test.mjs runtime/phase7-reproduce.test.mjs runtime/phase7-source.test.mjs

# 2. Offline loopback efficiency benchmark dry-run (never launches a browser)
node bench/efficiency.mjs --format json

# 3. Read-only check against a local Chromium 161.0.8205.0 checkout
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 -ChromiumSrc <chromium>\src -Check -Json

# 4. Deterministic source export hygiene check
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/export-source.ps1 -Check -Json
```

---

## Known Limitations & Threat Model

We document containment boundaries honestly rather than overstating them:

1. **Trusted Local Script Boundary**: `guarded` mode currently enforces policy at the Chromium CDP layer to mitigate web prompt injection and unintended browser actions. It is **not yet an OS-level sandbox** around untrusted local Node.js scripts (which run with current OS user privileges).
2. **Engine-Level Covert Egress (Seedbed-100 Roadmap)**: CDP-layer policy gates cannot yet block covert exfiltration triggered inside a page via image beacons, CSS URLs, or cross-origin form submissions. Pushing per-TaskSpace egress filtering and taint labels into Chromium's `NetworkService` and origin-provenance tagging into Blink `AXObject`/`AXTreeCombiner` is our active research frontier.
3. **Platform Coverage**: Native IPC (`ego_ipc_server_win.cc`) and LPAC sandbox checks currently target **Windows x64**. POSIX UDS transport constants are reserved; Linux (`seccomp-bpf`) and macOS (`Seatbelt`) native ports are in progress.
4. **Unsigned Binaries**: Local preview builds are unsigned and have no auto-updater.
5. **No Credential Decryption**: Testa never copies or decrypts OS DPAPI / App-Bound Encryption (`v20`) browser cookie databases.

---

## Roadmap: Seedbed-100

- **Track 1 — `NetworkService` C++ Egress Policy & Taint Tracking**: Per-TaskSpace Mojo capability propagation into the LPAC-sandboxed `NetworkService` process.
- **Track 2 — Blink `AXTree` Origin Provenance**: Structurally distinguish trusted chrome UI, first-party content, and untrusted cross-origin iframes in accessibility snapshots.
- **Track 3 — OS-Level Script Worker Sandbox**: AppContainer / Job Objects (Windows), `seccomp-bpf` + namespaces (Linux), and Seatbelt (macOS) around agent script execution.
- **Track 4 — Seedbed-100 Red-Team Suite**: Expand `S14` (13 vectors) into 100+ deterministic, offline-reproducible browser-agent containment benchmarks.

---

## License & Contact

- First-party code: [MIT License](LICENSE) (SeekSeed Labs contributors).
- Upstream Chromium and third-party components retain their respective licenses (see `docs/third-party.md`).
- Research partnerships: `research@seekseed.dev`
- Security disclosures: `security@seekseed.dev` (see [SECURITY.md](SECURITY.md))
