// Copyright (c) my-ego contributors.
// Internal portless/bannerless CDP bridge using content::DevToolsAgentHost.

#include "ego_native/ego_cdp_bridge.h"

#include <algorithm>
#include <string_view>
#include <utility>

#include "base/containers/span.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/time/time.h"
#include "base/values.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/focused_node_details.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "ego_native/ipc_protocol.h"

namespace ego_native {

namespace {

class EgoActionReceiptObserver
    : public content::WebContentsUserData<EgoActionReceiptObserver>,
      public content::WebContentsObserver {
 public:
  static EgoActionReceiptObserver* EnsureAttached(
      content::WebContents* web_contents) {
    if (!web_contents || web_contents->IsBeingDestroyed()) {
      return nullptr;
    }
    CreateForWebContents(web_contents);
    return FromWebContents(web_contents);
  }

  ~EgoActionReceiptObserver() override = default;

  void BeginAction() {
    action_start_time_ = base::TimeTicks::Now();
    action_active_ = true;
    nav_started_ = false;
    nav_committed_ = false;
    same_doc_nav_ = false;
    popup_opened_ = false;
    dialog_opened_ = false;
    value_changed_ = false;
    url_changed_ = false;
    dom_mutations_ = 0;
    new_dialogs_ = 0;
    tag_name_.clear();
    if (web_contents()) {
      baseline_url_ = web_contents()->GetLastCommittedURL();
    }
  }

  void EnsureTimingStarted() {
    if (!action_active_) {
      action_start_time_ = base::TimeTicks::Now();
      action_active_ = true;
    }
  }

  void SetLastTagName(std::string_view tag_name) {
    if (tag_name.empty() || tag_name.starts_with('#')) {
      return;
    }
    tag_name_ = base::ToUpperASCII(tag_name);
  }

  void RecordValueChanged(bool bump_mutation) {
    ++seq_;
    value_changed_ = true;
    if (bump_mutation) {
      ++dom_mutations_;
    }
  }

  void RecordDomMutation(int count = 1) {
    ++seq_;
    dom_mutations_ += std::max(1, count);
  }

  void NotifyDialogState(bool is_open) {
    ++seq_;
    dialog_opened_ = is_open;
    if (is_open) {
      ++new_dialogs_;
    }
  }

  base::DictValue ToDict(bool reset) {
    const GURL current_url =
        web_contents() ? web_contents()->GetLastCommittedURL() : GURL();
    const bool effective_url_changed =
        url_changed_ ||
        (current_url.is_valid() && baseline_url_.is_valid() &&
         current_url != baseline_url_);
    const double duration_ms = std::max(
        0.0, (base::TimeTicks::Now() - action_start_time_).InMillisecondsF());

    base::DictValue dict;
    dict.Set("targetId",
             EgoCdpBridge::TargetIdForWebContents(web_contents()));
    dict.Set("tagName", tag_name_);
    dict.Set("valueChanged", value_changed_);
    dict.Set("urlChanged", effective_url_changed);
    dict.Set("domMutations", dom_mutations_);
    dict.Set("newDialogs", new_dialogs_);
    dict.Set("durationMs", duration_ms);
    dict.Set("navStarted", nav_started_);
    dict.Set("navCommitted", nav_committed_);
    dict.Set("sameDocNav", same_doc_nav_);
    dict.Set("popupOpened", popup_opened_);
    dict.Set("dialogOpened", dialog_opened_);
    dict.Set("seq", static_cast<int>(seq_));
    if (reset) {
      BeginAction();
      action_active_ = false;
    }
    return dict;
  }

  // content::WebContentsObserver:
  void DidStartNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (!navigation_handle || !navigation_handle->IsInPrimaryMainFrame()) {
      return;
    }
    EnsureTimingStarted();
    ++seq_;
    if (navigation_handle->IsSameDocument()) {
      same_doc_nav_ = true;
    } else {
      nav_started_ = true;
      nav_committed_ = false;
      same_doc_nav_ = false;
    }
  }

