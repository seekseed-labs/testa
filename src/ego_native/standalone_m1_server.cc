// Copyright (c) my-ego contributors.
// Standalone Win32 C++20 Milestone-1 Named Pipe IPC Server (`m1_pipe_server.exe`).
//
// Zero external dependencies (C++20 STL + Win32 APIs only).
// Speaks Wire Protocol v1 (`docs/ipc-protocol.md`) so the unmodified `ego-browser`
// SDK (`dist/out/index.js`) runs end-to-end against a real C++ Win32 binary.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include "ego_ipc_server.h"
#include "ipc_protocol.h"

#include <atomic>
#include <cctype>
#include <condition_variable>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <map>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

namespace {

// ---------------------------------------------------------------------------
// Minimal self-contained JSON value parser & serializer (no third-party deps)
// ---------------------------------------------------------------------------

struct JsonValue {
  enum class Type { kNull, kBool, kInt, kDouble, kString, kArray, kObject };

  using Array = std::vector<JsonValue>;
  using Object = std::map<std::string, JsonValue>;

  Type type = Type::kNull;
  bool bool_val = false;
  int64_t int_val = 0;
  double double_val = 0.0;
  std::string str_val;
  Array arr_val;
  Object obj_val;

  static JsonValue MakeNull() { return JsonValue{}; }
  static JsonValue MakeBool(bool v) {
    JsonValue j;
    j.type = Type::kBool;
    j.bool_val = v;
    return j;
  }
  static JsonValue MakeInt(int64_t v) {
    JsonValue j;
    j.type = Type::kInt;
    j.int_val = v;
    j.double_val = static_cast<double>(v);
    return j;
  }
  static JsonValue MakeDouble(double v) {
    JsonValue j;
    j.type = Type::kDouble;
    j.double_val = v;
    return j;
  }
  static JsonValue MakeString(std::string v) {
    JsonValue j;
    j.type = Type::kString;
    j.str_val = std::move(v);
    return j;
  }
  static JsonValue MakeArray(Array v = {}) {
    JsonValue j;
    j.type = Type::kArray;
    j.arr_val = std::move(v);
    return j;
  }
  static JsonValue MakeObject(Object v = {}) {
    JsonValue j;
    j.type = Type::kObject;
    j.obj_val = std::move(v);
    return j;
  }

  bool is_object() const { return type == Type::kObject; }
  bool is_string() const { return type == Type::kString; }
  bool is_int() const { return type == Type::kInt; }
  bool is_number() const {
    return type == Type::kInt || type == Type::kDouble;
  }

  const JsonValue* Find(std::string_view key) const {
    if (type != Type::kObject) {
      return nullptr;
    }
    auto it = obj_val.find(std::string(key));
    return it == obj_val.end() ? nullptr : &it->second;
  }

  std::optional<std::string> FindString(std::string_view key) const {
    const JsonValue* v = Find(key);
    if (!v || v->type != Type::kString) {
      return std::nullopt;
    }
    return v->str_val;
  }

  std::optional<int64_t> FindInt(std::string_view key) const {
    const JsonValue* v = Find(key);
    if (!v) {
      return std::nullopt;
    }
    if (v->type == Type::kInt) {
      return v->int_val;
    }
    if (v->type == Type::kDouble) {
      return static_cast<int64_t>(v->double_val);
    }
    return std::nullopt;
  }

  std::optional<bool> FindBool(std::string_view key) const {
    const JsonValue* v = Find(key);
    if (!v || v->type != Type::kBool) {
      return std::nullopt;
    }
    return v->bool_val;
  }

  static void AppendEscapedString(const std::string& s, std::string* out) {
    out->push_back('"');
    for (unsigned char c : s) {
      switch (c) {
        case '"':
          out->append("\\\"");
          break;
        case '\\':
          out->append("\\\\");
          break;
        case '\b':
          out->append("\\b");
          break;
        case '\f':
          out->append("\\f");
          break;
        case '\n':
          out->append("\\n");
          break;
        case '\r':
          out->append("\\r");
          break;
        case '\t':
          out->append("\\t");
          break;
        default:
          if (c < 0x20u) {
            char buf[7];
            std::snprintf(buf, sizeof(buf), "\\u%04x",
                          static_cast<unsigned int>(c));
            out->append(buf);
          } else {
            out->push_back(static_cast<char>(c));
          }
          break;
      }
    }
    out->push_back('"');
  }

  void DumpTo(std::string* out) const {
    switch (type) {
      case Type::kNull:
        out->append("null");
        break;
      case Type::kBool:
        out->append(bool_val ? "true" : "false");
        break;
      case Type::kInt:
        out->append(std::to_string(int_val));
        break;
      case Type::kDouble: {
        std::ostringstream oss;
        oss << double_val;
        out->append(oss.str());
        break;
      }
      case Type::kString:
        AppendEscapedString(str_val, out);
        break;
      case Type::kArray:
        out->push_back('[');
        for (size_t i = 0; i < arr_val.size(); ++i) {
          if (i > 0) {
            out->push_back(',');
          }
          arr_val[i].DumpTo(out);
        }
        out->push_back(']');
        break;
      case Type::kObject:
        out->push_back('{');
        bool first = true;
        for (const auto& [k, v] : obj_val) {
          if (!first) {
            out->push_back(',');
          }
          first = false;
          AppendEscapedString(k, out);
          out->push_back(':');
          v.DumpTo(out);
        }
        out->push_back('}');
        break;
    }
  }

  std::string Dump() const {
    std::string out;
    DumpTo(&out);
    return out;
  }
};

class JsonParser {
 public:
  explicit JsonParser(std::string_view input) : input_(input) {}

  std::optional<JsonValue> ParseRoot() {
    SkipWs();
    auto val = ParseValue();
    if (!val.has_value()) {
      return std::nullopt;
    }
    SkipWs();
    if (pos_ != input_.size()) {
      return std::nullopt;
    }
    return val;
  }

 private:
  void SkipWs() {
    while (pos_ < input_.size() &&
           (input_[pos_] == ' ' || input_[pos_] == '\t' ||
            input_[pos_] == '\n' || input_[pos_] == '\r')) {
      ++pos_;
    }
  }

  bool Consume(char expected) {
    if (pos_ < input_.size() && input_[pos_] == expected) {
      ++pos_;
      return true;
    }
    return false;
  }

