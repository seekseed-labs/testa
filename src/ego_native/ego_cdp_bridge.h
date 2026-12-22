// Copyright (c) my-ego contributors.
// Internal portless/bannerless CDP bridge using content::DevToolsAgentHost.

#ifndef EGO_NATIVE_EGO_CDP_BRIDGE_H_
#define EGO_NATIVE_EGO_CDP_BRIDGE_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/values.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"

namespace content {
class BrowserContext;
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace ego_native {

// Bridges raw CDP JSON payloads between an out-of-process IPC host and
// Chromium's `content::DevToolsAgentHost` without opening
// `--remote-debugging-port` or showing the debugger infobar banner.
//
// Must be created, invoked, and destroyed on the Browser UI thread.
class EgoCdpBridge : public content::DevToolsAgentHostClient {
 public:
  using CdpMessageCallback =
      base::RepeatingCallback<void(std::string_view json_payload)>;
  using CdpErrorCallback =
      base::RepeatingCallback<void(const std::string& message,
                                   const std::string& error_code)>;
  using MayAttachCheck =
      base::RepeatingCallback<bool(content::WebContents* web_contents,
                                   content::BrowserContext* browser_context)>;
  using MayAttachToUrlCheck =
      base::RepeatingCallback<bool(const GURL& url, bool is_webui)>;
  using ResolveWebContentsCallback =
      base::RepeatingCallback<content::WebContents*(
          const std::string& session_id,
          const std::string& target_id)>;

  EgoCdpBridge(CdpMessageCallback on_cdp_message,
               CdpErrorCallback on_cdp_error,
               MayAttachCheck may_attach_check = {},
               ResolveWebContentsCallback resolve_web_contents = {},
               MayAttachToUrlCheck may_attach_to_url_check = {});
  EgoCdpBridge(const EgoCdpBridge&) = delete;
  EgoCdpBridge& operator=(const EgoCdpBridge&) = delete;
  ~EgoCdpBridge() override;

  // Attaches to the browser-level `DevToolsAgentHost` via
  // `DevToolsAgentHost::CreateForBrowser`. Idempotent.
  bool AttachBrowserTarget();

  // Ensures a `DevToolsAgentHost` exists for `web_contents`, attaches this
  // client if not yet attached, and returns its stable target id.
  std::string EnsureAttachedForWebContents(content::WebContents* web_contents);

  // Detaches from `browser_agent_host_` and all attached target hosts.
  void DetachAll();

  // Detaches a single child CDP session via `Target.detachFromTarget`.
  void DetachTargetSession(const std::string& session_id);

  // Dispatches a raw JSON-encoded CDP command through `browser_agent_host_`
  // (which handles both browser-level methods and flattened `sessionId` child
  // commands). Invokes `on_cdp_error_` if the browser host is unavailable.
  void SendRawCdpMessage(const std::string& json_payload);
  void SendRawCdpMessageView(std::string_view json_payload);

  // Returns the stable DevTools targetId for `web_contents`.
  static std::string TargetIdForWebContents(content::WebContents* web_contents);

  // WebContentsObserver-based per-target action receipts.
  static void EnsureReceiptObserverForWebContents(
      content::WebContents* web_contents);
  static void NotifyDialogStateForWebContents(
      content::WebContents* web_contents,
      bool is_open);
  static base::DictValue GetActionReceiptForWebContents(
      content::WebContents* web_contents,
      bool reset = false);

  // content::DevToolsAgentHostClient overrides (verified vs Chromium a259e88d35):
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override;
  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override;
  bool MayAttachToURL(const GURL& url, bool is_webui) override;
  bool MayAttachToRenderFrameHost(
      content::RenderFrameHost* render_frame_host) override;
  bool MayAttachToWorker(content::DevToolsAgentHost* agent_host) override;
  bool IsTrusted() override;
  bool MayReadLocalFiles() override;
  bool MayWriteLocalFiles() override;
  bool AllowUnsafeOperations() override;
  std::string GetTypeForMetrics() override;
  PeerMetadata GetPeerMetadata() override;

 private:
  CdpMessageCallback on_cdp_message_;
  CdpErrorCallback on_cdp_error_;
  MayAttachCheck may_attach_check_;
  ResolveWebContentsCallback resolve_web_contents_;
  MayAttachToUrlCheck may_attach_to_url_check_;
  scoped_refptr<content::DevToolsAgentHost> browser_agent_host_;
  std::vector<scoped_refptr<content::DevToolsAgentHost>> attached_hosts_;
  std::unordered_set<std::string> ego_automated_disabled_sessions_;
  int next_internal_detach_id_ = -1000000;
  std::unordered_set<int> internal_detach_ids_;
};

}  // namespace ego_native

#endif  // EGO_NATIVE_EGO_CDP_BRIDGE_H_
