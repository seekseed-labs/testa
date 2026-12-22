// Copyright (c) my-ego contributors.
// Named Pipe / Unix Domain Socket IPC server dispatching Wire Protocol v1
// messages on Chromium's Browser UI thread, plus standalone Win32 Named Pipe
// server transport (`WinNamedPipeServer`).

#ifndef EGO_NATIVE_EGO_IPC_SERVER_H_
#define EGO_NATIVE_EGO_IPC_SERVER_H_

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <unordered_map>

#if !defined(EGO_NATIVE_STANDALONE)
#include "base/memory/raw_ptr.h"
#include "base/values.h"
#endif

namespace ego_native {

// Pure C++20 / Win32 Named Pipe server implementing Wire Protocol v1 framing
// (4-byte uint32 LE + UTF-8 JSON) via overlapped I/O (`CreateNamedPipeW`,
// `ConnectNamedPipe`, `ReadFile`, `WriteFile`).
// Zero Chromium/external dependencies; compiles cleanly under both standalone
// MSVC `/std:c++20` and Chromium's `//ego_native` target on Windows.
class WinNamedPipeServer {
 public:
  using ClientId = uint64_t;
  using FrameCallback =
      std::function<void(ClientId client_id, const std::string& json_frame)>;
  using DisconnectCallback = std::function<void(ClientId client_id)>;

  WinNamedPipeServer();
  WinNamedPipeServer(const WinNamedPipeServer&) = delete;
  WinNamedPipeServer& operator=(const WinNamedPipeServer&) = delete;
  ~WinNamedPipeServer();

  // Creates the initial Win32 Named Pipe instance synchronously before
  // returning `true`, then spawns the accept/client worker threads.
  bool Start(const std::string& pipe_name,
             FrameCallback on_frame,
             DisconnectCallback on_disconnect = {});

  // Signals shutdown, cancels pending overlapped pipe I/O, closes pipe
  // handles, and joins all internal threads. Idempotent.
  void Stop();

  // Thread-safe length-prefixed write to a single connected client or all
  // currently connected clients.
  bool SendFrame(ClientId client_id, const std::string& json_payload);
  bool BroadcastFrame(const std::string& json_payload);
  bool SendTaggedFrame(ClientId client_id,
                       uint8_t tag,
                       std::string_view payload);
  bool BroadcastTaggedFrame(uint8_t tag, std::string_view payload);

  // Signals a wedged or disconnected client to tear down its pipe I/O.
  bool DisconnectClient(ClientId client_id);

  bool is_running() const { return running_.load(std::memory_order_acquire); }
  const std::string& pipe_name() const { return pipe_name_; }
  size_t client_count() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
  std::string pipe_name_;
  std::atomic<bool> running_{false};
};

#if !defined(EGO_NATIVE_STANDALONE)

class EgoCdpBridge;
class EgoTaskSpaceManager;

// Serves Wire Protocol v1 (4-byte uint32 LE length header + UTF-8 JSON body)
// over a platform local IPC endpoint (Named Pipe on Windows, UDS on POSIX).
// Dispatches incoming RPC requests/notifications onto the UI thread and pushes
// cdp_message / cdp_error events back to connected Node shim clients.
class EgoIpcServer {
 public:
  using ClientId = uint64_t;

  EgoIpcServer(EgoTaskSpaceManager* task_space_manager,
               EgoCdpBridge* cdp_bridge);
  EgoIpcServer(const EgoIpcServer&) = delete;
  EgoIpcServer& operator=(const EgoIpcServer&) = delete;
  ~EgoIpcServer();

  // Starts listening on `endpoint_name` (e.g. `\\.\pipe\my-ego-<pid>`).
  bool Start(const std::string& endpoint_name);
  void Stop();

  // Pushes a raw CDP JSON payload to the active client(s) as `cdp_message`.
  void PushCdpMessage(const std::string& payload_json);

  // Pushes a pre-send CDP validation/control failure as `cdp_error`.
  void PushCdpSendError(const std::string& message,
                        const std::string& error_code);

  const std::string& endpoint_name() const { return endpoint_name_; }

 private:
  void OnFrameReceived(ClientId client_id, const std::string& json_frame);
  void SendResponse(ClientId client_id,
                    uint64_t request_id,
                    base::Value result);
  void SendErrorResponse(ClientId client_id,
                         uint64_t request_id,
                         const std::string& error,
                         const std::string& error_code);

  std::string endpoint_name_;
  raw_ptr<EgoTaskSpaceManager> task_space_manager_;  // Not owned.
  raw_ptr<EgoCdpBridge> cdp_bridge_;                 // Not owned.
  bool running_ = false;
};

#endif  // !defined(EGO_NATIVE_STANDALONE)

}  // namespace ego_native

#endif  // EGO_NATIVE_EGO_IPC_SERVER_H_
