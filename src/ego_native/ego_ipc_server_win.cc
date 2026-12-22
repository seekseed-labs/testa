// Copyright (c) my-ego contributors.
// Win32 Named Pipe server implementing Wire Protocol v1 framing
// (4-byte uint32 LE + UTF-8 JSON) via overlapped I/O, per-user DACL,
// bounded non-blocking per-client async write queues, and safe OVERLAPPED
// cancellation lifecycles.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <sddl.h>

#pragma comment(lib, "advapi32.lib")

#include "ego_ipc_server.h"
#include "ipc_protocol.h"

#include <algorithm>
#include <condition_variable>
#include <deque>
#include <span>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace ego_native {

namespace {

constexpr DWORD kPipeBufferBytes = 262144;
constexpr size_t kMaxQueuedWriteFrames = 2048;
constexpr size_t kMaxQueuedWriteBytes = 64u * 1024u * 1024u;

std::wstring Utf8ToWide(const std::string& utf8) {
  if (utf8.empty()) {
    return {};
  }
  const int required = MultiByteToWideChar(
      CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
  if (required <= 0) {
    return {};
  }
  std::wstring wide(static_cast<size_t>(required), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
                      wide.data(), required);
  return wide;
}

class CurrentUserPipeSecurity {
 public:
  CurrentUserPipeSecurity() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
      return;
    }
    DWORD needed = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
    if (needed < sizeof(TOKEN_USER)) {
      CloseHandle(token);
      return;
    }
    std::vector<BYTE> buf(needed);
    if (!GetTokenInformation(token, TokenUser, buf.data(), needed, &needed) ||
        needed < sizeof(TOKEN_USER)) {
      CloseHandle(token);
      return;
    }
    CloseHandle(token);

#if defined(__clang__)
#pragma clang unsafe_buffer_usage begin
#endif
    const auto* user = reinterpret_cast<const TOKEN_USER*>(buf.data());
#if defined(__clang__)
#pragma clang unsafe_buffer_usage end
#endif
    LPWSTR sid_str = nullptr;
    if (!ConvertSidToStringSidW(user->User.Sid, &sid_str) || !sid_str) {
      return;
    }
    // Grant GENERIC_ALL exclusively to the current user SID (protected DACL).
    std::wstring sddl = L"D:P(A;;GA;;;";
    sddl += sid_str;
    sddl += L")";
    LocalFree(sid_str);

    PSECURITY_DESCRIPTOR sd = nullptr;
    if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.c_str(), SDDL_REVISION_1, &sd, nullptr) &&
        sd) {
      sd_ = sd;
      sa_.nLength = sizeof(SECURITY_ATTRIBUTES);
      sa_.lpSecurityDescriptor = sd_;
      sa_.bInheritHandle = FALSE;
      valid_ = true;
    }
  }

  CurrentUserPipeSecurity(const CurrentUserPipeSecurity&) = delete;
  CurrentUserPipeSecurity& operator=(const CurrentUserPipeSecurity&) = delete;

  ~CurrentUserPipeSecurity() {
    if (sd_ != nullptr) {
      LocalFree(sd_);
      sd_ = nullptr;
    }
  }

  LPSECURITY_ATTRIBUTES get() { return valid_ ? &sa_ : nullptr; }
  bool valid() const { return valid_; }

 private:
  PSECURITY_DESCRIPTOR sd_ = nullptr;
  SECURITY_ATTRIBUTES sa_{};
  bool valid_ = false;
};

HANDLE CreateServerPipeInstance(const std::wstring& wide_name,
                                bool is_first,
                                LPSECURITY_ATTRIBUTES sa) {
  DWORD open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
  if (is_first) {
    open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
  }
  return CreateNamedPipeW(
      wide_name.c_str(),
      open_mode,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT |
          PIPE_REJECT_REMOTE_CLIENTS,
      PIPE_UNLIMITED_INSTANCES,
      kPipeBufferBytes,
      kPipeBufferBytes,
      0,
      sa);
}

void WaitForOverlappedCancel(HANDLE handle, OVERLAPPED* ov) {
  DWORD ignored = 0;
  GetOverlappedResult(handle, ov, &ignored, TRUE);
}

}  // namespace

struct WinNamedPipeServer::Impl {
  struct ClientState {
    ClientId id = 0;
    HANDLE pipe = INVALID_HANDLE_VALUE;
    HANDLE write_event = nullptr;
    std::mutex write_mutex;
    std::condition_variable write_cv;
    std::deque<std::string> write_queue;
    size_t queued_bytes = 0;
    bool closing = false;
    std::atomic<bool> finished{false};
    std::thread reader_thread;
    std::thread writer_thread;
  };

