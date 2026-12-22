// Copyright (c) my-ego contributors.
// Milestone-1 content_shell IPC + CDP host bridging Wire Protocol v1 over
// WinNamedPipeServer to content::Shell windows and content::DevToolsAgentHost.

#ifndef EGO_NATIVE_EGO_SHELL_HOST_H_
#define EGO_NATIVE_EGO_SHELL_HOST_H_

#include <array>
#include <cstdint>
#include <deque>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/values.h"
#include "ego_native/ego_cdp_bridge.h"
#include "ego_native/ego_ipc_server.h"

class GURL;

namespace content {
class BrowserContext;
class DevToolsAgentHost;
class WebContents;
}  // namespace content

namespace gfx {
class Size;
}  // namespace gfx

namespace ui {
struct AXTreeUpdate;
}  // namespace ui

namespace ego_native {

// Command-line switch enabling the M1 IPC host inside content_shell:
//   content_shell.exe --ego-pipe=\\.\pipe\my-ego-<pid>
inline constexpr char kEgoPipeSwitch[] = "ego-pipe";
// Optional control-plane token required for `hello({ role: "human" })`.
inline constexpr char kEgoHumanTokenSwitch[] = "ego-human-token";
// When present, fail closed until authenticated human `hydratePolicyState`.
inline constexpr char kEgoRequireHydrationSwitch[] = "ego-require-hydration";
// When present, boot with the global human pause-all gate engaged.
inline constexpr char kEgoStartPausedSwitch[] = "ego-start-paused";
// Initial default policy for newly created agent spaces ("full" | "guarded").
inline constexpr char kEgoDefaultPolicySwitch[] = "ego-default-policy";
// Enable/disable native sensitive-domain auto-guard ("1" | "0", default "1").
inline constexpr char kEgoAutoGuardSwitch[] = "ego-auto-guard";
// Enforce ephemeral OTR isolation for new agent spaces ("1" | "0", default "0").
inline constexpr char kEgoEphemeralTasksSwitch[] = "ego-ephemeral-tasks";

// Embedder-supplied window lifecycle callbacks so `//ego_native:ego_shell_host`
// depends only on `//content/public/browser` with zero circular dependency on
// `//content/shell:content_shell_lib`.
struct ShellWindowOps {
  using CreateWindowCallback = base::RepeatingCallback<content::WebContents*(
      content::BrowserContext*,
      const GURL&)>;
  using CloseWindowCallback =
      base::RepeatingCallback<void(content::WebContents*)>;
  using WindowCountCallback = base::RepeatingCallback<size_t()>;

  // Optional Chrome embedder hooks for multi-profile, tabbed Browser windows,
  // and PermissionRequestManager integration.
  using ListProfilesCallback = base::RepeatingCallback<base::ListValue()>;
  using ResolveProfileCallback =
      base::RepeatingCallback<content::BrowserContext*(const std::string&)>;
  using CreateSpaceTabCallback =
      base::RepeatingCallback<content::WebContents*(int64_t space_id,
                                                    content::BrowserContext*,
                                                    const GURL&,
                                                    const std::string&)>;
  using CloseSpaceCallback = base::RepeatingCallback<void(int64_t space_id)>;
  using ListSpaceWebContentsCallback =
      base::RepeatingCallback<std::vector<content::WebContents*>(
          int64_t space_id)>;
  using GetActiveWebContentsCallback =
      base::RepeatingCallback<content::WebContents*(int64_t space_id)>;
  using AttachWebContentsCallback =
      base::RepeatingCallback<void(int64_t space_id, content::WebContents*)>;
  using SetSpaceVisibilityCallback =
      base::RepeatingCallback<void(int64_t space_id, bool active, bool handoff)>;
  // Select the tab without raising the platform window. nullopt asks the
  // regular DevTools implementation to handle an unmanaged window.
  using SelectBackgroundTabCallback = base::RepeatingCallback<
      std::optional<bool>(int64_t space_id, content::WebContents*)>;
  using SetAgentTaskStateCallback =
      base::RepeatingCallback<void(int64_t space_id, const std::string& text)>;
  using HighlightMouseCallback =
      base::RepeatingCallback<void(int64_t space_id, double x, double y)>;
  using RequestClaimApprovalCallback = base::RepeatingCallback<void(
      int64_t space_id,
      const std::string& client_label,
      base::OnceCallback<void(bool approved)> done)>;
  using CreateEphemeralProfileCallback =
      base::RepeatingCallback<content::BrowserContext*(
          content::BrowserContext* base_ctx)>;
  using DestroyEphemeralProfileCallback =
      base::RepeatingCallback<void(content::BrowserContext* ephemeral_ctx)>;
  using OpenUserWindowCallback =
      base::RepeatingCallback<bool(content::BrowserContext* ctx,
                                   const GURL& url)>;
  using CreateSpaceTabInGroupCallback =
      base::RepeatingCallback<content::WebContents*(
          int64_t space_id,
          content::BrowserContext* ctx,
          const GURL& url,
          const std::string& group_title)>;

