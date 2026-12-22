# Audited Benchmark Artifacts (`Wave 2 Static ThinLTO Release`)

These JSON files are sanitized copies of the Wave 2 interleaved A/B and containment runs cited in `README.md` and on `https://seekseed.dev/`. Only local developer filesystem paths and usernames have been replaced with `<USER_HOME>`, `<WORKSPACE>`, and `<TEMP>` placeholders; every scenario round, latency sample, pass/fail flag, and `timingSummary` value is preserved verbatim (`RECOMPUTE_MISMATCHES=0`).

## Included Files

- `ab-phase6-wave2-release-local10r-ab.json` — 10-round interleaved deterministic local A/B (`r1:a,b | r2:b,a | ... | r10:b,a`) comparing Testa (`my-ego` Static ThinLTO Release) vs. Official `ego-browser 0.6.4.31` (embedded runtime baseline).
- `ab-phase6-wave2-release-warm3r-ab.json` — 3-round interleaved full `S1–S16` A/B separating deterministic local checks from live-web variance.
- `ab-phase6-wave2-release-cold.json` — Cold-start single-round `S1–S16` verification under `--strict-network-sandbox`.
- `ab-phase6-wave2-portable-v3.json` — Clean portable ZIP out-of-the-box verification (`ACL_BEFORE_HAS_LPAC=False`, verifying automatic `*S-1-15-2-2` LPAC ACL setup and `NetworkService=["network"]`).

## Notes on Baseline & Build Flags

- **Reference Baseline**: Target A in the interleaved A/B files is Official `ego-browser 0.6.4.31` (CitroLabs embedded runtime).
- **Media Codecs in Wave 2**: The Wave 2 local release build included opt-in media flags when measuring `S7`/`S15` codec checks; the public `configs/args.release-win64gb.gn` in this repository comments out `proprietary_codecs`, `ffmpeg_branding`, and `enable_widevine` by default for patent cleanliness.
- **Recomputing Summaries**: Every scenario records per-round raw entries in `scenarioRounds[key]` so `timingSummary[key]` P50/P95/pass-rate figures can be independently recomputed with zero mismatches.