  std::wstring wide_pipe_name;
  FrameCallback on_frame;
  DisconnectCallback on_disconnect;
  std::unique_ptr<CurrentUserPipeSecurity> pipe_security;

  HANDLE stop_event = nullptr;
  std::thread accept_thread;

  mutable std::mutex clients_mutex;
  std::unordered_map<ClientId, std::shared_ptr<ClientState>> clients;
  std::vector<std::thread> retired_threads;
  std::atomic<ClientId> next_client_id{1};

  bool EnqueueEncodedFrame(const std::shared_ptr<ClientState>& client,
                           std::string encoded_frame) {
    if (!client) {
      return false;
    }
    const size_t frame_bytes = encoded_frame.size();
    {
      std::lock_guard<std::mutex> lock(client->write_mutex);
      if (client->closing ||
          client->finished.load(std::memory_order_acquire) ||
          client->pipe == INVALID_HANDLE_VALUE) {
        return false;
      }
      if (client->write_queue.size() >= kMaxQueuedWriteFrames ||
          client->queued_bytes + frame_bytes > kMaxQueuedWriteBytes) {
        return false;
      }
      client->queued_bytes += frame_bytes;
      client->write_queue.push_back(std::move(encoded_frame));
    }
    client->write_cv.notify_one();
    return true;
  }

  bool WriteEncodedFrameBlocking(const std::shared_ptr<ClientState>& client,
                                 const std::string& encoded_frame) {
    if (!client) {
      return false;
    }

    size_t offset = 0;
    while (offset < encoded_frame.size()) {
      OVERLAPPED ov{};
      const DWORD chunk_len = static_cast<DWORD>(
          std::min<size_t>(encoded_frame.size() - offset, 65536u));
      const std::string_view remaining_view =
          std::string_view(encoded_frame).substr(offset, chunk_len);
      DWORD written = 0;
      BOOL ok = FALSE;
      DWORD err = 0;
      HANDLE pipe_handle = INVALID_HANDLE_VALUE;
      HANDLE write_ev = nullptr;
      {
        std::lock_guard<std::mutex> lock(client->write_mutex);
        if (client->closing || client->pipe == INVALID_HANDLE_VALUE ||
            client->write_event == nullptr) {
          return false;
        }
        pipe_handle = client->pipe;
        write_ev = client->write_event;
        ov.hEvent = write_ev;
        ResetEvent(write_ev);
        ok = WriteFile(pipe_handle, remaining_view.data(), chunk_len,
                       &written, &ov);
        if (!ok) {
          err = GetLastError();
        }
      }
      if (!ok) {
        if (err == ERROR_IO_PENDING) {
          HANDLE wait_handles[2] = {stop_event, write_ev};
          const DWORD wait_res =
              WaitForMultipleObjects(2, wait_handles, FALSE, INFINITE);
          if (wait_res != WAIT_OBJECT_0 + 1) {
            CancelIoEx(pipe_handle, &ov);
            WaitForOverlappedCancel(pipe_handle, &ov);
            return false;
          }
          ok = GetOverlappedResult(pipe_handle, &ov, &written, FALSE);
        }
        if (!ok) {
          return false;
        }
      }
      if (written == 0) {
        return false;
      }
      offset += static_cast<size_t>(written);
    }
    return true;
  }

  void RunClientWriterLoop(const std::shared_ptr<ClientState>& client) {
    while (true) {
      std::string next_frame;
      {
        std::unique_lock<std::mutex> lock(client->write_mutex);
        client->write_cv.wait(lock, [&]() {
          return client->closing || !client->write_queue.empty();
        });
        if (client->closing) {
          break;
        }
        next_frame = std::move(client->write_queue.front());
        client->write_queue.pop_front();
        client->queued_bytes = client->queued_bytes >= next_frame.size()
                                   ? (client->queued_bytes - next_frame.size())
                                   : 0;
      }
      if (!WriteEncodedFrameBlocking(client, next_frame)) {
        std::lock_guard<std::mutex> lock(client->write_mutex);
        client->closing = true;
        client->write_queue.clear();
        client->queued_bytes = 0;
        break;
      }
    }
  }

