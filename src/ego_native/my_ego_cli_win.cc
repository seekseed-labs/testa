// Copyright (c) my-ego contributors.
// Thin native Win32 C++20 CLI (`my-ego.exe`) sending execution requests to the
// warm Node Runner Daemon over Wire Protocol v1 Named Pipe IPC.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include "ipc_protocol.h"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace {

inline constexpr char kMyEgoVersion[] = "0.3.0";

std::wstring Utf8ToWide(std::string_view utf8) {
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

std::string WideToUtf8(std::wstring_view wide) {
  if (wide.empty()) {
    return {};
  }
  const int required = WideCharToMultiByte(
      CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0,
      nullptr, nullptr);
  if (required <= 0) {
    return {};
  }
  std::string utf8(static_cast<size_t>(required), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
                      utf8.data(), required, nullptr, nullptr);
  return utf8;
}

void AppendJsonEscapedString(std::string* out, std::string_view s) {
  out->push_back('"');
  for (unsigned char ch : s) {
    switch (ch) {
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
        if (ch < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", ch);
          out->append(buf);
        } else {
          out->push_back(static_cast<char>(ch));
        }
        break;
    }
  }
  out->push_back('"');
}

// Minimal JSON field extractor for `{ "stdout": "...", "stderr": "...", "exitCode": N }`.
struct DaemonResponse {
  std::string stdout_text;
  std::string stderr_text;
  int exit_code = 0;
};

size_t SkipWs(std::string_view s, size_t pos) {
  while (pos < s.size() &&
         (s[pos] == ' ' || s[pos] == '\t' || s[pos] == '\n' || s[pos] == '\r')) {
    ++pos;
  }
  return pos;
}

std::optional<std::string> ParseJsonString(std::string_view s, size_t* pos) {
  size_t p = SkipWs(s, *pos);
  if (p >= s.size() || s[p] != '"') {
    return std::nullopt;
  }
  ++p;
  std::string out;
  while (p < s.size()) {
    const char ch = s[p++];
    if (ch == '"') {
      *pos = p;
      return out;
    }
    if (ch == '\\') {
      if (p >= s.size()) {
        return std::nullopt;
      }
      const char esc = s[p++];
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
          if (p + 4 > s.size()) {
            return std::nullopt;
          }
          auto parse_hex4 = [&](size_t off, uint32_t* val) -> bool {
            uint32_t acc = 0;
            for (int i = 0; i < 4; ++i) {
              const char h = s[off + static_cast<size_t>(i)];
              acc <<= 4;
              if (h >= '0' && h <= '9') acc |= static_cast<uint32_t>(h - '0');
              else if (h >= 'a' && h <= 'f') acc |= static_cast<uint32_t>(h - 'a' + 10);
              else if (h >= 'A' && h <= 'F') acc |= static_cast<uint32_t>(h - 'A' + 10);
              else return false;
            }
            *val = acc;
            return true;
          };
          uint32_t cp = 0;
          if (!parse_hex4(p, &cp)) {
            return std::nullopt;
          }
          p += 4;
          // Combine UTF-16 surrogate pairs into a Unicode scalar value.
          if (cp >= 0xD800 && cp <= 0xDBFF && p + 6 <= s.size() &&
              s[p] == '\\' && s[p + 1] == 'u') {
            uint32_t low = 0;
            if (parse_hex4(p + 2, &low) && low >= 0xDC00 && low <= 0xDFFF) {
              p += 6;
              cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
            } else {
              cp = 0xFFFD;
            }
          } else if (cp >= 0xD800 && cp <= 0xDFFF) {
            cp = 0xFFFD;
          }
          if (cp < 0x80) {
            out.push_back(static_cast<char>(cp));
          } else if (cp < 0x800) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
          } else if (cp < 0x10000) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
          } else {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
          }
          break;
        }
        default:
          out.push_back(esc);
          break;
      }
    } else {
      out.push_back(ch);
    }
  }
  return std::nullopt;
}

