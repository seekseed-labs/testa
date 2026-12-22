# Patch 0002: Full Chrome `ChromeBrowserMainExtraPartsEgo` Host Hook (`chrome.exe`)

> Baseline Chromium commit: `a259e88d35` (`G:\chromium\src`)  
> Build dir: `G:\chromium\src\out\perf` (`args.perf-win32gb.gn`)

## Purpose
Integrates `//ego_native:ego_shell_host` into the full desktop Chromium `chrome` target (`chrome.exe` / `chrome.dll`) without breaking `content_shell.exe` or normal non-`--ego-pipe` Chrome launches:
1. Adds [ego_chrome_extra_parts.h](file:///G:/chromium/src/chrome/browser/ego_chrome_extra_parts.h) and [ego_chrome_extra_parts.cc](file:///G:/chromium/src/chrome/browser/ego_chrome_extra_parts.cc) (`ChromeBrowserMainExtraPartsEgo`).
2. Activates **only** when `--ego-pipe=\\.\pipe\...` is passed on the process command line.
3. Wires Chrome subsystems into `ego_native::ShellWindowOps`:
   - `ProfileManager` / `ProfileAttributesStorage` / `ProfileObserver` real profile enumeration (`isDefault` exclusively on `last_used_base`), loading, and Host invalidation (`EgoShellHost::OnProfileDestroyed` on `OnProfileWillBeDestroyed`)
   - `GlobalBrowserCollection` / `BrowserCollectionObserver` (`OnBrowserCreated`/`OnBrowserClosed`) registering human-opened normal windows (`EgoShellHost::RegisterUserWindow`, `createdBy: "user"`, `ownership: "user"`, `UpdateSpaceTabsMetadata`) alongside agent `CreateSpaceTab` windows (`Browser` + `BrowserWindowCreateParams` `1280x780` + `TabStripModelObserver` + `beforeunload`-safe close)
   - `ScopedKeepAlive` kept active while idle, released on `Browser.close` via `ShellWindowOps::on_browser_close` (`keep_alive_.reset()`) so `chrome.exe` exits gracefully with code 0
   - `aura::WindowOcclusionTracker::ScopedForceVisible` + `EgoControlInfoBarDelegate` (`"Take Over"` InfoBar with tracked `owned_infobar_delegates_` + UAF-safe `accepting_delegate_`, dynamically updated by `set_agent_task_state`) + non-hit-testable Views ring overlay (`highlight_mouse`, `TYPE_POPUP`, `accept_events = false`, 700ms timer) toggled via `SetSpaceVisibility(space_id, visible)` (starting immediately on `HandleCreateTaskSpace` together with `IncrementCapturerCount(..., stay_awake=false)`)
   - `permissions::PermissionRequestManager::Observer` + WebUSB (`ChromeUsbDelegate`), WebSerial (`ChromeSerialDelegate`), WebHID (`ChromeHidDelegate`), Bluetooth (`ChromeBluetoothDelegateImplClient`), and `getDisplayMedia` screen picker (`DisplayMediaAccessHandler`) forwarding via `EgoShellHost::NotifyPermissionPromptForWebContents`

## Modified Files
- [chrome_browser_main.cc](file:///G:/chromium/src/chrome/browser/chrome_browser_main.cc): includes `"chrome/browser/ego_chrome_extra_parts.h"` and appends `ChromeBrowserMainExtraPartsEgo` in `ChromeBrowserMainParts::Create()`.
- [confirm_infobar_creation_allowlist.h](file:///G:/chromium/src/chrome/browser/infobars/confirm_infobar_creation_allowlist.h): adds `friend class ChromeBrowserMainExtraPartsEgo;` for `EgoControlInfoBarDelegate`.
- [BUILD.gn](file:///G:/chromium/src/chrome/browser/BUILD.gn): adds `ego_chrome_extra_parts.{h,cc}`, `"//chrome/browser/infobars"`, `"//components/infobars/content"`, `"//components/infobars/core"`, `"//components/permissions"`, `"//ego_native:ego_shell_host"`, and `"//ui/aura"` (under `if (use_aura)`) to `source_set("core")` under `!is_android`.
- Device/media picker hooks (`"//ego_native:ego_shell_host"` deps added): [chrome_usb_delegate.cc](file:///G:/chromium/src/chrome/browser/usb/chrome_usb_delegate.cc), [chrome_serial_delegate.cc](file:///G:/chromium/src/chrome/browser/serial/chrome_serial_delegate.cc), [chrome_hid_delegate.cc](file:///G:/chromium/src/chrome/browser/hid/chrome_hid_delegate.cc), [chrome_bluetooth_delegate_impl_client.cc](file:///G:/chromium/src/chrome/browser/bluetooth/chrome_bluetooth_delegate_impl_client.cc), and [display_media_access_handler.cc](file:///G:/chromium/src/chrome/browser/media/webrtc/display_media_access_handler.cc).
- [ax_tree_combiner.cc](file:///G:/chromium/src/ui/accessibility/ax_tree_combiner.cc): preserves each node's pre-remap Blink `DOMNodeId` in `ax::mojom::IntAttribute::kDOMNodeIdDeprecated`, remaps negative generated `offset_container_id` values (`!= ui::kInvalidAXNodeID`), and propagates each `kRootWebArea`'s pre-combine `AXTreeID` in `ax::mojom::StringAttribute::kAppId` to descendant nodes inside `AXTreeCombiner::ProcessTree()` before `MapId()` rewrites `node.id`.
- Build, Launch & Profile Sync: [args.perf-win32gb.gn](file:///g:/ego/my-ego/configs/args.perf-win32gb.gn) & [args.release-win64gb.gn](file:///g:/ego/my-ego/configs/args.release-win64gb.gn) enable `proprietary_codecs = true` and `ffmpeg_branding = "Chrome"` (`use_thin_lto = false` noted for 32GB safety in release template). [launch-my-ego.mjs](file:///g:/ego/my-ego/runtime/launch-my-ego.mjs) + [profile-sync.mjs](file:///g:/ego/my-ego/runtime/profile-sync.mjs) + [chrome-sync-bridge](file:///g:/ego/my-ego/extensions/chrome-sync-bridge/manifest.json) add `--list-browser-profiles`, `--sync-from <chrome|edge|brave>`, `--cookie-bridge`, and `--attach`, pass `--disable-field-trial-config` (without `--no-sandbox` or `--disable-gpu-sandbox`), and exit via `Browser.close` cleanly.

## Verification Commands
```powershell
Remove-Item Env:INCLUDE, Env:LIB, Env:LIBPATH, Env:VSINSTALLDIR -ErrorAction SilentlyContinue
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:vs2022_install = 'D:\Visual Studio Community'
Set-Location G:\chromium\src
& "G:\chromium\src\third_party\ninja\ninja.exe" -C out/perf -j 14 chrome content_shell
```