  static void AppendCodepointUtf8(uint32_t cp, std::string* out) {
    if (cp <= 0x7Fu) {
      out->push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FFu) {
      out->push_back(static_cast<char>(0xC0u | ((cp >> 6) & 0x1Fu)));
      out->push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp <= 0xFFFFu) {
      out->push_back(static_cast<char>(0xE0u | ((cp >> 12) & 0x0Fu)));
      out->push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
      out->push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
      out->push_back(static_cast<char>(0xF0u | ((cp >> 18) & 0x07u)));
      out->push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
      out->push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
      out->push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
  }

  std::optional<uint32_t> ParseHex4() {
    if (pos_ + 4 > input_.size()) {
      return std::nullopt;
    }
    uint32_t val = 0;
    for (int i = 0; i < 4; ++i) {
      const char c = input_[pos_++];
      val <<= 4;
      if (c >= '0' && c <= '9') {
        val |= static_cast<uint32_t>(c - '0');
      } else if (c >= 'a' && c <= 'f') {
        val |= static_cast<uint32_t>(10 + (c - 'a'));
      } else if (c >= 'A' && c <= 'F') {
        val |= static_cast<uint32_t>(10 + (c - 'A'));
      } else {
        return std::nullopt;
      }
    }
    return val;
  }

  std::optional<std::string> ParseRawString() {
    if (!Consume('"')) {
      return std::nullopt;
    }
    std::string out;
    while (pos_ < input_.size()) {
      const char c = input_[pos_++];
      if (c == '"') {
        return out;
      }
      if (c == '\\') {
        if (pos_ >= input_.size()) {
          return std::nullopt;
        }
        const char esc = input_[pos_++];
        switch (esc) {
          case '"':
          case '\\':
          case '/':
            out.push_back(esc);
            break;
          case 'b':
            out.push_back('\b');
            break;
          case 'f':
            out.push_back('\f');
            break;
          case 'n':
            out.push_back('\n');
            break;
          case 'r':
            out.push_back('\r');
            break;
          case 't':
            out.push_back('\t');
            break;
          case 'u': {
            auto cp = ParseHex4();
            if (!cp.has_value()) {
              return std::nullopt;
            }
            if (*cp >= 0xD800u && *cp <= 0xDBFFu &&
                pos_ + 2 <= input_.size() && input_[pos_] == '\\' &&
                input_[pos_ + 1] == 'u') {
              pos_ += 2;
              auto low = ParseHex4();
              if (!low.has_value() || *low < 0xDC00u || *low > 0xDFFFu) {
                return std::nullopt;
              }
              const uint32_t full =
                  0x10000u + (((*cp - 0xD800u) << 10) | (*low - 0xDC00u));
              AppendCodepointUtf8(full, &out);
            } else {
              AppendCodepointUtf8(*cp, &out);
            }
            break;
          }
          default:
            return std::nullopt;
        }
      } else {
        out.push_back(c);
      }
    }
    return std::nullopt;
  }

  std::optional<JsonValue> ParseNumber() {
    const size_t start = pos_;
    if (input_[pos_] == '-') {
      ++pos_;
    }
    if (pos_ >= input_.size() ||
        !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
      return std::nullopt;
    }
    if (input_[pos_] == '0') {
      ++pos_;
    } else {
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }
    bool is_float = false;
    if (pos_ < input_.size() && input_[pos_] == '.') {
      is_float = true;
      ++pos_;
      if (pos_ >= input_.size() ||
          !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        return std::nullopt;
      }
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }
    if (pos_ < input_.size() && (input_[pos_] == 'e' || input_[pos_] == 'E')) {
      is_float = true;
      ++pos_;
      if (pos_ < input_.size() &&
          (input_[pos_] == '+' || input_[pos_] == '-')) {
        ++pos_;
      }
      if (pos_ >= input_.size() ||
          !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        return std::nullopt;
      }
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }

    const std::string token(input_.substr(start, pos_ - start));
    char* end_ptr = nullptr;
    if (!is_float) {
      const long long val = std::strtoll(token.c_str(), &end_ptr, 10);
      if (end_ptr == token.c_str() + token.size()) {
        return JsonValue::MakeInt(static_cast<int64_t>(val));
      }
    }
    const double dval = std::strtod(token.c_str(), &end_ptr);
    if (end_ptr != token.c_str() + token.size()) {
      return std::nullopt;
    }
    return JsonValue::MakeDouble(dval);
  }

  std::optional<JsonValue> ParseValue() {
    SkipWs();
    if (pos_ >= input_.size()) {
      return std::nullopt;
    }
    const char c = input_[pos_];
    if (c == '"') {
      auto s = ParseRawString();
      if (!s.has_value()) {
        return std::nullopt;
      }
      return JsonValue::MakeString(std::move(*s));
    }
    if (c == '{') {
      ++pos_;
      SkipWs();
      JsonValue::Object obj;
      if (Consume('}')) {
        return JsonValue::MakeObject(std::move(obj));
      }
      while (true) {
        SkipWs();
        auto key = ParseRawString();
        if (!key.has_value()) {
          return std::nullopt;
        }
        SkipWs();
        if (!Consume(':')) {
          return std::nullopt;
        }
        auto val = ParseValue();
        if (!val.has_value()) {
          return std::nullopt;
        }
        obj.insert_or_assign(std::move(*key), std::move(*val));
        SkipWs();
        if (Consume('}')) {
          return JsonValue::MakeObject(std::move(obj));
        }
        if (!Consume(',')) {
          return std::nullopt;
        }
      }
    }
    if (c == '[') {
      ++pos_;
      SkipWs();
      JsonValue::Array arr;
      if (Consume(']')) {
        return JsonValue::MakeArray(std::move(arr));
      }
      while (true) {
        auto val = ParseValue();
        if (!val.has_value()) {
          return std::nullopt;
        }
        arr.push_back(std::move(*val));
        SkipWs();
        if (Consume(']')) {
          return JsonValue::MakeArray(std::move(arr));
        }
        if (!Consume(',')) {
          return std::nullopt;
        }
      }
    }
    if (input_.substr(pos_, 4) == "true") {
      pos_ += 4;
      return JsonValue::MakeBool(true);
    }
    if (input_.substr(pos_, 5) == "false") {
      pos_ += 5;
      return JsonValue::MakeBool(false);
    }
    if (input_.substr(pos_, 4) == "null") {
      pos_ += 4;
      return JsonValue::MakeNull();
    }
    if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
      return ParseNumber();
    }
    return std::nullopt;
  }

  std::string_view input_;
  size_t pos_ = 0;
};

// ---------------------------------------------------------------------------
// Simulated M1 Browser State (Profiles, TaskSpaces, Tabs, CDP Sessions)
// ---------------------------------------------------------------------------

struct ProfileRecord {
  std::string id;
  std::string name;
  bool is_default = false;
};

struct TabRecord {
  std::string target_id;
  std::string url;
  std::string title;
  bool active = true;
  int index = 0;
  std::string session_id;
};

struct TaskSpaceRecord {
  int64_t id = 0;
  std::string task_id;
  std::string name;
  std::string profile_id;
  std::string state = "agent";
  std::string ownership = "agent";
  std::string policy_mode = "full";
  std::string owner_principal = "default";
  std::string owner_label;
  std::string hand_off_reason;
  std::string isolation = "shared";
  std::string window_mode = "window";
  bool policy_locked_by_human = false;
  bool agent_active = false;
  bool network_capture_enabled = false;
  std::vector<TabRecord> tabs;
};

struct M1ClientIdentity {
  std::string principal_id = "default";
  std::string label;
  bool is_human = false;
};

struct CdpTask {
  ego_native::WinNamedPipeServer::ClientId client_id = 0;
  JsonValue params;
};

class M1BrowserHost {
 public:
  explicit M1BrowserHost(ego_native::WinNamedPipeServer* server,
                         std::string human_token = std::string())
      : server_(server), human_token_(std::move(human_token)) {
    profiles_ = {
        {"Default", "Personal", true},
        {"Work", "Work", false},
    };
    cdp_worker_ = std::thread([this]() { RunCdpWorker(); });
  }

