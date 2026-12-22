// Copyright (c) my-ego contributors.
// Wire Protocol v1 constants, error codes, and method identifiers.
// Kept 1:1 with docs/ipc-protocol.md and runtime/protocol.mjs.

#ifndef EGO_NATIVE_IPC_PROTOCOL_H_
#define EGO_NATIVE_IPC_PROTOCOL_H_

#include <cstddef>
#include <cstdint>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace ego_native::ipc {

inline constexpr uint32_t kProtocolVersion = 1;
inline constexpr size_t kFrameHeaderBytes = 4;
inline constexpr uint32_t kMaxFrameBytes = 16u * 1024u * 1024u;  // 16 MiB

// Binary fast-path frame tags (optional 1-byte prefix; JSON frames start with '{').
inline constexpr uint8_t kFastTagCdp = 0x01;
inline constexpr uint8_t kFastTagCdpError = 0x02;

// Envelope field keys.
inline constexpr char kKeyId[] = "id";
inline constexpr char kKeyMethod[] = "method";
inline constexpr char kKeyParams[] = "params";
inline constexpr char kKeyResult[] = "result";
inline constexpr char kKeyError[] = "error";
inline constexpr char kKeyErrorCode[] = "error_code";
inline constexpr char kKeyEvent[] = "event";
inline constexpr char kKeyPayload[] = "payload";
inline constexpr char kKeyMessage[] = "message";

// Server-to-client push event names.
inline constexpr char kEventCdpMessage[] = "cdp_message";
inline constexpr char kEventCdpError[] = "cdp_error";
inline constexpr char kEventPauseStateChanged[] = "pause_state_changed";

// IPC method names (useTaskSpace, onCDPMessage,
// onSendCDPMessageError live on the JS shim side to preserve sync semantics).
inline constexpr char kMethodHello[] = "hello";
inline constexpr char kMethodGetBrowserVersion[] = "getBrowserVersion";
inline constexpr char kMethodListProfiles[] = "listProfiles";
inline constexpr char kMethodListTaskSpaces[] = "listTaskSpaces";
inline constexpr char kMethodCreateTaskSpace[] = "createTaskSpace";
inline constexpr char kMethodClaimTaskSpace[] = "claimTaskSpace";
inline constexpr char kMethodSelectTaskSpace[] = "selectTaskSpace";
inline constexpr char kMethodCloseTaskSpace[] = "closeTaskSpace";
inline constexpr char kMethodCompleteTaskSpace[] = "completeTaskSpace";
inline constexpr char kMethodHandOffTaskSpace[] = "handOffTaskSpace";
inline constexpr char kMethodTakeOverTaskSpace[] = "takeOverTaskSpace";
inline constexpr char kMethodRevokeSpace[] = "revokeSpace";
inline constexpr char kMethodSetAgentTaskState[] = "setAgentTaskState";
inline constexpr char kMethodCreateTab[] = "createTab";
inline constexpr char kMethodListTabs[] = "listTabs";
inline constexpr char kMethodSnapshot[] = "snapshot";
inline constexpr char kMethodAnimationHighlightMouseToPosition[] =
    "animationHighlightMouseToPosition";
inline constexpr char kMethodSendCdpMessage[] = "sendCDPMessage";
inline constexpr char kMethodSetSpacePolicy[] = "setSpacePolicy";
inline constexpr char kMethodSetDefaultPolicy[] = "setDefaultPolicy";
inline constexpr char kMethodGetHostPolicyState[] = "getHostPolicyState";
inline constexpr char kMethodSetPauseState[] = "setPauseState";
inline constexpr char kMethodSetAutoGuardPolicy[] = "setAutoGuardPolicy";
inline constexpr char kMethodHydratePolicyState[] = "hydratePolicyState";
inline constexpr char kMethodOpenUserWindow[] = "openUserWindow";
inline constexpr char kMethodEnableNetworkCapture[] = "enableNetworkCapture";
inline constexpr char kMethodGetNetworkCaptures[] = "getNetworkCaptures";
inline constexpr char kMethodClearNetworkCaptures[] = "clearNetworkCaptures";

// Capability identifiers advertised in `hello` responses (Phase 7+).
inline constexpr char kCapPauseAllV1[] = "pause_all_v1";
inline constexpr char kCapPauseEventsV1[] = "pause_events_v1";
inline constexpr char kCapPolicyHydrationV1[] = "policy_hydration_v1";
inline constexpr char kCapNativeAutoGuardV1[] = "native_auto_guard_v1";
inline constexpr char kCapHostPolicyStateV1[] = "host_policy_state_v1";
inline constexpr char kCapTaskIsolationV1[] = "task_isolation_v1";

// Native EGO_* error codes.
inline constexpr char kErrAgentPaused[] = "EGO_AGENT_PAUSED";
inline constexpr char kErrBrowserUnavailable[] = "EGO_BROWSER_UNAVAILABLE";
inline constexpr char kErrCdpChannelUnavailable[] =
    "EGO_CDP_CHANNEL_UNAVAILABLE";