bool SkipJsonValue(std::string_view s, size_t* pos);

bool SkipJsonComposite(std::string_view s, size_t* pos, char close_ch) {
  ++(*pos);
  while (true) {
    *pos = SkipWs(s, *pos);
    if (*pos >= s.size()) return false;
    if (s[*pos] == close_ch) {
      ++(*pos);
      return true;
    }
    if (close_ch == '}') {
      if (!ParseJsonString(s, pos).has_value()) return false;
      *pos = SkipWs(s, *pos);
      if (*pos >= s.size() || s[*pos] != ':') return false;
      ++(*pos);
    }
    if (!SkipJsonValue(s, pos)) return false;
    *pos = SkipWs(s, *pos);
    if (*pos < s.size() && s[*pos] == ',') {
      ++(*pos);
      continue;
    }
    if (*pos < s.size() && s[*pos] == close_ch) {
      ++(*pos);
      return true;
    }
    return false;
  }
}

bool SkipJsonValue(std::string_view s, size_t* pos) {
  *pos = SkipWs(s, *pos);
  if (*pos >= s.size()) return false;
  const char ch = s[*pos];
  if (ch == '"') return ParseJsonString(s, pos).has_value();
  if (ch == '{') return SkipJsonComposite(s, pos, '}');
  if (ch == '[') return SkipJsonComposite(s, pos, ']');
  while (*pos < s.size() && s[*pos] != ',' && s[*pos] != '}' &&
         s[*pos] != ']' && !std::isspace(static_cast<unsigned char>(s[*pos]))) {
    ++(*pos);
  }
  return true;
}

bool ParseDaemonResponse(std::string_view json, DaemonResponse* out) {
  size_t pos = SkipWs(json, 0);
  if (pos >= json.size() || json[pos] != '{') {
    return false;
  }
  ++pos;
  while (true) {
    pos = SkipWs(json, pos);
    if (pos >= json.size()) return false;
    if (json[pos] == '}') return true;

    const auto key = ParseJsonString(json, &pos);
    if (!key.has_value()) return false;
    pos = SkipWs(json, pos);
    if (pos >= json.size() || json[pos] != ':') return false;
    ++pos;
    pos = SkipWs(json, pos);

    if (*key == "stdout" || *key == "stderr") {
      const auto val = ParseJsonString(json, &pos);
      if (!val.has_value()) return false;
      if (*key == "stdout") {
        out->stdout_text = *val;
      } else {
        out->stderr_text = *val;
      }
    } else if (*key == "exitCode") {
      size_t start = pos;
      if (pos < json.size() && json[pos] == '-') ++pos;
      const size_t digits_start = pos;
      while (pos < json.size() && std::isdigit(static_cast<unsigned char>(json[pos]))) {
        ++pos;
      }
      if (pos == digits_start) return false;
      out->exit_code = std::atoi(std::string(json.substr(start, pos - start)).c_str());
    } else {
      if (!SkipJsonValue(json, &pos)) return false;
    }

    pos = SkipWs(json, pos);
    if (pos < json.size() && json[pos] == ',') {
      ++pos;
      continue;
    }
    if (pos < json.size() && json[pos] == '}') {
      return true;
    }
    return false;
  }
}

std::string ResolveAbsolutePathUtf8(const std::string& path_utf8) {
  const std::wstring wide = Utf8ToWide(path_utf8);
  if (wide.empty()) return path_utf8;
  DWORD needed = GetFullPathNameW(wide.c_str(), 0, nullptr, nullptr);
  if (needed == 0) return path_utf8;
  std::wstring full(needed, L'\0');
  DWORD written = GetFullPathNameW(wide.c_str(), needed, full.data(), nullptr);
  if (written == 0) return path_utf8;
  full.resize(written);
  return WideToUtf8(full);
}