  ~M1BrowserHost() { StopCdpWorker(); }

  void OnDisconnect(ego_native::WinNamedPipeServer::ClientId client_id) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    client_identities_.erase(client_id);
    client_selected_space_.erase(client_id);
  }

  void StopCdpWorker() {
    {
      std::lock_guard<std::mutex> lock(cdp_queue_mutex_);
      if (cdp_worker_stop_) {
        return;
      }
      cdp_worker_stop_ = true;
    }
    cdp_queue_cv_.notify_all();
    if (cdp_worker_.joinable()) {
      cdp_worker_.join();
    }
  }

  void OnFrame(ego_native::WinNamedPipeServer::ClientId client_id,
               const std::string& json_frame) {
    if (!json_frame.empty() &&
        static_cast<uint8_t>(json_frame[0]) == ego_native::ipc::kFastTagCdp) {
      JsonValue params = JsonValue::MakeObject();
      params.obj_val.emplace(ego_native::ipc::kKeyMessage,
                             JsonValue::MakeString(json_frame.substr(1)));
      {
        std::lock_guard<std::mutex> lock(cdp_queue_mutex_);
        cdp_queue_.push_back(CdpTask{client_id, std::move(params)});
      }
      cdp_queue_cv_.notify_one();
      return;
    }

    JsonParser parser(json_frame);
    auto root_opt = parser.ParseRoot();
    if (!root_opt.has_value() || !root_opt->is_object()) {
      SendRpcError(client_id, std::nullopt, "Invalid JSON request frame",
                   ego_native::ipc::kErrInvalidResultPayload);
      return;
    }

    const JsonValue& root = *root_opt;
    const auto method_opt = root.FindString(ego_native::ipc::kKeyMethod);
    if (!method_opt.has_value()) {
      return;
    }

    const JsonValue* id_ptr = root.Find(ego_native::ipc::kKeyId);
    JsonValue empty_params = JsonValue::MakeObject();
    const JsonValue* params_ptr = root.Find(ego_native::ipc::kKeyParams);
    const JsonValue& params =
        (params_ptr && params_ptr->is_object()) ? *params_ptr : empty_params;

    if (*method_opt == ego_native::ipc::kMethodSendCdpMessage) {
      {
        std::lock_guard<std::mutex> lock(cdp_queue_mutex_);
        cdp_queue_.push_back(CdpTask{client_id, params});
      }
      cdp_queue_cv_.notify_one();
      return;
    }

    JsonValue reply = DispatchRpc(client_id, *method_opt, params);
    if (id_ptr != nullptr) {
      reply.obj_val.insert_or_assign(ego_native::ipc::kKeyId, *id_ptr);
      server_->SendFrame(client_id, reply.Dump());
    }
  }

 private:
  void SendRpcError(ego_native::WinNamedPipeServer::ClientId client_id,
                    std::optional<JsonValue> id,
                    const std::string& message,
                    const std::string& code) {
    JsonValue err = JsonValue::MakeObject();
    if (id.has_value()) {
      err.obj_val.emplace(ego_native::ipc::kKeyId, std::move(*id));
    } else {
      err.obj_val.emplace(ego_native::ipc::kKeyId, JsonValue::MakeNull());
    }
    err.obj_val.emplace(ego_native::ipc::kKeyError,
                        JsonValue::MakeString(message));
    err.obj_val.emplace(ego_native::ipc::kKeyErrorCode,
                        JsonValue::MakeString(code));
    server_->SendFrame(client_id, err.Dump());
  }

  static JsonValue MakeOkEnvelope(JsonValue result) {
    JsonValue env = JsonValue::MakeObject();
    env.obj_val.emplace(ego_native::ipc::kKeyResult, std::move(result));
    return env;
  }

  static JsonValue MakeErrEnvelope(const std::string& error,
                                   const std::string& error_code) {
    JsonValue env = JsonValue::MakeObject();
    env.obj_val.emplace(ego_native::ipc::kKeyError,
                        JsonValue::MakeString(error));
    env.obj_val.emplace(ego_native::ipc::kKeyErrorCode,
                        JsonValue::MakeString(error_code));
    return env;
  }

  static JsonValue TabToJson(const TabRecord& t) {
    JsonValue obj = JsonValue::MakeObject();
    obj.obj_val.emplace("targetId", JsonValue::MakeString(t.target_id));
    obj.obj_val.emplace("url", JsonValue::MakeString(t.url));
    obj.obj_val.emplace("title", JsonValue::MakeString(t.title));
    obj.obj_val.emplace("active", JsonValue::MakeBool(t.active));
    obj.obj_val.emplace("index", JsonValue::MakeInt(t.index));
    return obj;
  }

  TabRecord& AppendTabLocked(TaskSpaceRecord* space,
                             const std::string& initial_url) {
    const std::string target_id = "tab-" + std::to_string(next_tab_seq_++);
    const bool is_blank = initial_url.empty() || initial_url == "about:blank";
    for (auto& existing : space->tabs) {
      existing.active = false;
    }
    TabRecord tab;
    tab.target_id = target_id;
    tab.url = is_blank ? "https://example.test/" : initial_url;
    tab.title = is_blank ? "Example C++ M1 Page" : ("Mock: " + initial_url);
    tab.active = true;
    tab.index = static_cast<int>(space->tabs.size());
    space->tabs.push_back(std::move(tab));
    return space->tabs.back();
  }

  M1ClientIdentity GetClientIdentityLocked(
      ego_native::WinNamedPipeServer::ClientId client_id) const {
    auto it = client_identities_.find(client_id);
    return it != client_identities_.end() ? it->second : M1ClientIdentity{};
  }

  TaskSpaceRecord* FindSpaceLocked(
      ego_native::WinNamedPipeServer::ClientId client_id,
      const JsonValue& params) {
    const auto space_id = params.FindInt("taskSpaceId");
    if (space_id.has_value()) {
      auto it = task_spaces_.find(*space_id);
      return it == task_spaces_.end() ? nullptr : &it->second;
    }
    auto cit = client_selected_space_.find(client_id);
    if (cit != client_selected_space_.end()) {
      auto it = task_spaces_.find(cit->second);
      return it == task_spaces_.end() ? nullptr : &it->second;
    }
    return nullptr;
  }