  void DidFinishNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (!navigation_handle || !navigation_handle->IsInPrimaryMainFrame() ||
        !navigation_handle->HasCommitted()) {
      return;
    }
    ++seq_;
    if (navigation_handle->IsSameDocument()) {
      same_doc_nav_ = true;
    } else {
      nav_committed_ = true;
      ++dom_mutations_;
    }
    if (navigation_handle->GetURL() != baseline_url_ ||
        !navigation_handle->IsSameDocument()) {
      url_changed_ = true;
    }
  }

  void DOMContentLoaded(content::RenderFrameHost* render_frame_host) override {
    if (render_frame_host && render_frame_host->IsInPrimaryMainFrame()) {
      ++seq_;
      ++dom_mutations_;
    }
  }

  void TitleWasSet(content::NavigationEntry* entry) override {
    (void)entry;
    ++seq_;
    ++dom_mutations_;
  }

  void OnFocusChangedInPage(
      const content::FocusedNodeDetails& details) override {
    (void)details;
    ++seq_;
  }

  void DidOpenRequestedURL(content::WebContents* new_contents,
                           content::RenderFrameHost* source_render_frame_host,
                           const GURL& url,
                           const content::Referrer& referrer,
                           WindowOpenDisposition disposition,
                           ui::PageTransition transition,
                           bool started_from_context_menu,
                           bool renderer_initiated) override {
    (void)new_contents;
    (void)source_render_frame_host;
    (void)url;
    (void)referrer;
    (void)disposition;
    (void)transition;
    (void)started_from_context_menu;
    (void)renderer_initiated;
    ++seq_;
    popup_opened_ = true;
  }

  void BeforeUnloadDialogCancelled() override {
    ++seq_;
    dialog_opened_ = false;
  }

 private:
  explicit EgoActionReceiptObserver(content::WebContents* web_contents)
      : content::WebContentsUserData<EgoActionReceiptObserver>(*web_contents),
        content::WebContentsObserver(web_contents),
        baseline_url_(web_contents->GetLastCommittedURL()),
        action_start_time_(base::TimeTicks::Now()) {}

  friend class content::WebContentsUserData<EgoActionReceiptObserver>;
  WEB_CONTENTS_USER_DATA_KEY_DECL();

  bool nav_started_ = false;
  bool nav_committed_ = false;
  bool same_doc_nav_ = false;
  bool popup_opened_ = false;
  bool dialog_opened_ = false;
  std::string tag_name_;
  bool value_changed_ = false;
  bool url_changed_ = false;
  int dom_mutations_ = 0;
  int new_dialogs_ = 0;
  GURL baseline_url_;
  base::TimeTicks action_start_time_;
  bool action_active_ = false;
  uint64_t seq_ = 0;
};

WEB_CONTENTS_USER_DATA_KEY_IMPL(EgoActionReceiptObserver);

}  // namespace

EgoCdpBridge::EgoCdpBridge(CdpMessageCallback on_cdp_message,
                           CdpErrorCallback on_cdp_error,
                           MayAttachCheck may_attach_check,
                           ResolveWebContentsCallback resolve_web_contents,
                           MayAttachToUrlCheck may_attach_to_url_check)
    : on_cdp_message_(std::move(on_cdp_message)),
      on_cdp_error_(std::move(on_cdp_error)),
      may_attach_check_(std::move(may_attach_check)),
      resolve_web_contents_(std::move(resolve_web_contents)),
      may_attach_to_url_check_(std::move(may_attach_to_url_check)) {}

EgoCdpBridge::~EgoCdpBridge() {
  DetachAll();
}

bool EgoCdpBridge::AttachBrowserTarget() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (browser_agent_host_) {
    return true;
  }
  browser_agent_host_ = content::DevToolsAgentHost::CreateForBrowser(
      nullptr, content::DevToolsAgentHost::CreateServerSocketCallback());
  if (!browser_agent_host_) {
    return false;
  }
  return browser_agent_host_->AttachClient(this);
}

std::string EgoCdpBridge::EnsureAttachedForWebContents(
    content::WebContents* web_contents) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!web_contents) {
    return std::string();
  }
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetOrCreateFor(web_contents);
  if (!host) {
    return std::string();
  }
  const auto it = std::ranges::find(attached_hosts_, host);
  if (it == attached_hosts_.end()) {
    if (host->AttachClient(this)) {
      attached_hosts_.push_back(host);
    }
  }
  return host->GetId();
}