  void DrainRetiredThreads() {
    std::vector<std::thread> to_join;
    {
      std::lock_guard<std::mutex> lock(clients_mutex);
      for (auto it = clients.begin(); it != clients.end();) {
        if (it->second->finished.load(std::memory_order_acquire)) {
          if (it->second->reader_thread.joinable()) {
            retired_threads.push_back(std::move(it->second->reader_thread));
          }
          it = clients.erase(it);
        } else {
          ++it;
        }
      }
      to_join.swap(retired_threads);
    }
    for (auto& t : to_join) {
      if (t.joinable()) {
        if (t.get_id() == std::this_thread::get_id()) {
          std::lock_guard<std::mutex> lock(clients_mutex);
          retired_threads.push_back(std::move(t));
        } else {
          t.join();
        }
      }
    }
  }

  void RunClientLoop(std::shared_ptr<ClientState> client) {
    HANDLE read_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    ipc::FrameDecoder decoder;
    std::vector<uint8_t> read_buf(kPipeBufferBytes);
    std::vector<std::string> decoded_frames;

    if (read_event != nullptr) {
      while (WaitForSingleObject(stop_event, 0) != WAIT_OBJECT_0) {
        OVERLAPPED read_ov{};
        read_ov.hEvent = read_event;
        ResetEvent(read_event);

        DWORD bytes_read = 0;
        BOOL ok = FALSE;
        DWORD err = 0;
        HANDLE pipe_handle = INVALID_HANDLE_VALUE;
        {
          std::lock_guard<std::mutex> write_lock(client->write_mutex);
          if (client->closing || client->pipe == INVALID_HANDLE_VALUE) {
            break;
          }
          pipe_handle = client->pipe;
          ok = ReadFile(pipe_handle, read_buf.data(),
                        static_cast<DWORD>(read_buf.size()), &bytes_read,
                        &read_ov);
          if (!ok) {
            err = GetLastError();
          }
        }
        if (!ok) {
          if (err == ERROR_IO_PENDING) {
            HANDLE wait_handles[2] = {stop_event, read_event};
            const DWORD wait_res =
                WaitForMultipleObjects(2, wait_handles, FALSE, INFINITE);
            if (wait_res != WAIT_OBJECT_0 + 1) {
              CancelIoEx(pipe_handle, &read_ov);
              WaitForOverlappedCancel(pipe_handle, &read_ov);
              break;
            }
            ok = GetOverlappedResult(pipe_handle, &read_ov, &bytes_read,
                                     FALSE);
          }
          if (!ok) {
            break;
          }
        }

        if (bytes_read == 0) {
          continue;
        }

        decoded_frames.clear();
        std::string decode_error;
        const auto chunk = std::span<const uint8_t>(read_buf).first(
            static_cast<size_t>(bytes_read));
        if (!decoder.Push(chunk, &decoded_frames, &decode_error)) {
          break;
        }

        for (const std::string& frame : decoded_frames) {
          if (on_frame) {
            on_frame(client->id, frame);
          }
        }
      }
      CloseHandle(read_event);
    }

    // Stop the writer thread cleanly before closing the pipe handle so no
    // concurrent WriteFile races with CloseHandle.
    {
      std::lock_guard<std::mutex> write_lock(client->write_mutex);
      client->closing = true;
      client->write_queue.clear();
      client->queued_bytes = 0;
      if (client->pipe != INVALID_HANDLE_VALUE) {
        CancelIoEx(client->pipe, nullptr);
      }
    }
    client->write_cv.notify_all();
    if (client->writer_thread.joinable()) {
      client->writer_thread.join();
    }

    {
      std::lock_guard<std::mutex> write_lock(client->write_mutex);
      client->finished.store(true, std::memory_order_release);
      if (client->pipe != INVALID_HANDLE_VALUE) {
        DisconnectNamedPipe(client->pipe);
        CloseHandle(client->pipe);
        client->pipe = INVALID_HANDLE_VALUE;
      }
      if (client->write_event != nullptr) {
        CloseHandle(client->write_event);
        client->write_event = nullptr;
      }
    }

    if (on_disconnect) {
      on_disconnect(client->id);
    }
  }