  ShellWindowOps();
  ShellWindowOps(const ShellWindowOps&);
  ShellWindowOps& operator=(const ShellWindowOps&);
  ShellWindowOps(ShellWindowOps&&);
  ShellWindowOps& operator=(ShellWindowOps&&);
  ~ShellWindowOps();

  std::string browser_version = "0.2.0-myego-content-shell";
  CreateWindowCallback create_window;
  CloseWindowCallback close_window;
  WindowCountCallback window_count;

  ListProfilesCallback list_profiles;
  ResolveProfileCallback resolve_profile;
  CreateSpaceTabCallback create_space_tab;
  CloseSpaceCallback close_space;
  ListSpaceWebContentsCallback list_space_web_contents;
  GetActiveWebContentsCallback get_active_web_contents;
  AttachWebContentsCallback attach_web_contents;
  SetSpaceVisibilityCallback set_space_visibility;
  SelectBackgroundTabCallback select_background_tab;
  SetAgentTaskStateCallback set_agent_task_state;
  HighlightMouseCallback highlight_mouse;
  RequestClaimApprovalCallback request_claim_approval;
  CreateEphemeralProfileCallback create_ephemeral_profile;
  DestroyEphemeralProfileCallback destroy_ephemeral_profile;
  OpenUserWindowCallback open_user_window;
  CreateSpaceTabInGroupCallback create_space_tab_in_group;
  base::RepeatingClosure on_browser_close;
};

// Hosts Wire Protocol v1 (`docs/ipc-protocol.md`) inside Chromium's
// `content_shell` or full `chrome` process on the Browser UI thread, running
// Named Pipe socket I/O on a `base::ThreadPool` `MayBlock` sequence and
// dispatching real `content::WebContents` / `content::DevToolsAgentHost` work
// on `BrowserThread::UI`.
class EgoShellHost {
 public:
  EgoShellHost(content::BrowserContext* browser_context,
               ShellWindowOps window_ops);
  EgoShellHost(const EgoShellHost&) = delete;
  EgoShellHost& operator=(const EgoShellHost&) = delete;
  ~EgoShellHost();

  // Starts the global host if `--ego-pipe=<endpoint>` is present on the
  // current process command line. Safe to call once in
  // `PreMainMessageLoopRun()`.
  static void StartFromCommandLine(content::BrowserContext* browser_context,
                                   ShellWindowOps window_ops);

  // Stops and destroys the global host if active. Safe to call in
  // `PostMainMessageLoopRun()`.
  static void ShutdownGlobal();

  // Called by Chrome's PermissionRequestManager observer when a permission
  // prompt appears on a TaskSpace tab, handing control back to the user.
  static void NotifyPermissionPrompt(int64_t space_id,
                                     const std::string& reason_key);

  // Called by Chrome picker/chooser delegates to hand control back to the user
  // for the TaskSpace owning `web_contents`.
  static void NotifyPermissionPromptForWebContents(
      content::WebContents* web_contents,
      const std::string& reason);

  // Called by Chrome's ProfileObserver when a BrowserContext/Profile is about
  // to be destroyed so the host clears dangling pointers and bound spaces.
  static void OnProfileDestroyed(content::BrowserContext* browser_context);

  // Called by Chrome's embedder when a TaskSpace browser window is closed
  // outside `closeTaskSpace()` (e.g. by the human user).
  static void OnSpaceBrowserClosed(int64_t space_id);

