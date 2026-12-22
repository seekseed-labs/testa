# Patch 0001: Wire `//ego_native:ego_shell_host` into `content_shell` (M1)

Pinned upstream Chromium revision: `a259e88d35` (`G:\chromium\src`).

All M1 logic lives out-of-tree under `g:\ego\my-ego\src\ego_native\`. Because
`//ego_native:ego_shell_host` receives `ShellWindowOps` callbacks from
`ShellBrowserMainParts` and depends only on `//content/public/browser`, wiring
it into `content_shell_lib` creates **zero GN circular dependencies** and
touches only ~18 lines across 2 upstream files.

---

## Step 0: Mount `ego_native` into `G:\chromium\src\ego_native`

```powershell
cmd /c mklink /J G:\chromium\src\ego_native g:\ego\my-ego\src\ego_native
```

---

## File 1: `content/shell/BUILD.gn`

In `static_library("content_shell_lib")` (`content/shell/BUILD.gn:177`, `deps`
block at lines `323-382`):

```gn
  deps = [
    ...
    "//device/bluetooth",
    "//ego_native:ego_shell_host",
    "//media",
    ...
  ]
```

---

## File 2: `content/shell/browser/shell_browser_main_parts.cc`

Actual verified line numbers in `G:\chromium\src\content\shell\browser\shell_browser_main_parts.cc` (`a259e88d35`):

1. **Includes (`lines 32-36`)**:

```cpp
#include "content/shell/browser/shell.h"
#include "content/shell/browser/shell_browser_context.h"
#include "content/shell/browser/shell_devtools_manager_delegate.h"
#include "content/shell/browser/shell_platform_delegate.h"
#include "content/shell/common/shell_switches.h"
#include "ego_native/ego_shell_host.h"
```

2. **`ShellBrowserMainParts::PreMainMessageLoopRun()` (`lines 183-194`)**:

```cpp
int ShellBrowserMainParts::PreMainMessageLoopRun() {
#if BUILDFLAG(IS_FUCHSIA)
  fuchsia_view_presenter_ = std::make_unique<FuchsiaViewPresenter>();
#endif

  InitializeBrowserContexts();
  Shell::Initialize(CreateShellPlatformDelegate());
  net::NetModule::SetResourceProvider(PlatformResourceProvider);
  ShellDevToolsManagerDelegate::StartHttpHandler(browser_context_.get());
  InitializeMessageLoopContext();

  ego_native::ShellWindowOps window_ops;
  window_ops.create_window = base::BindRepeating(
      [](BrowserContext* ctx, const GURL& url) -> WebContents* {
        Shell* shell = Shell::CreateNewWindow(ctx, url, nullptr, gfx::Size());
        return shell ? shell->web_contents() : nullptr;
      });
  window_ops.close_window = base::BindRepeating([](WebContents* wc) {
    if (Shell* shell = Shell::FromWebContents(wc)) {
      shell->Close();
    }
  });
  window_ops.window_count =
      base::BindRepeating([]() -> size_t { return Shell::windows().size(); });
  ego_native::EgoShellHost::StartFromCommandLine(browser_context_.get(),
                                                 std::move(window_ops));
  return 0;
}
```

3. **`ShellBrowserMainParts::PostMainMessageLoopRun()` (`lines 201-213`)**:

```cpp
void ShellBrowserMainParts::PostMainMessageLoopRun() {
  DCHECK_EQ(Shell::windows().size(), 0u);
  ego_native::EgoShellHost::ShutdownGlobal();
  ShellDevToolsManagerDelegate::StopHttpHandler();
  browser_context_.reset();
  ...
```

---

## Verification Command (after baseline `content_shell` builds)

> Note: Use native `ninja.exe` rather than `autoninja`/`siso` when the Windows SDK uses a cross-drive NTFS junction (`siso` hashfs fails to resolve cross-drive junctions). Verified incremental rebuild after Patch 0001: `[6/6]` targets in `13.45s`.

```powershell
. g:\ego\my-ego\scripts\env.ps1
Set-Location G:\chromium\src
G:\depot_tools\gn.bat gen out/dev
G:\chromium\src\third_party\ninja\ninja.exe -C out/dev -j 14 content_shell
```

Smoke launch against unmodified `ego-browser`:

```powershell
G:\chromium\src\out\dev\content_shell.exe --ego-pipe=\\.\pipe\my-ego-m1
```