  void RunAcceptLoop(HANDLE initial_pipe) {
    HANDLE connect_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE current_pipe = initial_pipe;

    while (WaitForSingleObject(stop_event, 0) != WAIT_OBJECT_0) {
      if (current_pipe == INVALID_HANDLE_VALUE) {
        current_pipe = CreateServerPipeInstance(
            wide_pipe_name, /*is_first=*/false,
            pipe_security ? pipe_security->get() : nullptr);
        if (current_pipe == INVALID_HANDLE_VALUE) {
          break;
        }
      }

      OVERLAPPED connect_ov{};
      connect_ov.hEvent = connect_event;
      ResetEvent(connect_event);

      BOOL connected = ConnectNamedPipe(current_pipe, &connect_ov);
      if (!connected) {
        const DWORD err = GetLastError();
        if (err == ERROR_PIPE_CONNECTED) {
          connected = TRUE;
        } else if (err == ERROR_IO_PENDING) {
          HANDLE wait_handles[2] = {stop_event, connect_event};
          const DWORD wait_res =
              WaitForMultipleObjects(2, wait_handles, FALSE, INFINITE);
          if (wait_res != WAIT_OBJECT_0 + 1) {
            CancelIoEx(current_pipe, &connect_ov);
            WaitForOverlappedCancel(current_pipe, &connect_ov);
            CloseHandle(current_pipe);
            current_pipe = INVALID_HANDLE_VALUE;
            break;
          }
          DWORD ignored = 0;
          connected =
              GetOverlappedResult(current_pipe, &connect_ov, &ignored, FALSE);
        }
      }

      if (!connected) {
        CloseHandle(current_pipe);
        current_pipe = INVALID_HANDLE_VALUE;
        continue;
      }

      auto client = std::make_shared<ClientState>();
      client->id = next_client_id.fetch_add(1, std::memory_order_relaxed);
      client->pipe = current_pipe;
      client->write_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      current_pipe = INVALID_HANDLE_VALUE;

      if (client->write_event == nullptr) {
        DisconnectNamedPipe(client->pipe);
        CloseHandle(client->pipe);
        client->pipe = INVALID_HANDLE_VALUE;
        continue;
      }

      DrainRetiredThreads();
      {
        std::lock_guard<std::mutex> lock(clients_mutex);
        clients.emplace(client->id, client);
        client->writer_thread =
            std::thread([this, client]() { RunClientWriterLoop(client); });
        client->reader_thread =
            std::thread([this, client]() { RunClientLoop(client); });
      }
    }

    if (current_pipe != INVALID_HANDLE_VALUE) {
      CloseHandle(current_pipe);
    }
    if (connect_event != nullptr) {
      CloseHandle(connect_event);
    }
  }
};

WinNamedPipeServer::WinNamedPipeServer() = default;

WinNamedPipeServer::~WinNamedPipeServer() {
  Stop();
}

bool WinNamedPipeServer::Start(const std::string& pipe_name,
                               FrameCallback on_frame,
                               DisconnectCallback on_disconnect) {
  if (running_.load(std::memory_order_acquire)) {
    return false;
  }

  const std::wstring wide_name = Utf8ToWide(pipe_name);
  if (wide_name.empty()) {
    return false;
  }

  auto security = std::make_unique<CurrentUserPipeSecurity>();
  if (!security->valid()) {
    return false;
  }

  HANDLE stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (stop_event == nullptr) {
    return false;
  }

  HANDLE initial_pipe =
      CreateServerPipeInstance(wide_name, /*is_first=*/true, security->get());
  if (initial_pipe == INVALID_HANDLE_VALUE) {
    CloseHandle(stop_event);
    return false;
  }

  auto impl = std::make_unique<Impl>();
  impl->wide_pipe_name = wide_name;
  impl->on_frame = std::move(on_frame);
  impl->on_disconnect = std::move(on_disconnect);
  impl->pipe_security = std::move(security);
  impl->stop_event = stop_event;

  pipe_name_ = pipe_name;
  impl_ = std::move(impl);
  running_.store(true, std::memory_order_release);

  impl_->accept_thread = std::thread(
      [raw = impl_.get(), initial_pipe]() { raw->RunAcceptLoop(initial_pipe); });
  return true;
}

void WinNamedPipeServer::Stop() {
  if (!running_.exchange(false, std::memory_order_acq_rel)) {
    return;
  }
  if (!impl_) {
    return;
  }

  if (impl_->stop_event != nullptr) {
    SetEvent(impl_->stop_event);
  }

  if (impl_->accept_thread.joinable()) {
    impl_->accept_thread.join();
  }

  std::vector<std::thread> threads_to_join;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    for (auto& [id, client] : impl_->clients) {
      (void)id;
      {
        std::lock_guard<std::mutex> wlock(client->write_mutex);
        client->closing = true;
        client->write_queue.clear();
        client->queued_bytes = 0;
        if (client->pipe != INVALID_HANDLE_VALUE) {
          CancelIoEx(client->pipe, nullptr);
        }
      }
      client->write_cv.notify_all();
      if (client->reader_thread.joinable()) {
        threads_to_join.push_back(std::move(client->reader_thread));
      }
    }
    for (auto& t : impl_->retired_threads) {
      if (t.joinable()) {
        threads_to_join.push_back(std::move(t));
      }
    }
    impl_->retired_threads.clear();
    impl_->clients.clear();
  }

  for (auto& t : threads_to_join) {
    if (t.joinable()) {
      t.join();
    }
  }

  if (impl_->stop_event != nullptr) {
    CloseHandle(impl_->stop_event);
    impl_->stop_event = nullptr;
  }
  impl_.reset();
}