std::string ReadStdinAll() {
  HANDLE h_stdin = GetStdHandle(STD_INPUT_HANDLE);
  if (h_stdin == INVALID_HANDLE_VALUE || h_stdin == nullptr) {
    return {};
  }
  std::string out;
  char buf[16384];
  DWORD read_bytes = 0;
  while (ReadFile(h_stdin, buf, sizeof(buf), &read_bytes, nullptr) &&
         read_bytes > 0) {
    out.append(buf, read_bytes);
  }
  return out;
}

void WriteStdHandle(DWORD std_handle_id, std::string_view text) {
  if (text.empty()) return;
  HANDLE h = GetStdHandle(std_handle_id);
  if (h == INVALID_HANDLE_VALUE || h == nullptr) return;
  size_t offset = 0;
  while (offset < text.size()) {
    DWORD written = 0;
    const DWORD chunk =
        static_cast<DWORD>(std::min<size_t>(text.size() - offset, 65536u));
    if (!WriteFile(h, text.data() + offset, chunk, &written, nullptr) ||
        written == 0) {
      break;
    }
    offset += written;
  }
}

HANDLE ConnectRunnerPipe(const std::wstring& pipe_name) {
  for (int attempt = 0; attempt < 50; ++attempt) {
    HANDLE h = CreateFileW(pipe_name.c_str(), GENERIC_READ | GENERIC_WRITE, 0,
                           nullptr, OPEN_EXISTING, 0, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
      return h;
    }
    const DWORD err = GetLastError();
    if (err == ERROR_PIPE_BUSY) {
      WaitNamedPipeW(pipe_name.c_str(), 100);
      continue;
    }
    if (err == ERROR_FILE_NOT_FOUND && attempt < 5) {
      Sleep(20);
      continue;
    }
    break;
  }
  return INVALID_HANDLE_VALUE;
}

std::string GetEnvUtf8(const wchar_t* name) {
  const DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
  if (needed == 0) {
    return {};
  }
  std::wstring buf(needed, L'\0');
  const DWORD written = GetEnvironmentVariableW(name, buf.data(), needed);
  if (written == 0 || written >= needed) {
    return {};
  }
  buf.resize(written);
  return WideToUtf8(buf);
}

std::string GetEnvRunnerPipeOrDefault() {
  std::string pipe = GetEnvUtf8(L"MY_EGO_RUNNER_PIPE");
  if (!pipe.empty()) {
    return pipe;
  }
  return "\\\\.\\pipe\\my-ego-runner";
}