void EgoCdpBridge::DetachAll() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (browser_agent_host_) {
    browser_agent_host_->DetachClient(this);
    browser_agent_host_.reset();
  }
  // Iterate over a local copy because DetachClient() can notify observers.
  auto hosts = std::move(attached_hosts_);
  attached_hosts_.clear();
  for (const auto& host : hosts) {
    if (host) {
      host->DetachClient(this);
    }
  }
  ego_automated_disabled_sessions_.clear();
  internal_detach_ids_.clear();
}

void EgoCdpBridge::DetachTargetSession(const std::string& session_id) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (session_id.empty() || !browser_agent_host_) {
    return;
  }
  const int detach_id = next_internal_detach_id_--;
  base::DictValue params;
  params.Set("sessionId", session_id);
  base::DictValue cmd;
  cmd.Set("id", detach_id);
  cmd.Set("method", "Target.detachFromTarget");
  cmd.Set("params", std::move(params));
  if (std::optional<std::string> json = base::WriteJson(cmd)) {
    internal_detach_ids_.insert(detach_id);
    browser_agent_host_->DispatchProtocolMessage(
        this, base::as_byte_span(*json));
  }
}

void EgoCdpBridge::SendRawCdpMessage(const std::string& json_payload) {
  SendRawCdpMessageView(json_payload);
}