  // Called by Chrome's embedder when a regular human-opened Browser window is
  // created, returning the new TaskSpace id (or 0 if host is inactive).
  static int64_t RegisterUserWindow(
      content::BrowserContext* browser_context,
      const std::string& profile_id,
      const std::string& profile_name,
      const std::vector<content::WebContents*>& initial_tabs);

  // Called by Chrome's embedder when tabs in a Browser window change so
  // `listTaskSpaces` exposes up-to-date `recentTabTitles` and tab tracking.
  static void UpdateSpaceTabsMetadata(
      int64_t space_id,
      const std::vector<content::WebContents*>& tabs);

  bool Start(const std::string& pipe_name);
  void Stop();
  void SetHumanToken(std::string token);
  void SetRequireHydration(bool required);
  void SetStartPaused(bool paused, std::string reason = "human_paused");
  void SetInitialDefaultPolicy(std::string_view mode);
  void SetInitialAutoGuardEnabled(bool enabled);
  void SetInitialRequireEphemeral(bool required);
  void OnPermissionPromptForSpace(int64_t space_id,
                                  const std::string& reason_key);
  void OnPermissionPromptForWebContents(content::WebContents* web_contents,
                                        const std::string& reason);
  void OnProfileDestroyedOnUiThread(content::BrowserContext* browser_context);
  void OnSpaceBrowserClosedOnUiThread(int64_t space_id);
  int64_t RegisterUserWindowOnUiThread(
      content::BrowserContext* browser_context,
      const std::string& profile_id,
      const std::string& profile_name,
      const std::vector<content::WebContents*>& initial_tabs);
  void UpdateSpaceTabsMetadataOnUiThread(
      int64_t space_id,
      const std::vector<content::WebContents*>& tabs);

 private:
  enum class ClientRole {
    kAgent,
    kHuman,
  };

  struct ClientIdentity {
    std::string principal_id = "default";
    std::string label;
    ClientRole role = ClientRole::kAgent;
    bool watch_pause = false;
  };

  enum class SpaceOp {
    kSelect,
    kRead,
    kOperate,
    kCdp,
    kHandOff,
    kComplete,
    kClose,
    kSetPolicy,
    kNetworkCapture,
    kSnapshot,
    kRevoke,
  };

  struct SnapshotFrameEntry {
    std::string frame_id;
    std::string parent_frame_id;
    std::string url;
    std::string ax_tree_id;
    std::string document_token;
  };

  struct TabEntry {
    base::WeakPtr<content::WebContents> web_contents;
    scoped_refptr<content::DevToolsAgentHost> agent_host;
    std::string target_id;
    base::ScopedClosureRunner capturer_handle;
  };

  struct TaskSpaceEntry {
    static constexpr size_t kMaxBufferedHandoffEvents = 128;

    int64_t id = 0;
    std::string task_id;
    std::string name;
    std::string created_by = "agent";
    std::string profile_id = "Default";
    std::string profile_name;
    raw_ptr<content::BrowserContext> profile_context = nullptr;
    std::string ownership = "agent";  // "agent" | "agentDelegatedToUser" | "user"
    std::string state = "agent";
    std::string user_control_reason;
    bool agent_active = false;
    bool capturers_enabled = false;
    bool claim_approved = false;
    bool claim_approval_pending = false;
    bool revoked_by_pause = false;
    bool auto_guarded = false;
    std::string sensitive_match;
    std::string policy_mode = "full";  // "full" | "guarded"
    bool allow_runtime_evaluate = false;
    bool allow_cookie_reads = false;
    bool allow_chrome_settings = false;
    bool allow_external_downloads = false;
    bool policy_locked_by_human = false;
    bool is_ephemeral_profile = false;
    std::string window_mode = "window";
    std::string owner_principal = "default";
    std::string owner_label;
    std::string hand_off_reason;
    base::TimeTicks lease_deadline;
    uint64_t control_generation = 1;
    WinNamedPipeServer::ClientId last_client_id = 0;
    std::vector<std::string> recent_tab_titles;
    std::deque<std::string> buffered_handoff_events;
    bool handoff_buffer_overflowed = false;
    std::vector<TabEntry> tabs;

    struct SnapshotBaseline {
      static constexpr size_t kMaxEntries = 16u;
      static constexpr size_t kMaxTotalBytes = 4u * 1024u * 1024u;

