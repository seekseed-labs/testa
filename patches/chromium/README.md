# Chromium Upstream Integration Patches

This directory holds minimal, cleanly isolated patch files (`.patch`) that wire
`//ego_native` (`src/ego_native/`) into an upstream Chromium checkout (`src/`).

## Expected Patch Footprint

Keeping our code under a dedicated `src/ego_native/` component minimizes rebase
conflicts across Chromium milestone updates. Only three small touchpoints in
upstream Chromium are required:

1. `0001-build-wire-ego-native.patch`
   - Adds `//ego_native:ego_native` to `chrome/browser/BUILD.gn` `deps`.
2. `0002-chrome-browser-init-ego-services.patch`
   - Instantiates `ego::EgoIpcServer` and `ego::EgoTaskSpaceManager` on the
     browser UI thread inside `ChromeBrowserMainParts::PostBrowserStart()`.
   - Tears them down cleanly during `PostMainMessageLoopRun()`.
3. `0003-permissions-and-dialogs-task-space-hooks.patch`
   - Hooks `PermissionRequestManager::Observer` and
     `javascript_dialogs::TabModalDialogManager` so active agent TaskSpaces can
     auto-hand-off on user permission prompts and fast-fail blocking JS dialogs
     when `EGO_TASK_SPACE_USER_IN_CONTROL` or modal-wait rules apply.

## Applying & Exporting Patches

From `<chromium>/src` (with `ego_native` symlinked or copied to `src/ego_native`):

```powershell
git apply g:\ego\my-ego\patches\chromium\*.patch
```

No `.patch` files are applied automatically during Phase 4 environment setup;
patches will be generated against the pinned Chromium tag once `fetch chromium`
completes.