void EgoCdpBridge::SendRawCdpMessageView(std::string_view json_payload) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (json_payload.empty()) {
    if (on_cdp_error_) {
      on_cdp_error_.Run("CDP message must not be empty",
                        ipc::kErrInvalidArgument);
    }
    return;
  }

  if (json_payload.find("\"egoAutomated.") != std::string_view::npos) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(json_payload, base::JSON_PARSE_RFC);
    if (dict.has_value()) {
      const std::string* method = dict->FindString("method");
      if (method && method->starts_with("egoAutomated.")) {
        const base::Value* id_val = dict->Find("id");
        const std::string* sid = dict->FindString("sessionId");
        const std::string session_key = sid ? *sid : std::string();

        base::DictValue resp;
        if (id_val) {
          resp.Set("id", id_val->Clone());
        }
        if (sid && !sid->empty()) {
          resp.Set("sessionId", *sid);
        }

        if (*method == "egoAutomated.ping") {
          base::DictValue res;
          res.Set("result", "pong");
          resp.Set("result", std::move(res));
        } else if (*method == "egoAutomated.disable") {
          ego_automated_disabled_sessions_.insert(session_key);
          resp.Set("result", base::DictValue());
        } else if (*method == "egoAutomated.enable") {
          ego_automated_disabled_sessions_.erase(session_key);
          resp.Set("result", base::DictValue());
        } else if (*method == "egoAutomated.beginAction") {
          const base::DictValue* params = dict->FindDict("params");
          const std::string* tid =
              params ? params->FindString("targetId") : nullptr;
          content::WebContents* wc =
              resolve_web_contents_
                  ? resolve_web_contents_.Run(session_key,
                                              tid ? *tid : std::string())
                  : nullptr;
          if (auto* observer = EgoActionReceiptObserver::EnsureAttached(wc)) {
            observer->BeginAction();
          }
          base::DictValue res;
          res.Set("ok", wc != nullptr);
          resp.Set("result", std::move(res));
        } else if (*method == "egoAutomated.setActionContext") {
          const base::DictValue* params = dict->FindDict("params");
          const std::string* tid =
              params ? params->FindString("targetId") : nullptr;
          content::WebContents* wc =
              resolve_web_contents_
                  ? resolve_web_contents_.Run(session_key,
                                              tid ? *tid : std::string())
                  : nullptr;
          if (auto* observer = EgoActionReceiptObserver::EnsureAttached(wc)) {
            if (params) {
              if (const std::string* tag = params->FindString("tagName");
                  tag && !tag->empty()) {
                observer->SetLastTagName(*tag);
              }
              if (params->FindBool("valueChanged").value_or(false)) {
                observer->RecordValueChanged(/*bump_mutation=*/false);
              }
              if (std::optional<int> dom_mut =
                      params->FindInt("domMutations");
                  dom_mut.has_value() && *dom_mut > 0) {
                observer->RecordDomMutation(*dom_mut);
              }
            }
          }
          base::DictValue res;
          res.Set("ok", wc != nullptr);
          resp.Set("result", std::move(res));
        } else if (*method == "egoAutomated.getActionReceipt") {
          const base::DictValue* params = dict->FindDict("params");
          const std::string* tid =
              params ? params->FindString("targetId") : nullptr;
          const bool reset =
              params ? params->FindBool("reset").value_or(false) : false;
          content::WebContents* wc =
              resolve_web_contents_
                  ? resolve_web_contents_.Run(session_key,
                                              tid ? *tid : std::string())
                  : nullptr;
          if (!wc) {
            base::DictValue err;
            err.Set("code", -32602);
            err.Set("message",
                    "Target WebContents not found for egoAutomated.getActionReceipt");
            resp.Set("error", std::move(err));
          } else {
            resp.Set("result", GetActionReceiptForWebContents(wc, reset));
          }
        } else {
          base::DictValue err;
          err.Set("code", -32601);
          err.Set("message", "'" + *method + "' wasn't found");
          resp.Set("error", std::move(err));
        }

        if (std::optional<std::string> out = base::WriteJson(resp);
            out.has_value() && on_cdp_message_) {
          on_cdp_message_.Run(*out);
        }
        return;
      }
    }
  }

  if (resolve_web_contents_ &&
      (json_payload.find("\"Input.") != std::string_view::npos ||
       json_payload.find("\"DOM.") != std::string_view::npos ||
       json_payload.find("\"Page.navigate") != std::string_view::npos)) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(json_payload, base::JSON_PARSE_RFC);
    if (dict.has_value()) {
      const std::string* method = dict->FindString("method");
      const std::string* sid = dict->FindString("sessionId");
      if (method && sid && !sid->empty()) {
        content::WebContents* wc =
            resolve_web_contents_.Run(*sid, std::string());
        if (auto* observer = EgoActionReceiptObserver::EnsureAttached(wc)) {
          const base::DictValue* params = dict->FindDict("params");
          if (*method == "Input.dispatchMouseEvent") {
            const std::string* type =
                params ? params->FindString("type") : nullptr;
            if (type && (*type == "mousePressed" || *type == "mouseReleased")) {
              observer->EnsureTimingStarted();
            }
          } else if (*method == "Input.insertText" ||
                     *method == "Input.imeSetComposition") {
            observer->EnsureTimingStarted();
            const std::string* text =
                params ? params->FindString("text") : nullptr;
            if (text && !text->empty()) {
              observer->RecordValueChanged(/*bump_mutation=*/true);
            }
          } else if (*method == "Input.dispatchKeyEvent") {
            const std::string* type =
                params ? params->FindString("type") : nullptr;
            const std::string* text =
                params ? params->FindString("text") : nullptr;
            if (type &&
                (*type == "char" ||
                 (*type == "keyDown" && text && !text->empty() &&
                  *text != "\r" && *text != "\n"))) {
              observer->EnsureTimingStarted();
              observer->RecordValueChanged(/*bump_mutation=*/true);
            }
          } else if (*method == "DOM.setNodeValue") {
            observer->EnsureTimingStarted();
            observer->RecordValueChanged(/*bump_mutation=*/true);
          } else if (*method == "DOM.setAttributeValue") {
            observer->EnsureTimingStarted();
            const std::string* name =
                params ? params->FindString("name") : nullptr;
            if (name && *name == "value") {
              observer->RecordValueChanged(/*bump_mutation=*/true);
            } else {
              observer->RecordDomMutation(1);
            }
          } else if (*method == "DOM.setFileInputFiles") {
            observer->EnsureTimingStarted();
            observer->SetLastTagName("INPUT");
            observer->RecordValueChanged(/*bump_mutation=*/true);
          } else if (*method == "DOM.focus" || *method == "Page.navigate") {
            observer->EnsureTimingStarted();
          }
        }
      }
    }
  }

  if (!AttachBrowserTarget()) {
    if (on_cdp_error_) {
      on_cdp_error_.Run("Browser DevToolsAgentHost is unavailable",
                        ipc::kErrCdpChannelUnavailable);
    }
    return;
  }
  browser_agent_host_->DispatchProtocolMessage(
      this, base::as_byte_span(json_payload));
}

