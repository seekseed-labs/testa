# Chromium Upstream Patchsets

The active, numbered Chromium patchsets live in the parent `patches/` directory against pinned Chromium `161.0.8205.0` (`a259e88d3501a6d234a6757f4940f66f07d52db2`):

1. `../0001-chrome-browser-ego-host.patch` (6 files, incl. `ego_chrome_extra_parts.{h,cc}`) — mounts `//ego_native` into `chrome/browser`, InfoBar allowlist, and Profile lifecycle hooks.
2. `../0002-chrome-permission-choosers.patch` (10 files) — hooks 5 device/media choosers (Bluetooth, HID, DisplayMedia, Serial, USB) so active agent TaskSpaces yield control cleanly back to the human operator.
3. `../0003-content-shell-and-ax-combiner.patch` (4 files) — wires `content/shell`, `ui/accessibility/ax_tree_combiner.cc`, and Blink `ax_object.cc` protected form value tagging.
4. `../0004-sandbox-and-branding.patch` (3 files) — fixes Windows LPAC `NetworkService` startup (`network_change_notifier_win.cc`), enables `kNetworkServiceSandbox` in static release builds, and sets browser branding.

## Checking & Applying Patches

From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 -ChromiumSrc <chromium>\src -Check -Json
```

See `docs/build-windows.md` for full reproducible build instructions.