  JsonValue DispatchRpc(ego_native::WinNamedPipeServer::ClientId client_id,
                        const std::string& method,
                        const JsonValue& params) {
    namespace ipc = ego_native::ipc;
    std::lock_guard<std::mutex> lock(state_mutex_);
    const M1ClientIdentity client = GetClientIdentityLocked(client_id);

    if (method == ipc::kMethodHello) {
      const std::string role_str = params.FindString("role").value_or("agent");
      if (role_str != "agent" && role_str != "human") {
        return MakeErrEnvelope("role must be \"agent\" or \"human\"",
                               ipc::kErrInvalidArgument);
      }
      if (role_str == "human" && !human_token_.empty()) {
        const auto token = params.FindString("humanToken");
        if (!token.has_value() || *token != human_token_) {
          return MakeErrEnvelope("Invalid human control token",
                                 ipc::kErrPolicyBlocked);
        }
      }
      M1ClientIdentity ident;
      ident.is_human = (role_str == "human");
      ident.principal_id = params.FindString("agentId").value_or(
          ident.is_human ? "human" : "default");
      if (ident.principal_id.empty()) {
        ident.principal_id = ident.is_human ? "human" : "default";
      }
      ident.label = params.FindString("agentLabel").value_or(ident.principal_id);
      client_identities_[client_id] = ident;

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("principalId",
                          JsonValue::MakeString(ident.principal_id));
      res.obj_val.emplace("role", JsonValue::MakeString(role_str));
      res.obj_val.emplace("defaultPolicy",
                          JsonValue::MakeString(default_policy_mode_));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodSetDefaultPolicy) {
      if (!client.is_human) {
        return MakeErrEnvelope("Only human role may update defaultPolicy",
                               ipc::kErrPolicyBlocked);
      }
      const std::string mode = params.FindString("policyMode").value_or("");
      if (mode != "full" && mode != "guarded") {
        return MakeErrEnvelope("policyMode must be \"full\" or \"guarded\"",
                               ipc::kErrInvalidArgument);
      }
      default_policy_mode_ = mode;
      default_policy_set_by_human_ = (mode == "guarded");
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("defaultPolicy",
                          JsonValue::MakeString(default_policy_mode_));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodOpenUserWindow) {
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodGetBrowserVersion) {
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("currentVersion",
                          JsonValue::MakeString("0.1.0-myego-cpp"));
      res.obj_val.emplace("updateAvailable", JsonValue::MakeBool(false));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodListProfiles) {
      JsonValue arr = JsonValue::MakeArray();
      for (const auto& p : profiles_) {
        JsonValue item = JsonValue::MakeObject();
        item.obj_val.emplace("id", JsonValue::MakeString(p.id));
        item.obj_val.emplace("name", JsonValue::MakeString(p.name));
        item.obj_val.emplace("isDefault", JsonValue::MakeBool(p.is_default));
        arr.arr_val.push_back(std::move(item));
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("profiles", std::move(arr));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodListTaskSpaces) {
      JsonValue arr = JsonValue::MakeArray();
      for (const auto& [id, space] : task_spaces_) {
        (void)id;
        const bool is_own =
            client.is_human || space.owner_principal == client.principal_id;
        JsonValue item = JsonValue::MakeObject();
        item.obj_val.emplace("id", JsonValue::MakeInt(space.id));
        item.obj_val.emplace("isOwnSpace", JsonValue::MakeBool(is_own));
        item.obj_val.emplace(
            "taskId",
            JsonValue::MakeString(is_own ? space.task_id
                                         : ("redacted-" + std::to_string(space.id))));
        item.obj_val.emplace(
            "name",
            JsonValue::MakeString(is_own ? space.name
                                         : ("Agent Space #" + std::to_string(space.id))));
        item.obj_val.emplace("profileId",
                             JsonValue::MakeString(space.profile_id));
        item.obj_val.emplace("ownership",
                             JsonValue::MakeString(space.ownership));
        item.obj_val.emplace("createdBy", JsonValue::MakeString("agent"));
        item.obj_val.emplace("policyMode",
                             JsonValue::MakeString(space.policy_mode));
        item.obj_val.emplace("state", JsonValue::MakeString(space.state));
        item.obj_val.emplace("isolation",
                             JsonValue::MakeString(space.isolation));
        item.obj_val.emplace("windowMode",
                             JsonValue::MakeString(space.window_mode));
        item.obj_val.emplace(
            "tabCount",
            JsonValue::MakeInt(static_cast<int64_t>(space.tabs.size())));
        arr.arr_val.push_back(std::move(item));
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("taskSpaces", std::move(arr));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodCreateTaskSpace) {
      const auto name = params.FindString("name");
      if (!name.has_value() || name->empty()) {
        return MakeErrEnvelope("name is required", ipc::kErrInvalidArgument);
      }
      const std::string profile_id =
          params.FindString("profileId").value_or("Default");
      const ProfileRecord* matched_profile = nullptr;
      for (const auto& p : profiles_) {
        if (p.id == profile_id || p.name == profile_id) {
          matched_profile = &p;
          break;
        }
      }
      if (!matched_profile) {
        return MakeErrEnvelope("Profile not found: " + profile_id,
                               ipc::kErrProfileNotFound);
      }
      for (const auto& [id, existing] : task_spaces_) {
        (void)id;
        if (existing.name == *name) {
          return MakeErrEnvelope("Task space name already in use: " + *name,
                                 ipc::kErrTaskSpaceNameInUse);
        }
      }
      const auto req_policy = params.FindString("policyMode");
      if (req_policy.has_value() && *req_policy != "full" &&
          *req_policy != "guarded") {
        return MakeErrEnvelope("policyMode must be \"full\" or \"guarded\"",
                               ipc::kErrInvalidArgument);
      }
      if (!client.is_human && default_policy_mode_ == "guarded" &&
          req_policy.has_value() && *req_policy == "full") {
        return MakeErrEnvelope("Default policy is guarded",
                               ipc::kErrPolicyBlocked);
      }

      TaskSpaceRecord space;
      space.id = next_space_id_++;
      space.task_id = *name;
      space.name = *name;
      space.profile_id = matched_profile->id;
      space.owner_principal = client.principal_id;
      space.owner_label = client.label;
      space.isolation = params.FindString("isolation").value_or("shared");
      space.window_mode = params.FindString("windowMode").value_or("window");
      space.policy_mode = req_policy.value_or(default_policy_mode_);
      space.policy_locked_by_human =
          (client.is_human || default_policy_set_by_human_) &&
          space.policy_mode == "guarded";
      AppendTabLocked(&space, "about:blank");

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("id", JsonValue::MakeInt(space.id));
      res.obj_val.emplace("taskId", JsonValue::MakeString(space.task_id));
      res.obj_val.emplace("name", JsonValue::MakeString(space.name));
      res.obj_val.emplace("policyMode",
                          JsonValue::MakeString(space.policy_mode));
      res.obj_val.emplace("isolation", JsonValue::MakeString(space.isolation));
      res.obj_val.emplace("windowMode",
                          JsonValue::MakeString(space.window_mode));
      client_selected_space_[client_id] = space.id;
      task_spaces_.emplace(space.id, std::move(space));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodClaimTaskSpace) {
      const auto id_opt = params.FindInt("id");
      const auto task_id = params.FindString("taskId");
      if (!id_opt.has_value() && !task_id.has_value()) {
        return MakeErrEnvelope("id or taskId is required",
                               ipc::kErrInvalidArgument);
      }
      for (auto& [id, space] : task_spaces_) {
        if ((id_opt.has_value() && id == *id_opt) ||
            (task_id.has_value() &&
             (space.task_id == *task_id || space.name == *task_id))) {
          if (!client.is_human && space.owner_principal != client.principal_id) {
            return MakeErrEnvelope("Task space belongs to another principal",
                                   ipc::kErrTaskSpaceUnavailable);
          }
          client_selected_space_[client_id] = space.id;
          JsonValue tabs_arr = JsonValue::MakeArray();
          for (const auto& t : space.tabs) {
            tabs_arr.arr_val.push_back(TabToJson(t));
          }
          JsonValue res = JsonValue::MakeObject();
          res.obj_val.emplace("id", JsonValue::MakeInt(space.id));
          res.obj_val.emplace("taskId", JsonValue::MakeString(space.task_id));
          res.obj_val.emplace("name", JsonValue::MakeString(space.name));
          res.obj_val.emplace("tabs", std::move(tabs_arr));
          return MakeOkEnvelope(std::move(res));
        }
      }
      return MakeErrEnvelope("Task space not found", ipc::kErrTaskSpaceNotFound);
    }

    if (method == ipc::kMethodSelectTaskSpace) {
      const auto target_id = params.FindInt("id").has_value()
                                 ? params.FindInt("id")
                                 : params.FindInt("taskSpaceId");
      if (!target_id.has_value() || *target_id <= 0) {
        return MakeErrEnvelope("id is required", ipc::kErrInvalidArgument);
      }
      auto it = task_spaces_.find(*target_id);
      if (it == task_spaces_.end()) {
        return MakeErrEnvelope("Task space not found",
                               ipc::kErrTaskSpaceNotFound);
      }
      if (!client.is_human &&
          it->second.owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      client_selected_space_[client_id] = *target_id;
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("id", JsonValue::MakeInt(*target_id));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodCloseTaskSpace) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("No task space selected or task space not found",
                               ipc::kErrTaskSpaceNotFound);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      const int64_t space_id = space->id;
      task_spaces_.erase(space_id);
      for (auto it = sessions_.begin(); it != sessions_.end();) {
        if (it->second.first == space_id) {
          it = sessions_.erase(it);
        } else {
          ++it;
        }
      }
      return MakeOkEnvelope(JsonValue::MakeString("1 task space closed."));
    }

    if (method == ipc::kMethodCompleteTaskSpace) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      space->ownership = "user";
      space->state = "completed";
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      res.obj_val.emplace(
          "summary",
          JsonValue::MakeString(params.FindString("summary").value_or("")));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodHandOffTaskSpace) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      if (!client.is_human && space->ownership != "agent") {
        return MakeErrEnvelope("Task space is not under agent control",
                               ipc::kErrTaskSpaceUserInControl);
      }
      space->ownership = "agentDelegatedToUser";
      space->state = "user_in_control";
      const std::string reason = params.FindString("reason").value_or("");
      space->hand_off_reason =
          client.is_human ? ("human_" + (reason.empty() ? "handoff" : reason))
                          : (reason.empty() ? "agent_handoff" : reason);
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("reason", JsonValue::MakeString(reason));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodTakeOverTaskSpace) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      if (!client.is_human &&
          (space->hand_off_reason.starts_with("human_") ||
           space->hand_off_reason.starts_with("manual_takeover"))) {
        return MakeErrEnvelope("Human approval required to resume task space",
                               ipc::kErrTaskSpaceUserInControl);
      }
      space->ownership = "agent";
      space->state = "agent";
      space->hand_off_reason.clear();
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodRevokeSpace) {
      const bool revoke_all = params.FindBool("all").value_or(false);
      const std::string reason =
          params.FindString("reason").value_or("human_revoked");
      if (revoke_all) {
        if (!client.is_human) {
          return MakeErrEnvelope("Only human role may revoke all spaces",
                                 ipc::kErrPolicyBlocked);
        }
        JsonValue revoked = JsonValue::MakeArray();
        for (auto& [id, space] : task_spaces_) {
          if (space.ownership == "agent") {
            space.ownership = "agentDelegatedToUser";
            space.state = "user_in_control";
            space.hand_off_reason =
                reason.starts_with("human_") ? reason : ("human_" + reason);
            revoked.arr_val.push_back(JsonValue::MakeInt(id));
          }
        }
        JsonValue res = JsonValue::MakeObject();
        res.obj_val.emplace("ok", JsonValue::MakeBool(true));
        res.obj_val.emplace("revokedIds", std::move(revoked));
        res.obj_val.emplace("failed", JsonValue::MakeArray());
        return MakeOkEnvelope(std::move(res));
      }
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not found",
                               ipc::kErrTaskSpaceNotFound);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Only human role or owner may revoke space",
                               ipc::kErrPolicyBlocked);
      }
      space->ownership = "agentDelegatedToUser";
      space->state = "user_in_control";
      space->hand_off_reason = client.is_human
                                   ? (reason.starts_with("human_")
                                          ? reason
                                          : ("human_" + reason))
                                   : reason;
      JsonValue revoked = JsonValue::MakeArray();
      revoked.arr_val.push_back(JsonValue::MakeInt(space->id));
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("revokedIds", std::move(revoked));
      res.obj_val.emplace("failed", JsonValue::MakeArray());
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodSetSpacePolicy) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      const std::string mode = params.FindString("policyMode").value_or("");
      if (mode != "full" && mode != "guarded") {
        return MakeErrEnvelope("policyMode must be \"full\" or \"guarded\"",
                               ipc::kErrInvalidArgument);
      }
      if (!client.is_human && space->policy_mode == "guarded" &&
          (space->policy_locked_by_human || !human_token_.empty()) &&
          mode == "full") {
        return MakeErrEnvelope("Only human role may relax guarded policy",
                               ipc::kErrPolicyBlocked);
      }
      space->policy_mode = mode;
      if (client.is_human) {
        space->policy_locked_by_human = (mode == "guarded");
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      res.obj_val.emplace("policyMode", JsonValue::MakeString(space->policy_mode));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodEnableNetworkCapture) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      space->network_capture_enabled = params.FindBool("enabled").value_or(true);
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      res.obj_val.emplace("enabled",
                          JsonValue::MakeBool(space->network_capture_enabled));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodGetNetworkCaptures) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      res.obj_val.emplace("enabled",
                          JsonValue::MakeBool(space->network_capture_enabled));
      res.obj_val.emplace("entryCount", JsonValue::MakeInt(0));
      res.obj_val.emplace("totalBytes", JsonValue::MakeInt(0));
      res.obj_val.emplace("evictedCount", JsonValue::MakeInt(0));
      res.obj_val.emplace("entries", JsonValue::MakeArray());
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodClearNetworkCaptures) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("taskSpaceId", JsonValue::MakeInt(space->id));
      res.obj_val.emplace("clearedCount", JsonValue::MakeInt(0));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodSetAgentTaskState) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      space->agent_active = params.FindBool("active").value_or(false);
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      res.obj_val.emplace("active", JsonValue::MakeBool(space->agent_active));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodCreateTab) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      const TabRecord& tab =
          AppendTabLocked(space, params.FindString("url").value_or("about:blank"));
      return MakeOkEnvelope(TabToJson(tab));
    }

    if (method == ipc::kMethodListTabs) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      JsonValue tabs_arr = JsonValue::MakeArray();
      for (const auto& t : space->tabs) {
        tabs_arr.arr_val.push_back(TabToJson(t));
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("tabs", std::move(tabs_arr));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodSnapshot) {
      TaskSpaceRecord* space = FindSpaceLocked(client_id, params);
      if (!space) {
        return MakeErrEnvelope("Task space not selected",
                               ipc::kErrTaskSpaceNotSelected);
      }
      if (!client.is_human && space->owner_principal != client.principal_id) {
        return MakeErrEnvelope("Task space belongs to another principal",
                               ipc::kErrTaskSpaceUnavailable);
      }
      std::string title = "Example C++ M1 Page";
      for (const auto& t : space->tabs) {
        if (t.active) {
          title = t.title;
          break;
        }
      }
      if (title.empty() && !space->tabs.empty()) {
        title = space->tabs.front().title;
      }

      const std::string content =
          "RootWebArea \"" + title + "\"\n" +
          "  heading \"" + title + "\" [level=1]\n" +
          "  button \"Continue\" [ref=1, loc=role:button[name=\"Continue\"]]\n" +
          "  link \"Learn more\" [ref=2, loc=role:link[name=\"Learn more\"]]\n";

      JsonValue ref1 = JsonValue::MakeObject();
      ref1.obj_val.emplace("refId", JsonValue::MakeInt(1));
      ref1.obj_val.emplace("backendNodeId", JsonValue::MakeInt(101));
      ref1.obj_val.emplace("role", JsonValue::MakeString("button"));
      ref1.obj_val.emplace("name", JsonValue::MakeString("Continue"));
      ref1.obj_val.emplace("loc",
                           JsonValue::MakeString("role:button[name=\"Continue\"]"));

      JsonValue ref2 = JsonValue::MakeObject();
      ref2.obj_val.emplace("refId", JsonValue::MakeInt(2));
      ref2.obj_val.emplace("backendNodeId", JsonValue::MakeInt(102));
      ref2.obj_val.emplace("role", JsonValue::MakeString("link"));
      ref2.obj_val.emplace("name", JsonValue::MakeString("Learn more"));
      ref2.obj_val.emplace("loc",
                           JsonValue::MakeString("role:link[name=\"Learn more\"]"));

      JsonValue refs = JsonValue::MakeArray();
      refs.arr_val.push_back(std::move(ref1));
      refs.arr_val.push_back(std::move(ref2));

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("content", JsonValue::MakeString(content));
      res.obj_val.emplace("refs", std::move(refs));
      return MakeOkEnvelope(std::move(res));
    }

    if (method == ipc::kMethodAnimationHighlightMouseToPosition) {
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("ok", JsonValue::MakeBool(true));
      return MakeOkEnvelope(std::move(res));
    }

    return MakeErrEnvelope("Unknown method: " + method,
                           ipc::kErrOperationFailed);
  }

  void SendCdpEvent(ego_native::WinNamedPipeServer::ClientId client_id,
                    const JsonValue& cdp_obj) {
    JsonValue payload = JsonValue::MakeObject();
    payload.obj_val.emplace(ego_native::ipc::kKeyMessage,
                            JsonValue::MakeString(cdp_obj.Dump()));
    JsonValue envelope = JsonValue::MakeObject();
    envelope.obj_val.emplace(
        ego_native::ipc::kKeyEvent,
        JsonValue::MakeString(ego_native::ipc::kEventCdpMessage));
    envelope.obj_val.emplace(ego_native::ipc::kKeyPayload, std::move(payload));
    server_->SendFrame(client_id, envelope.Dump());
  }

  void SendCdpErrorEvent(
      ego_native::WinNamedPipeServer::ClientId client_id,
      std::optional<JsonValue> msg_id,
      const std::string& error_text,
      const std::string& error_code = ego_native::ipc::kErrCdpSendFailed) {
    JsonValue payload = JsonValue::MakeObject();
    if (msg_id.has_value()) {
      payload.obj_val.emplace(ego_native::ipc::kKeyId, std::move(*msg_id));
    } else {
      payload.obj_val.emplace(ego_native::ipc::kKeyId, JsonValue::MakeNull());
    }
    payload.obj_val.emplace(ego_native::ipc::kKeyError,
                            JsonValue::MakeString(error_text));
    payload.obj_val.emplace(ego_native::ipc::kKeyErrorCode,
                            JsonValue::MakeString(error_code));
    JsonValue envelope = JsonValue::MakeObject();
    envelope.obj_val.emplace(
        ego_native::ipc::kKeyEvent,
        JsonValue::MakeString(ego_native::ipc::kEventCdpError));
    envelope.obj_val.emplace(ego_native::ipc::kKeyPayload, std::move(payload));
    server_->SendFrame(client_id, envelope.Dump());
  }

  void RunCdpWorker() {
    while (true) {
      CdpTask task;
      {
        std::unique_lock<std::mutex> lock(cdp_queue_mutex_);
        cdp_queue_cv_.wait(lock, [this]() {
          return cdp_worker_stop_ || !cdp_queue_.empty();
        });
        if (cdp_worker_stop_ && cdp_queue_.empty()) {
          return;
        }
        task = std::move(cdp_queue_.front());
        cdp_queue_.pop_front();
      }
      HandleCdpTask(task.client_id, task.params);
    }
  }

  void HandleCdpTask(ego_native::WinNamedPipeServer::ClientId client_id,
                     const JsonValue& outer_params) {
    const auto raw_msg = outer_params.FindString(ego_native::ipc::kKeyMessage);
    if (!raw_msg.has_value()) {
      SendCdpErrorEvent(client_id, std::nullopt, "Missing CDP message string");
      return;
    }

    JsonParser parser(*raw_msg);
    auto msg_opt = parser.ParseRoot();
    if (!msg_opt.has_value() || !msg_opt->is_object()) {
      SendCdpErrorEvent(client_id, std::nullopt, "Invalid CDP JSON payload");
      return;
    }

    const JsonValue& msg = *msg_opt;
    const JsonValue* id_ptr = msg.Find("id");
    const std::string method = msg.FindString("method").value_or("");
    const std::optional<std::string> session_id = msg.FindString("sessionId");
    JsonValue empty_obj = JsonValue::MakeObject();
    const JsonValue* cdp_params_ptr = msg.Find("params");
    const JsonValue& cdp_params =
        (cdp_params_ptr && cdp_params_ptr->is_object()) ? *cdp_params_ptr
                                                        : empty_obj;

    auto send_reply = [&](JsonValue result) {
      JsonValue reply = JsonValue::MakeObject();
      if (id_ptr != nullptr) {
        reply.obj_val.emplace("id", *id_ptr);
      }
      if (session_id.has_value()) {
        reply.obj_val.emplace("sessionId", JsonValue::MakeString(*session_id));
      }
      reply.obj_val.emplace("result", std::move(result));
      SendCdpEvent(client_id, reply);
    };

    auto send_cdp_err = [&](const std::string& message, int64_t code = -32000) {
      JsonValue err = JsonValue::MakeObject();
      err.obj_val.emplace("code", JsonValue::MakeInt(code));
      err.obj_val.emplace("message", JsonValue::MakeString(message));

      JsonValue reply = JsonValue::MakeObject();
      if (id_ptr != nullptr) {
        reply.obj_val.emplace("id", *id_ptr);
      }
      if (session_id.has_value()) {
        reply.obj_val.emplace("sessionId", JsonValue::MakeString(*session_id));
      }
      reply.obj_val.emplace("error", std::move(err));
      SendCdpEvent(client_id, reply);
    };

    std::lock_guard<std::mutex> lock(state_mutex_);

    TaskSpaceRecord* space = FindSpaceLocked(client_id, outer_params);
    if (!space && session_id.has_value()) {
      auto sit = sessions_.find(*session_id);
      if (sit != sessions_.end()) {
        auto ts_it = task_spaces_.find(sit->second.first);
        if (ts_it != task_spaces_.end()) {
          space = &ts_it->second;
        }
      }
    }
    if (!space && !task_spaces_.empty()) {
      space = &task_spaces_.begin()->second;
    }
    if (space && space->policy_mode == "guarded" &&
        (method == "Runtime.evaluate" || method == "Runtime.callFunctionOn" ||
         method == "Runtime.compileScript" || method == "Runtime.runScript" ||
         method.starts_with("Page.addScriptToEvaluate") ||
         method.starts_with("Debugger.") ||
         method == "Target.exposeDevToolsProtocol" ||
         method.starts_with("Fetch.") || method == "DOM.setFileInputFiles" ||
         method == "Network.getCookies" || method == "Network.getAllCookies" ||
         method == "Network.setCookie" || method == "Network.setCookies" ||
         method == "Network.deleteCookies" ||
         method == "Network.clearBrowserCookies" ||
         method == "Storage.getCookies" || method == "Storage.setCookies" ||
         method == "Storage.clearCookies" ||
         method == "Storage.clearDataForOrigin")) {
      std::optional<JsonValue> id_opt =
          id_ptr ? std::optional<JsonValue>(*id_ptr) : std::nullopt;
      SendCdpErrorEvent(
          client_id, std::move(id_opt),
          "EGO_POLICY_BLOCKED: " + method + " is blocked in guarded mode",
          ego_native::ipc::kErrPolicyBlocked);
      return;
    }

    auto resolve_tab = [&]() -> TabRecord* {
      if (session_id.has_value()) {
        auto sit = sessions_.find(*session_id);
        if (sit != sessions_.end()) {
          auto ts_it = task_spaces_.find(sit->second.first);
          if (ts_it != task_spaces_.end()) {
            for (auto& t : ts_it->second.tabs) {
              if (t.target_id == sit->second.second) {
                return &t;
              }
            }
          }
        }
      }
      if (space && !space->tabs.empty()) {
        return &space->tabs.front();
      }
      return nullptr;
    };

    if (method == "Target.setDiscoverTargets" ||
        method == "Target.setAutoAttach" || method == "Page.enable" ||
        method == "Network.enable" || method == "egoAutomated.enable" ||
        method == "DOM.enable" || method == "Accessibility.enable") {
      send_reply(JsonValue::MakeObject());
      return;
    }

    if (method == "Target.getTargets") {
      JsonValue infos = JsonValue::MakeArray();
      if (space) {
        for (const auto& t : space->tabs) {
          JsonValue info = JsonValue::MakeObject();
          info.obj_val.emplace("targetId", JsonValue::MakeString(t.target_id));
          info.obj_val.emplace("type", JsonValue::MakeString("page"));
          info.obj_val.emplace("title", JsonValue::MakeString(t.title));
          info.obj_val.emplace("url", JsonValue::MakeString(t.url));
          info.obj_val.emplace("attached",
                               JsonValue::MakeBool(!t.session_id.empty()));
          info.obj_val.emplace("canAccessOpener", JsonValue::MakeBool(false));
          info.obj_val.emplace(
              "browserContextId",
              JsonValue::MakeString("ctx-" + space->profile_id));
          infos.arr_val.push_back(std::move(info));
        }
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("targetInfos", std::move(infos));
      send_reply(std::move(res));
      return;
    }

    if (method == "Target.attachToTarget") {
      const std::string target_id =
          cdp_params.FindString("targetId").value_or("");
      TabRecord* matched_tab = nullptr;
      if (space) {
        for (auto& t : space->tabs) {
          if (t.target_id == target_id) {
            matched_tab = &t;
            break;
          }
        }
      }
      if (!matched_tab) {
        send_cdp_err("Target not found: " + target_id);
        return;
      }

      const std::string new_session =
          "session-" + std::to_string(next_session_seq_++);
      matched_tab->session_id = new_session;
      sessions_[new_session] = {space->id, matched_tab->target_id};

      // Emit Target.attachedToTarget event before/alongside attach result.
      JsonValue target_info = JsonValue::MakeObject();
      target_info.obj_val.emplace("targetId",
                                  JsonValue::MakeString(matched_tab->target_id));
      target_info.obj_val.emplace("type", JsonValue::MakeString("page"));
      target_info.obj_val.emplace("title",
                                  JsonValue::MakeString(matched_tab->title));
      target_info.obj_val.emplace("url",
                                  JsonValue::MakeString(matched_tab->url));
      target_info.obj_val.emplace("attached", JsonValue::MakeBool(true));
      target_info.obj_val.emplace(
          "browserContextId", JsonValue::MakeString("ctx-" + space->profile_id));

      JsonValue ev_params = JsonValue::MakeObject();
      ev_params.obj_val.emplace("sessionId",
                                JsonValue::MakeString(new_session));
      ev_params.obj_val.emplace("targetInfo", std::move(target_info));
      ev_params.obj_val.emplace("waitingForDebugger", JsonValue::MakeBool(false));

      JsonValue ev_obj = JsonValue::MakeObject();
      ev_obj.obj_val.emplace("method",
                             JsonValue::MakeString("Target.attachedToTarget"));
      ev_obj.obj_val.emplace("params", std::move(ev_params));
      SendCdpEvent(client_id, ev_obj);

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("sessionId", JsonValue::MakeString(new_session));
      send_reply(std::move(res));
      return;
    }

    if (method == "Target.activateTarget") {
      const std::string target_id =
          cdp_params.FindString("targetId").value_or("");
      if (space) {
        for (auto& t : space->tabs) {
          t.active = (t.target_id == target_id);
        }
      }
      send_reply(JsonValue::MakeObject());
      return;
    }

    if (method == "Target.closeTarget") {
      const std::string target_id =
          cdp_params.FindString("targetId").value_or("");
      if (space) {
        for (auto it = space->tabs.begin(); it != space->tabs.end();) {
          if (it->target_id == target_id) {
            it = space->tabs.erase(it);
          } else {
            ++it;
          }
        }
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("success", JsonValue::MakeBool(true));
      send_reply(std::move(res));
      return;
    }

    if (method == "Page.getFrameTree") {
      TabRecord* tab = resolve_tab();
      if (!tab) {
        send_cdp_err("No active page for Page.getFrameTree");
        return;
      }
      JsonValue frame = JsonValue::MakeObject();
      frame.obj_val.emplace("id", JsonValue::MakeString(tab->target_id));
      frame.obj_val.emplace("loaderId",
                            JsonValue::MakeString("loader-" + tab->target_id));
      frame.obj_val.emplace("url", JsonValue::MakeString(tab->url));
      frame.obj_val.emplace("securityOrigin",
                            JsonValue::MakeString("https://example.test"));
      frame.obj_val.emplace("mimeType", JsonValue::MakeString("text/html"));

      JsonValue tree = JsonValue::MakeObject();
      tree.obj_val.emplace("frame", std::move(frame));
      tree.obj_val.emplace("childFrames", JsonValue::MakeArray());

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("frameTree", std::move(tree));
      send_reply(std::move(res));
      return;
    }

    if (method == "Page.navigate") {
      TabRecord* tab = resolve_tab();
      const std::string new_url = cdp_params.FindString("url").value_or("");
      if (tab && !new_url.empty()) {
        tab->url = new_url;
        tab->title = "Mock: " + new_url;
      }
      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace(
          "frameId",
          JsonValue::MakeString(tab ? tab->target_id : "tab-1"));
      res.obj_val.emplace("loaderId", JsonValue::MakeString("loader-nav"));
      send_reply(std::move(res));
      return;
    }

    if (method == "Runtime.evaluate") {
      TabRecord* tab = resolve_tab();
      if (!tab) {
        send_cdp_err("Session has no attached tab");
        return;
      }
      const std::string expr =
          cdp_params.FindString("expression").value_or("");

      JsonValue remote_obj = JsonValue::MakeObject();
      if (expr == "document.readyState") {
        remote_obj.obj_val.emplace("type", JsonValue::MakeString("string"));
        remote_obj.obj_val.emplace("value", JsonValue::MakeString("complete"));
      } else if (expr == "document.title") {
        remote_obj.obj_val.emplace("type", JsonValue::MakeString("string"));
        remote_obj.obj_val.emplace("value", JsonValue::MakeString(tab->title));
      } else if (expr == "location.href") {
        remote_obj.obj_val.emplace("type", JsonValue::MakeString("string"));
        remote_obj.obj_val.emplace("value", JsonValue::MakeString(tab->url));
      } else if (expr.find("scrollHeight") != std::string::npos &&
                 expr.find("innerHeight") != std::string::npos) {
        JsonValue metrics = JsonValue::MakeObject();
        metrics.obj_val.emplace("scrollHeight", JsonValue::MakeInt(1600));
        metrics.obj_val.emplace("innerHeight", JsonValue::MakeInt(720));
        metrics.obj_val.emplace("scrollY", JsonValue::MakeInt(0));
        metrics.obj_val.emplace("clientHeight", JsonValue::MakeInt(720));
        metrics.obj_val.emplace("overflowBelow", JsonValue::MakeInt(880));
        remote_obj.obj_val.emplace("type", JsonValue::MakeString("object"));
        remote_obj.obj_val.emplace("value", std::move(metrics));
      } else {
        JsonValue eval_val = JsonValue::MakeObject();
        eval_val.obj_val.emplace("ok", JsonValue::MakeBool(true));
        eval_val.obj_val.emplace("host",
                                 JsonValue::MakeString("my-ego-cpp-m1"));
        eval_val.obj_val.emplace("title", JsonValue::MakeString(tab->title));
        eval_val.obj_val.emplace("url", JsonValue::MakeString(tab->url));
        remote_obj.obj_val.emplace("type", JsonValue::MakeString("object"));
        remote_obj.obj_val.emplace("value", std::move(eval_val));
      }

      JsonValue res = JsonValue::MakeObject();
      res.obj_val.emplace("result", std::move(remote_obj));
      send_reply(std::move(res));
      return;
    }

    send_reply(JsonValue::MakeObject());
  }

  ego_native::WinNamedPipeServer* server_;
  std::string human_token_;
  std::string default_policy_mode_ = "full";
  bool default_policy_set_by_human_ = false;
  std::mutex state_mutex_;
  std::vector<ProfileRecord> profiles_;
  int64_t next_space_id_ = 1;
  int64_t next_tab_seq_ = 1;
  int64_t next_session_seq_ = 1;
  std::map<int64_t, TaskSpaceRecord> task_spaces_;
  std::unordered_map<std::string, std::pair<int64_t, std::string>> sessions_;
  std::unordered_map<ego_native::WinNamedPipeServer::ClientId, M1ClientIdentity>
      client_identities_;
  std::unordered_map<ego_native::WinNamedPipeServer::ClientId, int64_t>
      client_selected_space_;

  std::mutex cdp_queue_mutex_;
  std::condition_variable cdp_queue_cv_;
  std::deque<CdpTask> cdp_queue_;
  bool cdp_worker_stop_ = false;
  std::thread cdp_worker_;
};

HANDLE g_exit_event = nullptr;

BOOL WINAPI ConsoleCtrlHandler(DWORD ctrl_type) {
  switch (ctrl_type) {
    case CTRL_C_EVENT:
    case CTRL_BREAK_EVENT:
    case CTRL_CLOSE_EVENT:
    case CTRL_SHUTDOWN_EVENT:
      if (g_exit_event != nullptr) {
        SetEvent(g_exit_event);
      }
      return TRUE;
    default:
      return FALSE;
  }
}

void SignalHandler(int) {
  if (g_exit_event != nullptr) {
    SetEvent(g_exit_event);
  }
}

}  // namespace