// static
std::string EgoCdpBridge::TargetIdForWebContents(
    content::WebContents* web_contents) {
  if (!web_contents) {
    return std::string();
  }
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetOrCreateFor(web_contents);
  return host ? host->GetId() : std::string();
}

// static
void EgoCdpBridge::EnsureReceiptObserverForWebContents(
    content::WebContents* web_contents) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  EgoActionReceiptObserver::EnsureAttached(web_contents);
}

// static
void EgoCdpBridge::NotifyDialogStateForWebContents(
    content::WebContents* web_contents,
    bool is_open) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (auto* observer = EgoActionReceiptObserver::EnsureAttached(web_contents)) {
    observer->NotifyDialogState(is_open);
  }
}

// static
base::DictValue EgoCdpBridge::GetActionReceiptForWebContents(
    content::WebContents* web_contents,
    bool reset) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (auto* observer = EgoActionReceiptObserver::EnsureAttached(web_contents)) {
    return observer->ToDict(reset);
  }
  base::DictValue empty;
  empty.Set("targetId", TargetIdForWebContents(web_contents));
  empty.Set("tagName", "");
  empty.Set("valueChanged", false);
  empty.Set("urlChanged", false);
  empty.Set("domMutations", 0);
  empty.Set("newDialogs", 0);
  empty.Set("durationMs", 0.0);
  empty.Set("navStarted", false);
  empty.Set("navCommitted", false);
  empty.Set("sameDocNav", false);
  empty.Set("popupOpened", false);
  empty.Set("dialogOpened", false);
  empty.Set("seq", 0);
  return empty;
}

void EgoCdpBridge::DispatchProtocolMessage(
    content::DevToolsAgentHost* agent_host,
    base::span<const uint8_t> message) {
  (void)agent_host;
  if (!on_cdp_message_) {
    return;
  }
  const std::string_view text = base::as_string_view(message);
  if (!internal_detach_ids_.empty() &&
      text.find("\"id\"") != std::string_view::npos) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (dict.has_value()) {
      if (std::optional<int> id_val = dict->FindInt("id");
          id_val.has_value() && internal_detach_ids_.erase(*id_val) > 0) {
        return;
      }
    }
  }
  if (text.find("\"Runtime.consoleAPICalled\"") != std::string_view::npos) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (dict.has_value() && !dict->Find("id")) {
      const std::string* method = dict->FindString("method");
      if (method && *method == "Runtime.consoleAPICalled") {
        const std::string* sid = dict->FindString("sessionId");
        const std::string session_key = sid ? *sid : std::string();
        if (!ego_automated_disabled_sessions_.contains(session_key)) {
          return;
        }
      }
    }
  } else if (text.find("\"Target.detachedFromTarget\"") !=
             std::string_view::npos) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (dict.has_value()) {
      const std::string* method = dict->FindString("method");
      if (method && *method == "Target.detachedFromTarget") {
        if (const base::DictValue* params = dict->FindDict("params")) {
          if (const std::string* sid = params->FindString("sessionId")) {
            ego_automated_disabled_sessions_.erase(*sid);
          }
        }
      }
    }
  } else if (resolve_web_contents_ &&
             (text.find("\"nodeName\"") != std::string_view::npos ||
              text.find("\"DOM.") != std::string_view::npos)) {
    std::optional<base::DictValue> dict =
        base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
    if (dict.has_value()) {
      const std::string* sid = dict->FindString("sessionId");
      if (sid && !sid->empty()) {
        content::WebContents* wc =
            resolve_web_contents_.Run(*sid, std::string());
        if (auto* observer = EgoActionReceiptObserver::EnsureAttached(wc)) {
          if (const base::DictValue* result = dict->FindDict("result")) {
            if (const base::DictValue* node = result->FindDict("node")) {
              if (const std::string* node_name = node->FindString("nodeName")) {
                observer->SetLastTagName(*node_name);
              } else if (const std::string* local_name =
                             node->FindString("localName")) {
                observer->SetLastTagName(*local_name);
              }
            }
          } else if (const std::string* method = dict->FindString("method")) {
            if (*method == "DOM.attributeModified" ||
                *method == "DOM.characterDataModified" ||
                *method == "DOM.childNodeInserted" ||
                *method == "DOM.childNodeRemoved" ||
                *method == "DOM.childNodeCountUpdated" ||
                *method == "DOM.documentUpdated") {
              observer->RecordDomMutation(1);
              if (*method == "DOM.attributeModified") {
                const base::DictValue* params = dict->FindDict("params");
                const std::string* attr_name =
                    params ? params->FindString("name") : nullptr;
                if (attr_name && *attr_name == "value") {
                  observer->RecordValueChanged(/*bump_mutation=*/false);
                }
              }
            }
          }
        }
      }
    }
  }
  on_cdp_message_.Run(text);
}

