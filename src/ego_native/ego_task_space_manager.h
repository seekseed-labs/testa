// Copyright (c) my-ego contributors.
// Profile enumeration and TaskSpace ownership/control state machine.

#ifndef EGO_NATIVE_EGO_TASK_SPACE_MANAGER_H_
#define EGO_NATIVE_EGO_TASK_SPACE_MANAGER_H_

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

#include "base/values.h"

class Browser;

namespace ego_native {

enum class TaskSpaceOwnership {
  kUser,
  kAgent,
  kAgentDelegatedToUser,
};

struct TaskSpaceRecord {
  int64_t id = 0;
  std::string name;
  std::string created_by;   // "agent" | "user"
  TaskSpaceOwnership ownership = TaskSpaceOwnership::kAgent;
  std::string profile_id;
  std::string profile_name;
  std::string user_control_reason;  // 18 reason keys from ipc_protocol.h
  Browser* browser = nullptr;       // Weak/observed handle in Chromium UI.
};

struct NativeCallResult {
  bool ok = true;
  base::Value value;
  std::string error;
  std::string error_code;
};

// Manages Profiles, TaskSpaces, Tab creation/listing, and Agent-vs-User
// control boundaries in the browser process.
class EgoTaskSpaceManager {
 public:
  EgoTaskSpaceManager();
  EgoTaskSpaceManager(const EgoTaskSpaceManager&) = delete;
  EgoTaskSpaceManager& operator=(const EgoTaskSpaceManager&) = delete;
  ~EgoTaskSpaceManager();

  // Browser version & regular profile discovery.
  NativeCallResult GetBrowserVersion();
  NativeCallResult ListProfiles();

  // TaskSpace lifecycle.
  NativeCallResult ListTaskSpaces();
  NativeCallResult CreateTaskSpace(const std::string& name,
                                   const std::optional<std::string>& profile_id);
  NativeCallResult ClaimTaskSpace(int64_t space_id,
                                  const std::optional<std::string>& name);
  NativeCallResult CloseTaskSpace(std::optional<int64_t> space_id);
  NativeCallResult CompleteTaskSpace(std::optional<int64_t> space_id);

  // Human-in-the-loop control transitions & state display.
  NativeCallResult HandOffTaskSpace(std::optional<int64_t> space_id);
  NativeCallResult TakeOverTaskSpace(std::optional<int64_t> space_id);
  NativeCallResult SetAgentTaskState(std::optional<int64_t> space_id,
                                     const std::string& state);

  // Tab & UI helpers.
  NativeCallResult CreateTab(std::optional<int64_t> space_id,
                             const std::string& url);
  NativeCallResult ListTabs(std::optional<int64_t> space_id);
  NativeCallResult Snapshot(std::optional<int64_t> space_id,
                            const base::Value::Dict* options);
  NativeCallResult AnimationHighlightMouseToPosition(
      std::optional<int64_t> space_id,
      double x,
      double y);

  // Called by EgoPermissionInterceptor when a permission prompt / device
  // chooser appears in an agent-owned TaskSpace.
  void DelegateToUserForPermission(int64_t space_id,
                                   const std::string& reason_key);

  // Validates that `space_id` is selected, active, and under Agent control.
  // Returns nullopt if allowed, or {error, error_code} if blocked.
  std::optional<std::pair<std::string, std::string>> CheckAgentControl(
      std::optional<int64_t> space_id) const;

 private:
  int64_t next_space_id_ = 1;
  std::map<int64_t, TaskSpaceRecord> spaces_;
};

}  // namespace ego_native

#endif  // EGO_NATIVE_EGO_TASK_SPACE_MANAGER_H_