      std::string content;
      std::vector<std::string> lines;
      bool lines_ready = false;
      size_t approx_bytes = 0;
      uint64_t last_used_seq = 0;
    };
    uint64_t snapshot_baseline_seq = 0;
    size_t snapshot_baseline_bytes = 0;
    std::unordered_map<std::string, SnapshotBaseline> snapshot_baselines;

    struct SnapshotRefTable {
      static constexpr size_t kMaxTables = 8u;
      static constexpr size_t kMaxEntriesPerTable = 4096u;

      std::string document_key;
      int next_ref_id = 1;
      uint64_t epoch = 0;
      uint64_t last_used_seq = 0;
      std::unordered_map<std::string, std::pair<int, uint64_t>> node_to_ref;
    };
    uint64_t snapshot_ref_table_seq = 0;
    std::unordered_map<std::string, SnapshotRefTable> snapshot_ref_tables;

    struct NetworkCaptureEntry {
      std::string request_id;
      std::string target_id;
      std::string url;
      std::string method;
      std::string resource_type;
      int status = 0;
      std::string status_text;
      std::string mime_type;
      base::DictValue headers;
      std::string body;
      bool base64_encoded = false;
      bool body_truncated = false;
      bool failed = false;
      std::string error_text;
      double timestamp = 0.0;
      size_t payload_bytes = 0;
    };

    struct NetworkCaptureState {
      static constexpr size_t kMaxEntries = 100u;
      static constexpr size_t kMaxPayloadBytes = 4u * 1024u * 1024u;
      static constexpr size_t kMaxInflight = 256u;

      bool enabled = false;
      bool include_body = true;
      std::string url_pattern;
      std::vector<int> status_codes;
      std::optional<int> status_min;
      std::optional<int> status_max;
      size_t max_body_bytes = 512u * 1024u;
      size_t total_payload_bytes = 0;
      size_t evicted_count = 0;
      std::unordered_map<std::string, NetworkCaptureEntry> inflight;
      std::deque<std::string> inflight_order;
      std::deque<NetworkCaptureEntry> entries;
    };
    NetworkCaptureState network_capture;
  };

  struct OpenDialogState {
    WinNamedPipeServer::ClientId opened_by_client_id = 0;
    base::DictValue params;
  };

  struct PendingSentinelDialogHandle {
    WinNamedPipeServer::ClientId client_id = 0;
    base::Value original_id;
    std::string client_session_id;
    std::string target_id;
  };

  struct PendingSentinelNetworkBody {
    int64_t space_id = 0;
    uint64_t control_generation = 0;
    std::string target_id;
    std::string request_id;
  };

  // UI-thread dispatchers:
  void HandleFrameOnUiThread(WinNamedPipeServer::ClientId client_id,
                             const std::string& json_frame);
  void HandleDisconnectOnUiThread(WinNamedPipeServer::ClientId client_id);
  void DispatchRpc(WinNamedPipeServer::ClientId client_id,
                   const base::Value* id_value,
                   const std::string& method,
                   const base::DictValue& params);
  void HandleSnapshot(WinNamedPipeServer::ClientId client_id,
                      std::optional<base::Value> id_copy,
                      const base::DictValue& params);
  void OnSnapshotTreeReceived(WinNamedPipeServer::ClientId client_id,
                              std::optional<base::Value> id_copy,
                              int64_t space_id,
                              uint64_t captured_generation,
                              std::string captured_owner_principal,
                              std::string principal_id,
                              std::string page_title,
                              std::string scope,
                              std::string main_frame_id,
                              std::string main_document_token,
                              std::string page_origin,
                              std::string page_url,
                              std::string frames_fingerprint,
                              std::optional<int> root_backend_node_id,
                              std::string root_frame_id,
                              bool include_stable_locator,
                              bool interactive_only,
                              std::vector<SnapshotFrameEntry> frames,
                              int viewport_width,
                              int viewport_height,
                              size_t max_chars,
                              std::string snapshot_target_id,
                              bool diff_mode,
                              std::optional<bool> include_refs,
                              bool page_delta,
                              bool reset_baseline,
                              ui::AXTreeUpdate& update);
  void CompleteClaimTaskSpace(WinNamedPipeServer::ClientId client_id,
                              const base::Value* id_value,
                              TaskSpaceEntry* space,
                              const std::string& new_name);
  void OnClaimApprovalResult(WinNamedPipeServer::ClientId client_id,
                             std::optional<base::Value> id_copy,
                             int64_t space_id,
                             std::string new_name,
                             bool approved);