inline constexpr char kErrCdpSendFailed[] = "EGO_CDP_SEND_FAILED";
inline constexpr char kErrInvalidArgument[] = "EGO_INVALID_ARGUMENT";
inline constexpr char kErrInvalidResultPayload[] = "EGO_INVALID_RESULT_PAYLOAD";
inline constexpr char kErrOperationFailed[] = "EGO_OPERATION_FAILED";
inline constexpr char kErrPolicyBlocked[] = "EGO_POLICY_BLOCKED";
inline constexpr char kErrProfileNotFound[] = "EGO_PROFILE_NOT_FOUND";
inline constexpr char kErrResultConversionFailed[] =
    "EGO_RESULT_CONVERSION_FAILED";
inline constexpr char kErrSnapshotFailed[] = "EGO_SNAPSHOT_FAILED";
inline constexpr char kErrTaskHostDisconnected[] = "EGO_TASK_HOST_DISCONNECTED";
inline constexpr char kErrTaskSpaceInactive[] = "EGO_TASK_SPACE_INACTIVE";
inline constexpr char kErrTaskSpaceNameInUse[] = "EGO_TASK_SPACE_NAME_IN_USE";
inline constexpr char kErrTaskSpaceNotFound[] = "EGO_TASK_SPACE_NOT_FOUND";
inline constexpr char kErrTaskSpaceNotSelected[] =
    "EGO_TASK_SPACE_NOT_SELECTED";
inline constexpr char kErrTaskSpaceUnavailable[] = "EGO_TASK_SPACE_UNAVAILABLE";
inline constexpr char kErrTaskSpaceUserInControl[] =
    "EGO_TASK_SPACE_USER_IN_CONTROL";
inline constexpr char kErrWebContentsUnavailable[] =
    "EGO_WEB_CONTENTS_UNAVAILABLE";

// EGO_TASK_SPACE_USER_IN_CONTROL reason keys (18 total).
inline constexpr char kReasonNotifications[] = "notifications";
inline constexpr char kReasonLocation[] = "location";
inline constexpr char kReasonCamera[] = "camera";
inline constexpr char kReasonMicrophone[] = "microphone";
inline constexpr char kReasonPanTiltZoomMicrophone[] =
    "pan_tilt_zoom_microphone";
inline constexpr char kReasonMidi[] = "midi";
inline constexpr char kReasonBluetooth[] = "bluetooth";
inline constexpr char kReasonUsb[] = "usb";
inline constexpr char kReasonSerial[] = "serial";
inline constexpr char kReasonHid[] = "hid";
inline constexpr char kReasonProtocolHandler[] = "protocol_handler";
inline constexpr char kReasonClipboard[] = "clipboard";
inline constexpr char kReasonLocalNetworkAccess[] = "local_network_access";
inline constexpr char kReasonStorageAccess[] = "storage_access";
inline constexpr char kReasonWindowManagement[] = "window_management";
inline constexpr char kReasonLocalFonts[] = "local_fonts";
inline constexpr char kReasonPermissionPrompt[] = "permission_prompt";
inline constexpr char kReasonManualTakeover[] = "manual_takeover";

// Encodes `json_payload` into a Wire Protocol v1 frame:
//   [4-byte uint32 little-endian payload length][UTF-8 JSON payload]
// Returns false if `json_payload` is empty or exceeds `kMaxFrameBytes`.
bool EncodeFrame(std::string_view json_payload, std::vector<uint8_t>* out_frame);
bool EncodeFrame(std::string_view json_payload, std::string* out_frame);

// Encodes a binary-tagged Wire Protocol frame:
//   [4-byte uint32 LE (1 + payload.size())][1-byte tag][payload bytes]
bool EncodeTaggedFrame(uint8_t tag,
                       std::string_view payload,
                       std::string* out_frame);

// Streaming decoder for length-prefixed UTF-8 JSON frames.
// Handles arbitrary chunk fragmentation and multi-frame coalescing.
class FrameDecoder {
 public:
  explicit FrameDecoder(uint32_t max_frame_bytes = kMaxFrameBytes);
  FrameDecoder(const FrameDecoder&) = delete;
  FrameDecoder& operator=(const FrameDecoder&) = delete;
  ~FrameDecoder();

  // Appends raw socket/pipe bytes and appends every complete decoded JSON
  // frame body to `out_frames`. Returns false on protocol violation (e.g.,
  // length == 0 or length > max_frame_bytes) and resets internal buffer state.
  bool Push(std::span<const uint8_t> data,
            std::vector<std::string>* out_frames,
            std::string* out_error = nullptr);

  void Reset();
  size_t buffered_bytes() const { return buffer_.size() - read_offset_; }

 private:
  void CompactIfNeeded();

  uint32_t max_frame_bytes_;
  std::vector<uint8_t> buffer_;
  size_t read_offset_ = 0;
  bool has_expected_length_ = false;
  uint32_t expected_length_ = 0;
};

}  // namespace ego_native::ipc

#endif  // EGO_NATIVE_IPC_PROTOCOL_H_