int main(int argc, char** argv) {
  std::string pipe_name = "\\\\.\\pipe\\my-ego-ipc";
  std::string human_token;
  bool exit_on_disconnect = false;

  for (int i = 1; i < argc; ++i) {
    const std::string arg(argv[i]);
    if (arg == "--once") {
      exit_on_disconnect = true;
    } else if (arg.starts_with("--ego-human-token=")) {
      human_token = arg.substr(18);
    } else if (pipe_name == "\\\\.\\pipe\\my-ego-ipc") {
      pipe_name = arg;
    }
  }

  g_exit_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (g_exit_event == nullptr) {
    std::fprintf(stderr, "Failed to create exit event\n");
    return 1;
  }

  SetConsoleCtrlHandler(ConsoleCtrlHandler, TRUE);
  std::signal(SIGINT, SignalHandler);
  std::signal(SIGTERM, SignalHandler);

  ego_native::WinNamedPipeServer server;
  M1BrowserHost host(&server, std::move(human_token));

  const bool started = server.Start(
      pipe_name,
      [&host](ego_native::WinNamedPipeServer::ClientId client_id,
              const std::string& frame) { host.OnFrame(client_id, frame); },
      [exit_on_disconnect, &server, &host](
          ego_native::WinNamedPipeServer::ClientId client_id) {
        host.OnDisconnect(client_id);
        if (exit_on_disconnect && server.client_count() == 0 &&
            g_exit_event != nullptr) {
          SetEvent(g_exit_event);
        }
      });

  if (!started) {
    std::fprintf(stderr, "Failed to listen on pipe: %s (err=%lu)\n",
                 pipe_name.c_str(), GetLastError());
    CloseHandle(g_exit_event);
    g_exit_event = nullptr;
    return 1;
  }

  std::printf("MY_EGO_M1_LISTENING %s\n", pipe_name.c_str());
  std::fflush(stdout);

  WaitForSingleObject(g_exit_event, INFINITE);

  host.StopCdpWorker();
  server.Stop();

  CloseHandle(g_exit_event);
  g_exit_event = nullptr;
  return 0;
}