bool FileExistsUtf8(const std::string& path_utf8) {
  const std::wstring wide = Utf8ToWide(path_utf8);
  if (wide.empty()) {
    return false;
  }
  const DWORD attrs = GetFileAttributesW(wide.c_str());
  return attrs != INVALID_FILE_ATTRIBUTES &&
         (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

std::wstring GetExeDirectoryWide() {
  std::wstring buf(MAX_PATH, L'\0');
  while (true) {
    const DWORD len =
        GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (len == 0) {
      return {};
    }
    if (len < buf.size() - 1) {
      buf.resize(len);
      break;
    }
    if (buf.size() >= 32768) {
      return {};
    }
    buf.resize(buf.size() * 2);
  }
  const size_t slash = buf.find_last_of(L"\\/");
  if (slash == std::wstring::npos) {
    return {};
  }
  return buf.substr(0, slash);
}

// Resolves bundled portable SDK path relative to this executable (independent
// of CWD). Never falls back to hardcoded developer checkout paths.
std::optional<std::string> ResolvePortableSdkPath() {
  const std::string env_sdk = GetEnvUtf8(L"MY_EGO_SDK_PATH");
  if (!env_sdk.empty()) {
    const std::string abs_env = ResolveAbsolutePathUtf8(env_sdk);
    if (FileExistsUtf8(abs_env)) {
      return abs_env;
    }
  }
  const std::wstring exe_dir = GetExeDirectoryWide();
  if (exe_dir.empty()) {
    return std::nullopt;
  }
  const std::wstring candidates[] = {
      exe_dir + L"\\vendor\\ego-browser\\dist\\out\\index.js",
      exe_dir + L"\\..\\vendor\\ego-browser\\dist\\out\\index.js",
  };
  for (const auto& candidate : candidates) {
    const std::string abs = ResolveAbsolutePathUtf8(WideToUtf8(candidate));
    if (FileExistsUtf8(abs)) {
      return abs;
    }
  }
  return std::nullopt;
}

void PrintUsage() {
  std::printf(
      "my-ego %s\n"
      "Usage: my-ego.exe [options] [nodejs] [-e <code> | <script.mjs> | -]\n"
      "  --runner-pipe, --pipe, -r, -p <pipe>  Runner Named Pipe endpoint\n"
      "  --sdk-path, --sdk, -s <path>          Explicit ego-browser SDK index.js\n"
      "  --agent-id <name> [--agent-label <text>]  Select a persistent worker\n"
      "  --no-auto-launch                      Require an existing runner\n"
      "  start | window | dashboard | onboard | doctor | status | stop\n"
      "  policy | pause | resume | revoke | skill    (bundled runtime)\n"
      "  -e, --eval <code>                     Evaluate inline JS snippet\n"
      "  -                                     Read JS script from stdin\n"
      "  -v, --version                         Print version\n"
      "  -h, --help                            Print this help\n",
      kMyEgoVersion);
}

// Windows passes a single command line to CreateProcess. Escape quotes and
// trailing backslashes according to the CRT argv rules. No command shell.
void AppendArgument(std::wstring& cmd, std::wstring_view value) {
  if (!cmd.empty()) cmd.push_back(L' ');
  cmd.push_back(L'"');
  size_t slashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') {
      ++slashes;
      continue;
    }
    cmd.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
    slashes = 0;
    cmd.push_back(c);
  }
  cmd.append(2 * slashes, L'\\');
  cmd.push_back(L'"');
}

// The native hot path needs no additional process. Administration and
// first-use startup reuse the packaged CLI, including its startup lock and
// persisted policy checks. Only look up the runtime in this distribution.
int RunBundledCli(int argc, wchar_t** argv, bool open_window = false) {
  std::wstring root = GetExeDirectoryWide();
  if (root.ends_with(L"\\out") &&
      !FileExistsUtf8(WideToUtf8(root + L"\\runtime\\my-ego-cli.mjs"))) {
    root.resize(root.size() - 4);
  }
  const std::wstring node = root + L"\\node\\node.exe";
  const std::wstring cli = root + L"\\runtime\\my-ego-cli.mjs";
  if (root.empty() || !FileExistsUtf8(WideToUtf8(node)) ||
      !FileExistsUtf8(WideToUtf8(cli))) {
    std::fprintf(stderr, "Bundled CLI missing. Use my-ego.cmd or start the "
                         "runner before calling the standalone client.\n");
    return 1;
  }
  std::wstring cmd;
  AppendArgument(cmd, node);
  AppendArgument(cmd, cli);
  if (open_window) AppendArgument(cmd, L"window");
  for (int i = 1; i < argc; ++i) AppendArgument(cmd, argv[i]);
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  if (!CreateProcessW(node.c_str(), cmd.data(), nullptr, nullptr, TRUE, 0,
                      nullptr, nullptr, &si, &pi)) {
    std::fprintf(stderr, "Failed to start bundled Node.js (err=%lu).\n",
                 GetLastError());
    return 1;
  }
  CloseHandle(pi.hThread);
  DWORD code = 1;
  if (WaitForSingleObject(pi.hProcess, INFINITE) == WAIT_OBJECT_0) {
    GetExitCodeProcess(pi.hProcess, &code);
  }
  CloseHandle(pi.hProcess);
  return static_cast<int>(code);
}