  // Per-client & sentinel EgoCdpBridge callbacks (UI thread):
  EgoCdpBridge* GetOrCreateBridgeForClient(
      WinNamedPipeServer::ClientId client_id);
  void EnsureSentinelBridge();
  void EnsureSentinelAttachedForTarget(const std::string& target_id);
  void OnClientCdpMessage(WinNamedPipeServer::ClientId client_id,
                          std::string_view json_payload);
  void OnClientCdpSendError(WinNamedPipeServer::ClientId client_id,
                            const std::string& message,
                            const std::string& error_code);
  bool CanClientAttach(WinNamedPipeServer::ClientId client_id,
                       content::WebContents* web_contents,
                       content::BrowserContext* browser_context);
  bool CanClientAttachUrl(WinNamedPipeServer::ClientId client_id,
                          const GURL& url,
                          bool is_webui);
  content::WebContents* ResolveWebContentsForClientSession(
      WinNamedPipeServer::ClientId client_id,
      const std::string& session_id,
      const std::string& target_id);
  void OnSentinelCdpMessage(std::string_view json_payload);
  void OnSentinelCdpError(const std::string& message,
                          const std::string& error_code);
  void OnCdpSendErrorForClient(
      std::optional<WinNamedPipeServer::ClientId> client_id,
      const std::string& message,
      const std::string& error_code);
  void DispatchCdpFromClient(WinNamedPipeServer::ClientId client_id,
                             std::string_view cdp_payload,
                             std::optional<int64_t> explicit_space_id);
  bool CheckGuardedPolicyForCdp(WinNamedPipeServer::ClientId client_id,
                                const TaskSpaceEntry* space,
                                const std::string& method,
                                const base::DictValue& cdp_dict,
                                const std::string& session_key);
  void SyncSentinelNetworkForSpace(TaskSpaceEntry* space);
  void HandleSentinelNetworkEvent(const std::string& session_id,
                                  const std::string& method,
                                  const base::DictValue* params);
  void HandleSentinelNetworkBodyReply(int cmd_id, const base::DictValue& dict);
  static void RecordNetworkCaptureEntry(
      TaskSpaceEntry* space,
      TaskSpaceEntry::NetworkCaptureEntry entry);
  void FlushBufferedHandoffEvents(TaskSpaceEntry* space,
                                  WinNamedPipeServer::ClientId client_id);

  // ThreadPool I/O marshaling:
  bool SendEnvelopeToClient(WinNamedPipeServer::ClientId client_id,
                            base::DictValue envelope);
  void SendTaggedCdpToClient(WinNamedPipeServer::ClientId client_id,
                             std::string_view payload);
  void SendResult(WinNamedPipeServer::ClientId client_id,
                  const base::Value* id_value,
                  base::Value result);
  void SendError(WinNamedPipeServer::ClientId client_id,
                 const base::Value* id_value,
                 const std::string& error,
                 const std::string& error_code);