bool WinNamedPipeServer::SendFrame(ClientId client_id,
                                   const std::string& json_payload) {
  if (!running_.load(std::memory_order_acquire) || !impl_) {
    return false;
  }
  std::string encoded;
  if (!ipc::EncodeFrame(json_payload, &encoded)) {
    return false;
  }

  std::shared_ptr<Impl::ClientState> target;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    auto it = impl_->clients.find(client_id);
    if (it != impl_->clients.end()) {
      target = it->second;
    }
  }
  return impl_->EnqueueEncodedFrame(target, std::move(encoded));
}

bool WinNamedPipeServer::BroadcastFrame(const std::string& json_payload) {
  if (!running_.load(std::memory_order_acquire) || !impl_) {
    return false;
  }
  std::string encoded;
  if (!ipc::EncodeFrame(json_payload, &encoded)) {
    return false;
  }

  std::vector<std::shared_ptr<Impl::ClientState>> targets;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    targets.reserve(impl_->clients.size());
    for (const auto& [id, client] : impl_->clients) {
      (void)id;
      if (!client->finished.load(std::memory_order_acquire)) {
        targets.push_back(client);
      }
    }
  }

  bool any_ok = false;
  for (const auto& client : targets) {
    if (impl_->EnqueueEncodedFrame(client, encoded)) {
      any_ok = true;
    }
  }
  return any_ok;
}

bool WinNamedPipeServer::SendTaggedFrame(ClientId client_id,
                                         uint8_t tag,
                                         std::string_view payload) {
  if (!running_.load(std::memory_order_acquire) || !impl_) {
    return false;
  }
  std::string encoded;
  if (!ipc::EncodeTaggedFrame(tag, payload, &encoded)) {
    return false;
  }

  std::shared_ptr<Impl::ClientState> target;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    auto it = impl_->clients.find(client_id);
    if (it != impl_->clients.end()) {
      target = it->second;
    }
  }
  return impl_->EnqueueEncodedFrame(target, std::move(encoded));
}

bool WinNamedPipeServer::BroadcastTaggedFrame(uint8_t tag,
                                              std::string_view payload) {
  if (!running_.load(std::memory_order_acquire) || !impl_) {
    return false;
  }
  std::string encoded;
  if (!ipc::EncodeTaggedFrame(tag, payload, &encoded)) {
    return false;
  }

  std::vector<std::shared_ptr<Impl::ClientState>> targets;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    targets.reserve(impl_->clients.size());
    for (const auto& [id, client] : impl_->clients) {
      (void)id;
      if (!client->finished.load(std::memory_order_acquire)) {
        targets.push_back(client);
      }
    }
  }

  bool any_ok = false;
  for (const auto& client : targets) {
    if (impl_->EnqueueEncodedFrame(client, encoded)) {
      any_ok = true;
    }
  }
  return any_ok;
}

bool WinNamedPipeServer::DisconnectClient(ClientId client_id) {
  if (!running_.load(std::memory_order_acquire) || !impl_) {
    return false;
  }
  std::shared_ptr<Impl::ClientState> target;
  {
    std::lock_guard<std::mutex> lock(impl_->clients_mutex);
    auto it = impl_->clients.find(client_id);
    if (it != impl_->clients.end()) {
      target = it->second;
    }
  }
  if (!target) {
    return false;
  }
  {
    std::lock_guard<std::mutex> wlock(target->write_mutex);
    target->closing = true;
    target->write_queue.clear();
    target->queued_bytes = 0;
    if (target->pipe != INVALID_HANDLE_VALUE) {
      CancelIoEx(target->pipe, nullptr);
    }
  }
  target->write_cv.notify_all();
  return true;
}

size_t WinNamedPipeServer::client_count() const {
  if (!impl_) {
    return 0;
  }
  std::lock_guard<std::mutex> lock(impl_->clients_mutex);
  size_t active = 0;
  for (const auto& [id, client] : impl_->clients) {
    (void)id;
    if (!client->finished.load(std::memory_order_acquire)) {
      ++active;
    }
  }
  return active;
}

}  // namespace ego_native