void EgoCdpBridge::AgentHostClosed(content::DevToolsAgentHost* agent_host) {
  if (agent_host == browser_agent_host_.get()) {
    browser_agent_host_.reset();
    return;
  }
  std::erase_if(attached_hosts_,
                [agent_host](const scoped_refptr<content::DevToolsAgentHost>& h) {
                  return h.get() == agent_host;
                });
}

bool EgoCdpBridge::MayAttachToURL(const GURL& url, bool is_webui) {
  if (is_webui || url.SchemeIs("chrome") || url.SchemeIs("edge") ||
      url.SchemeIs("devtools") || url.SchemeIs("chrome-untrusted")) {
    return false;
  }
  if (may_attach_to_url_check_ &&
      !may_attach_to_url_check_.Run(url, is_webui)) {
    return false;
  }
  return url.is_empty() || url.SchemeIsHTTPOrHTTPS() ||
         url.SchemeIs("about") || url.SchemeIs("data") ||
         url.SchemeIs("blob") || url.SchemeIs("file") ||
         url.SchemeIs("chrome-extension");
}

bool EgoCdpBridge::MayAttachToRenderFrameHost(
    content::RenderFrameHost* render_frame_host) {
  if (!may_attach_check_) {
    return true;
  }
  if (!render_frame_host) {
    return false;
  }
  content::WebContents* wc =
      content::WebContents::FromRenderFrameHost(render_frame_host);
  return may_attach_check_.Run(wc, render_frame_host->GetBrowserContext());
}

bool EgoCdpBridge::MayAttachToWorker(content::DevToolsAgentHost* agent_host) {
  if (!may_attach_check_) {
    return true;
  }
  if (!agent_host) {
    return false;
  }
  content::WebContents* wc = agent_host->GetWebContents();
  if (!wc && !agent_host->GetParentId().empty()) {
    std::string parent_id = agent_host->GetParentId();
    for (int hop = 0; hop < 8 && !wc && !parent_id.empty(); ++hop) {
      scoped_refptr<content::DevToolsAgentHost> parent =
          content::DevToolsAgentHost::GetForId(parent_id);
      if (!parent) {
        break;
      }
      wc = parent->GetWebContents();
      parent_id = parent->GetParentId();
    }
  }
  return may_attach_check_.Run(wc, agent_host->GetBrowserContext());
}

bool EgoCdpBridge::IsTrusted() {
  return true;
}

bool EgoCdpBridge::MayReadLocalFiles() {
  return true;
}

bool EgoCdpBridge::MayWriteLocalFiles() {
  return true;
}

bool EgoCdpBridge::AllowUnsafeOperations() {
  return true;
}

std::string EgoCdpBridge::GetTypeForMetrics() {
  return "RemoteDebugger";
}

content::DevToolsAgentHostClient::PeerMetadata EgoCdpBridge::GetPeerMetadata() {
  return {.transport_type = PeerMetadata::TransportType::kPipe};
}

}  // namespace ego_native