  TaskSpaceEntry* FindSpace(WinNamedPipeServer::ClientId client_id,
                            const base::DictValue& params);
  TaskSpaceEntry* FindSpaceByTargetId(const std::string& target_id);
  TaskSpaceEntry* FindSpaceByWebContents(content::WebContents* web_contents,
                                         bool sync_if_missing = false);
  content::WebContents* FindWebContentsByTargetId(const std::string& target_id);
  TaskSpaceEntry* ResolveTargetEventSpace(const base::DictValue* params,
                                          std::string_view session_key);
  const TabEntry* CreateShellTabLocked(TaskSpaceEntry* space,
                                       const std::string& url);
  void SyncTabsFromEmbedder(TaskSpaceEntry* space);
  void UpdateSpaceCapturers(TaskSpaceEntry* space, bool enabled);
  void DetachSentinelsForSpace(TaskSpaceEntry* space);
  void DetachClientCdpSessionsForSpace(int64_t space_id);
  void RevokeSpaceInternal(TaskSpaceEntry* space,
                           const std::string& reason,
                           bool by_human,
                           bool revoked_by_pause = false);
  bool IsAgentGateBlocked(WinNamedPipeServer::ClientId client_id,
                          const base::Value* id_value,
                          bool is_cdp = false);
  base::DictValue BuildHostPolicyStateDict(bool include_sensitive_domains) const;
  std::string FindSensitiveDomainMatch(std::string_view text_or_url) const;
  bool EnforceSensitiveDomainAutoGuard(TaskSpaceEntry* space,
                                       std::string_view candidate_url = {},
                                       std::string_view candidate_title = {});
  std::vector<int64_t> SweepAutoGuardAcrossAgentSpaces();
  std::vector<int64_t> PauseAllAgentSpaces(const std::string& reason);
  void NotifyPauseObservers();
  const ClientIdentity& GetClientIdentity(
      WinNamedPipeServer::ClientId client_id) const;
  void RenewLease(TaskSpaceEntry* space);
  bool AuthorizeSpace(WinNamedPipeServer::ClientId client_id,
                      const base::Value* id_value,
                      const TaskSpaceEntry* space,
                      SpaceOp op,
                      bool is_cdp = false);
  bool CheckAgentControl(WinNamedPipeServer::ClientId client_id,
                         const base::Value* id_value,
                         const TaskSpaceEntry* space,
                         bool is_cdp = false);
  base::ListValue BuildTabList(TaskSpaceEntry* space);
  static void RefreshRecentTabTitles(TaskSpaceEntry* space);
  static void PruneDeadTabs(TaskSpaceEntry* space);

  raw_ptr<content::BrowserContext> browser_context_;
  ShellWindowOps window_ops_;
  scoped_refptr<base::SingleThreadTaskRunner> ui_task_runner_;
  scoped_refptr<base::SequencedTaskRunner> io_task_runner_;

  std::unique_ptr<WinNamedPipeServer> pipe_server_;
  std::unordered_map<WinNamedPipeServer::ClientId, std::unique_ptr<EgoCdpBridge>>
      client_bridges_;
  std::unique_ptr<EgoCdpBridge> dialog_sentinel_bridge_;

  std::unordered_set<WinNamedPipeServer::ClientId> connected_clients_;
  std::unordered_map<WinNamedPipeServer::ClientId, ClientIdentity>
      client_identities_;
  std::unordered_map<WinNamedPipeServer::ClientId, int64_t>
      client_selected_space_;
  std::optional<std::array<uint8_t, 32>> human_token_digest_;
  std::string default_policy_mode_ = "full";
  bool default_policy_set_by_human_ = false;
  bool hydration_required_ = false;
  bool policy_hydrated_ = true;
  bool agents_paused_ = false;
  std::string pause_reason_;
  int64_t pause_generation_ = 0;
  bool auto_guard_enabled_ = true;
  bool require_ephemeral_ = false;
  std::vector<std::string> sensitive_domains_;
  std::unordered_map<std::string, int64_t> cdp_session_to_space_;
  std::unordered_map<std::string, WinNamedPipeServer::ClientId>
      cdp_session_to_client_;
  std::unordered_map<std::string, std::string> cdp_session_to_target_;
  std::unordered_map<std::string, int64_t> target_to_space_;
  std::unordered_map<std::string, OpenDialogState> open_dialogs_by_target_;
  int next_sentinel_cdp_id_ = 1;
  std::unordered_map<int, std::string> pending_sentinel_attaches_;
  std::unordered_map<int, PendingSentinelDialogHandle>
      pending_sentinel_dialog_handles_;
  std::unordered_map<int, PendingSentinelNetworkBody>
      pending_sentinel_network_bodies_;
  std::unordered_set<std::string> sentinel_network_enabled_sessions_;
  std::unordered_map<std::string, std::string> sentinel_target_to_session_;
  std::unordered_map<std::string, std::string> sentinel_session_to_target_;
  int64_t next_space_id_ = 1;
  std::map<int64_t, TaskSpaceEntry> task_spaces_;
  bool stopping_ = false;

  base::WeakPtrFactory<EgoShellHost> weak_factory_{this};
};

}  // namespace ego_native

#endif  // EGO_NATIVE_EGO_SHELL_HOST_H_