bool IsManagementCommand(std::string_view arg) {
  constexpr std::string_view commands[] = {
      "start", "stop", "status", "doctor", "policy", "window", "revoke",
      "pause", "resume", "onboard", "dashboard", "skill", "version", "help"};
  return std::ranges::find(commands, arg) != std::end(commands);
}

}  // namespace

// Use wmain so Windows Unicode paths and spaces are converted cleanly to UTF-8.
int wmain(int argc, wchar_t** argv) {
  DWORD console_mode = 0;
  if (argc == 1 && GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &console_mode)) {
    DWORD pids[2] = {};
    if (GetConsoleProcessList(pids, 2) == 1) {
      return RunBundledCli(argc, argv, /*open_window=*/true);
    }
    PrintUsage();
    return 0;
  }
  std::string runner_pipe = GetEnvRunnerPipeOrDefault();
  std::string agent_id = GetEnvUtf8(L"MY_EGO_AGENT_ID");
  std::string agent_label = GetEnvUtf8(L"MY_EGO_AGENT_LABEL");
  bool no_auto_launch = false;

  std::optional<std::string> eval_code;
  std::optional<std::string> script_path;
  std::optional<std::string> sdk_path;
  bool force_stdin = false;
  bool consumed_subcommand = false;

  for (int i = 1; i < argc; ++i) {
    const std::string arg_str = WideToUtf8(argv[i]);
    const std::string_view arg(arg_str);
    if ((arg == "--runner-pipe" || arg == "-r" || arg == "--pipe" ||
         arg == "-p") &&
        i + 1 < argc) {
      runner_pipe = WideToUtf8(argv[++i]);
    } else if (arg.starts_with("--runner-pipe=")) {
      runner_pipe = std::string(arg.substr(14));
    } else if (arg.starts_with("--pipe=")) {
      runner_pipe = std::string(arg.substr(7));
    } else if ((arg == "--sdk-path" || arg == "--sdk" || arg == "-s") &&
               i + 1 < argc) {
      sdk_path = WideToUtf8(argv[++i]);
    } else if (arg.starts_with("--sdk-path=")) {
      sdk_path = std::string(arg.substr(11));
    } else if (arg.starts_with("--sdk=")) {
      sdk_path = std::string(arg.substr(6));
    } else if (arg == "--agent-id" && i + 1 < argc) {
      agent_id = WideToUtf8(argv[++i]);
    } else if (arg.starts_with("--agent-id=")) {
      agent_id = arg.substr(11);
    } else if (arg == "--agent-label" && i + 1 < argc) {
      agent_label = WideToUtf8(argv[++i]);
    } else if (arg.starts_with("--agent-label=")) {
      agent_label = arg.substr(14);
    } else if (arg == "--no-auto-launch") {
      no_auto_launch = true;
    } else if ((arg == "-e" || arg == "--eval") && i + 1 < argc) {
      eval_code = WideToUtf8(argv[++i]);
    } else if (arg == "--version" || arg == "-v") {
      std::printf("my-ego %s\n", kMyEgoVersion);
      return 0;
    } else if (arg == "--help" || arg == "-h") {
      PrintUsage();
      return 0;
    } else if (arg == "-") {
      force_stdin = true;
    } else if (arg == "nodejs" && !consumed_subcommand &&
               !eval_code.has_value() && !script_path.has_value() &&
               !force_stdin) {
      consumed_subcommand = true;
    } else if (!consumed_subcommand && !eval_code && !script_path &&
               IsManagementCommand(arg)) {
      return RunBundledCli(argc, argv);
    } else if (!arg.empty() && arg[0] != '-') {
      script_path = arg_str;
    } else {
      // Delegate additional flags (e.g. --user-data-dir) to the full parser.
      return RunBundledCli(argc, argv);
    }
  }

  // Decide before consuming stdin or sending anything. Never replay a
  // request after a timeout, pipe disconnect or partial write.
  if (!no_auto_launch &&
      !WaitNamedPipeW(Utf8ToWide(runner_pipe).c_str(), 1) &&
      GetLastError() == ERROR_FILE_NOT_FOUND) {
    return RunBundledCli(argc, argv);
  }

  if (!sdk_path.has_value() || sdk_path->empty()) {
    sdk_path = ResolvePortableSdkPath();
  }

  std::string req_json = "{";
  if (eval_code.has_value()) {
    req_json.append("\"code\":");
    AppendJsonEscapedString(&req_json, *eval_code);
  } else if (!force_stdin && script_path.has_value()) {
    const std::string abs_path = ResolveAbsolutePathUtf8(*script_path);
    req_json.append("\"scriptPath\":");
    AppendJsonEscapedString(&req_json, abs_path);
  } else {
    const std::string stdin_code = ReadStdinAll();
    req_json.append("\"code\":");
    AppendJsonEscapedString(&req_json, stdin_code);
  }
  if (sdk_path.has_value() && !sdk_path->empty()) {
    const std::string abs_sdk = ResolveAbsolutePathUtf8(*sdk_path);
    req_json.append(",\"sdkPath\":");
    AppendJsonEscapedString(&req_json, abs_sdk);
  }
  if (!agent_id.empty()) {
    req_json.append(",\"agentId\":");
    AppendJsonEscapedString(&req_json, agent_id);
  }
  if (!agent_label.empty()) {
    req_json.append(",\"agentLabel\":");
    AppendJsonEscapedString(&req_json, agent_label);
  }
  req_json.push_back('}');

  std::string framed;
  if (!ego_native::ipc::EncodeFrame(req_json, &framed)) {
    std::fprintf(stderr, "Failed to encode runner request frame\n");
    return 1;
  }

  const HANDLE pipe = ConnectRunnerPipe(Utf8ToWide(runner_pipe));
  if (pipe == INVALID_HANDLE_VALUE) {
    std::fprintf(
        stderr,
        "Failed to connect to runner pipe %s (err=%lu). Run \"my-ego.cmd start\" to start the browser and runner daemon.\n",
        runner_pipe.c_str(), GetLastError());
    return 1;
  }

  size_t offset = 0;
  while (offset < framed.size()) {
    DWORD written = 0;
    const DWORD chunk =
        static_cast<DWORD>(std::min<size_t>(framed.size() - offset, 65536u));
    if (!WriteFile(pipe, framed.data() + offset, chunk, &written, nullptr) ||
        written == 0) {
      std::fprintf(stderr, "WriteFile failed (err=%lu)\n", GetLastError());
      CloseHandle(pipe);
      return 1;
    }
    offset += written;
  }

  ego_native::ipc::FrameDecoder decoder;
  std::vector<uint8_t> read_buf(65536);
  std::vector<std::string> responses;

  while (responses.empty()) {
    DWORD read_bytes = 0;
    if (!ReadFile(pipe, read_buf.data(), static_cast<DWORD>(read_buf.size()),
                  &read_bytes, nullptr) ||
        read_bytes == 0) {
      std::fprintf(stderr, "Runner pipe closed before response (err=%lu)\n",
                   GetLastError());
      CloseHandle(pipe);
      return 1;
    }
    std::string decode_err;
    if (!decoder.Push(std::span<const uint8_t>(read_buf).first(read_bytes),
                      &responses, &decode_err)) {
      std::fprintf(stderr, "Frame decode error: %s\n", decode_err.c_str());
      CloseHandle(pipe);
      return 1;
    }
  }

  CloseHandle(pipe);

  DaemonResponse parsed;
  if (!ParseDaemonResponse(responses.front(), &parsed)) {
    std::fprintf(stderr, "Invalid runner response JSON\n");
    return 1;
  }

  WriteStdHandle(STD_OUTPUT_HANDLE, parsed.stdout_text);
  WriteStdHandle(STD_ERROR_HANDLE, parsed.stderr_text);
  return parsed.exit_code;
}
